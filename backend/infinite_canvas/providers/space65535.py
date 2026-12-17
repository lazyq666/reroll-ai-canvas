"""65535's native image tasks use a different envelope from its OpenAI relay."""
from __future__ import annotations

import asyncio
import base64
import ipaddress
import re
import socket
import urllib.request
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException

from .core import Pending
from ..image_capabilities import normalize_image_aspect
from ..image_originals import inspect_image
from ..layer_decomposition import LayerDecompositionError, parse_aligned_layer_decomposition
from ..outbound_security import OutboundUrlError, httpx_get_public


def tasks_url(provider):
    base = (provider or {}).get("base_url") or ""
    if (provider or {}).get("image_generation_endpoint"):
        return ""
    parsed = urlsplit(base)
    if (parsed.scheme != "https" or parsed.path.rstrip("/") not in {"", "/v1"}
            or parsed.query or parsed.fragment
            or not re.fullmatch(
                r"(?:task(?:-intl|-cn(?:-[0-9]+)?)?\.65536\.space|task-api(?:-\d+)?(?:-cn)?\.65535\.space)(?::443)?",
                parsed.netloc.lower(),
            )):
        return ""
    return f"https://{parsed.netloc}/v1/tasks"


def is_image_task_id(value):
    return isinstance(value, str) and bool(re.fullmatch(r"img_[a-zA-Z0-9_-]{1,128}", value))


async def layer_request(client, capability, prompt, source, resolution, thinking):
    """Send the actual reference bytes, even for remote sources without dimensions."""
    try:
        if source.startswith("data:image/"):
            data = base64.b64decode(source.split(";base64,", 1)[1], validate=True)
        elif source.startswith(("http://", "https://")):
            response = await httpx_get_public(client, source)
            response.raise_for_status()
            data = response.content
        else:
            raise ValueError("Missing source")
        info = await asyncio.to_thread(inspect_image, data)
        if info["format"] not in {"png", "jpeg", "webp"} or info["frame_count"] != 1:
            raise ValueError("Unsupported source")
    except (IndexError, ValueError, httpx.HTTPError) as exc:
        raise LayerDecompositionError("layer_source_invalid", "无法读取分层原图，任务未提交") from exc
    ratio, _ = normalize_image_aspect(
        info["width"], info["height"], capability.aspect_ratios, tolerance=float("inf"),
    )
    inputs = {
        "image_urls": [f"data:{info['mime']};base64,{base64.b64encode(data).decode('ascii')}"],
        "prompt": prompt,
        "resolution": resolution,
        "thinking_level": thinking,
        "n": 1,
    }
    if ratio:
        inputs["size"] = ratio
    return {"kind": "image", "model": capability.canonical_model_id, "input": inputs}


async def submit_layer(client, url, headers, body, on_remote):
    """Never turn an ambiguous paid POST into a retryable key-pool error."""
    try:
        response = await client.post(url, headers=headers, json=body)
        if 400 <= response.status_code < 500 and response.status_code != 408:
            raise HTTPException(response.status_code, f"65535 分层请求被拒绝（HTTP {response.status_code}）")
        response.raise_for_status()
        raw = response.json()
        task_id = raw.get("id") if isinstance(raw, dict) else None
        if not is_image_task_id(task_id):
            raise ValueError("Missing task ID")
    except (httpx.HTTPError, ValueError) as exc:
        raise LayerDecompositionError(
            "layer_submission_unknown", "65535 未确认分层任务，请先查看渠道任务记录",
        ) from exc
    if on_remote is not None:
        # A synchronous result can also fail validation. Save its ID first.
        on_remote(Pending(task_id, raw={"id": task_id}, status="running"))
    return raw


def check_task(raw, task_id):
    if not isinstance(raw, dict) or raw.get("id") != task_id or raw.get("kind", "image") != "image":
        raise LayerDecompositionError("layer_output_invalid", "65535 返回的分层任务与提交记录不符")


def layer_result(raw, task_id):
    check_task(raw, task_id)
    urls = raw.get("result_urls")
    if not isinstance(urls, list) or raw.get("image_count", len(urls)) != len(urls):
        raise LayerDecompositionError("layer_output_invalid", "65535 返回的分层文件列表不完整")
    try:
        result = parse_aligned_layer_decomposition({"id": task_id, "data": urls})
    except LayerDecompositionError as exc:
        raise LayerDecompositionError("layer_output_invalid", exc.code) from exc
    for item in (result["base"], *result["layers"]):
        item["image"]["space_task_id"] = task_id
    return result


_PROXY_RANGE = ipaddress.IPv4Network("198.18.0.0/15")


class _ProxyDNS(OutboundUrlError):
    """A local DNS proxy returned placeholder addresses, not public IPs."""


def _loopback_proxy(host):
    if urllib.request.proxy_bypass(host):
        return None
    proxies = urllib.request.getproxies()
    proxy = proxies.get("https") or proxies.get("all")
    # On macOS even an unrelated NO_PROXY env var hides the system proxy.
    if not proxy and hasattr(urllib.request, "getproxies_macosx_sysconf"):
        proxy = urllib.request.getproxies_macosx_sysconf().get("https")
    if proxy and re.fullmatch(r"https?://(?:127\.0\.0\.1|\[::1\]):\d{1,5}/?", proxy):
        return proxy
    return None


async def download_layer(client, url, task_id):
    """Never dial fake IPs. Only tunnel a known HTTPS job file via a configured local proxy."""
    if not is_image_task_id(task_id) or not re.fullmatch(
        rf"https://result(?:-\d+)?\.65535\.space/jobs/{re.escape(task_id)}/\d+\.(?:png|jpe?g)", url,
    ):
        return await httpx_get_public(client, url)

    host = urlsplit(url).hostname

    def resolve(name, port, **kwargs):
        answers = socket.getaddrinfo(name, port, **kwargs)
        if name == host and answers and all(
            ipaddress.ip_address(answer[4][0]) in _PROXY_RANGE for answer in answers
        ):
            raise _ProxyDNS("65535 图片地址需要本机代理解析")
        return answers

    try:
        return await httpx_get_public(client, url, resolver=resolve)
    except _ProxyDNS:
        proxy = _loopback_proxy(host)
        if not proxy:
            raise
    async with httpx.AsyncClient(proxy=proxy, timeout=client.timeout, trust_env=False) as tunnel:
        response = await tunnel.get(url, follow_redirects=False)
        if response.is_redirect:
            raise OutboundUrlError("不允许代理图层下载跳转")
        return response

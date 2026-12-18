"""65535's native image tasks use a different envelope from its OpenAI relay."""
from __future__ import annotations

import asyncio
import base64
import ipaddress
import re
import socket
import urllib.request
from io import BytesIO
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException
from PIL import Image, ImageOps

from .core import Pending
from ..image_capabilities import normalize_image_aspect
from ..image_originals import inspect_image
from ..image_repair import ImageRepairError, require_matching_aspect
from ..layer_decomposition import LayerDecompositionError, nano_banana_layer_prompt, parse_aligned_layer_decomposition
from ..outbound_security import OutboundUrlError, httpx_get_public


def uses_image_urls(endpoint):
    """Match the resolved destination, including an explicitly entered default URL."""
    parsed = urlsplit(endpoint)
    return (
        parsed.scheme == "https" and parsed.path.rstrip("/") == "/v1/images/generations"
        and not parsed.query and not parsed.fragment
        and bool(re.fullmatch(
            r"(?:task(?:-intl|-cn(?:-[0-9]+)?)?\.65536\.space|task-api(?:-\d+)?(?:-cn)?\.65535\.space)(?::443)?",
            parsed.netloc.lower(),
        ))
    )


def tasks_url(generation_endpoint):
    if not uses_image_urls(generation_endpoint):
        return ""
    return f"https://{urlsplit(generation_endpoint).netloc}/v1/tasks"


def is_image_task_id(value):
    return isinstance(value, str) and bool(re.fullmatch(r"img_[a-zA-Z0-9_-]{1,128}", value))


def set_edit_inputs(body, references, *, mask_size=None):
    """The Gemini relay reads ordered images and ignores role-labelled references."""
    body["image_urls"] = [ref["url"] for ref in references]
    if mask_size:
        # This relay does not guarantee a native mask. Keep it visible to the
        # model and enforce the exact selection in the local compositor.
        body["size"] = f"{mask_size[0]}x{mask_size[1]}"
        body["prompt"] += (
            "\n\nEdit the first image. The last image is a black-and-white mask. "
            "Change only white areas. Use any images in between as references. "
            "Return the full edited first image with its original framing, without the mask."
        )


def repair_png(content, metadata, size):
    """Normalize only a verified, aligned 65535 patch before applying the local mask."""
    if metadata["format"] not in {"jpeg", "png"} or metadata["frame_count"] != 1:
        raise ImageRepairError("repair_result_invalid")
    with Image.open(BytesIO(content)) as source, BytesIO() as stream:
        image = ImageOps.exif_transpose(source)
        try:
            require_matching_aspect(image.size, size)
        except ImageRepairError as exc:
            raise ImageRepairError("repair_result_dimensions") from exc
        image = image.convert("RGBA")
        if image.size != size:
            image = image.resize(size, Image.Resampling.LANCZOS)
        image.save(stream, "PNG")
        return stream.getvalue()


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
        "prompt": nano_banana_layer_prompt(prompt),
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


def result_task_id(url):
    if not isinstance(url, str):
        return None
    match = re.fullmatch(
        r"https://result(?:-\d+)?\.65535\.space/jobs/(img_[a-zA-Z0-9_-]{1,128})/\d+\.(?:png|jpe?g)", url,
    )
    return match[1] if match else None


def is_legacy_repair(model, replay):
    # Old receipts lack space_repair_size. Only classify an existing job
    # from this relay. Never enable a proxy or a resize on that basis.
    return (replay is not None and model in {"gemini-nano-banana-3", "nano-banana-3"}
            and any(isinstance(item, dict) and result_task_id(item.get("value")) for item in replay.media))


async def download_result(client, url, task_id):
    """Never dial fake IPs. Only tunnel a known HTTPS job file via a configured local proxy."""
    if not task_id or result_task_id(url) != task_id:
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

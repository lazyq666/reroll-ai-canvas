"""Guard server-side HTTP downloads from private-network targets."""

from __future__ import annotations

from dataclasses import dataclass
import ipaddress
import socket
import sys
import urllib.parse
from typing import Any, Callable, Optional

import httpcore
import httpx
import requests
from requests.adapters import HTTPAdapter
import urllib3
from urllib3.connection import HTTPConnection, HTTPSConnection
from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool
from urllib3.exceptions import ConnectTimeoutError, NewConnectionError
from urllib3.util import connection as urllib3_connection
from urllib3.util.timeout import _DEFAULT_TIMEOUT


REDIRECT_STATUSES = {301, 302, 303, 307, 308}
_CGNAT_PREFIX = ipaddress.IPv4Network("100.64.0.0/10")
_NAT64_WELL_KNOWN_PREFIX = ipaddress.IPv6Network("64:ff9b::/96")
_NAT64_LOCAL_PREFIX = ipaddress.IPv6Network("64:ff9b:1::/48")
_IPV4_TRANSLATED_PREFIX = ipaddress.IPv6Network("::ffff:0:0:0/96")


class OutboundUrlError(ValueError):
    """Raised when an outbound URL could reach a non-public network."""


@dataclass(frozen=True)
class _ResolvedPublicTarget:
    url: str
    scheme: str
    hostname: str
    host_header: str
    sni_hostname: str
    port: int
    addresses: tuple[str, ...]
    is_ip_literal: bool


def _is_public_ip(
    address: ipaddress.IPv4Address | ipaddress.IPv6Address,
) -> bool:
    if (
        not address.is_global
        or address.is_multicast
        or address.is_private
        or address.is_loopback
        or address.is_link_local
        or address.is_reserved
        or address.is_unspecified
    ):
        return False
    if isinstance(address, ipaddress.IPv4Address):
        return address not in _CGNAT_PREFIX
    if address.is_site_local:
        return False
    if address.ipv4_mapped is not None:
        return _is_public_ip(address.ipv4_mapped)
    if address.sixtofour is not None:
        return _is_public_ip(address.sixtofour)
    if address.teredo is not None:
        server_ip, client_ip = address.teredo
        return _is_public_ip(server_ip) and _is_public_ip(client_ip)
    if address in _NAT64_WELL_KNOWN_PREFIX or address in _IPV4_TRANSLATED_PREFIX:
        embedded = ipaddress.IPv4Address(int(address) & 0xFFFFFFFF)
        return _is_public_ip(embedded)
    if address in _NAT64_LOCAL_PREFIX:
        return False
    return True


def _resolve_public_http_target(
    url: str,
    *,
    resolver: Optional[Callable] = None,
) -> _ResolvedPublicTarget:
    text = str(url or "").strip()
    try:
        parsed = urllib.parse.urlsplit(text)
        scheme = parsed.scheme.lower()
        port = parsed.port or (443 if scheme == "https" else 80)
    except ValueError as exc:
        raise OutboundUrlError("远程地址格式不正确") from exc
    if scheme not in {"http", "https"} or not parsed.hostname:
        raise OutboundUrlError("远程地址仅支持 http 或 https")
    if parsed.username is not None or parsed.password is not None:
        raise OutboundUrlError("远程地址不能包含用户名或密码")
    hostname = parsed.hostname.rstrip(".").lower()
    if not hostname or hostname == "localhost" or hostname.endswith(".localhost"):
        raise OutboundUrlError("不允许访问本机或局域网地址")

    is_ip_literal = False
    try:
        literal_ip = ipaddress.ip_address(hostname.split("%", 1)[0])
    except ValueError:
        literal_ip = None
    if literal_ip is not None:
        is_ip_literal = True
        if not _is_public_ip(literal_ip):
            raise OutboundUrlError("不允许访问本机、局域网或保留网络地址")
        ordered_addresses = [str(literal_ip)]
    else:
        active_resolver = resolver or socket.getaddrinfo
        try:
            answers = active_resolver(hostname, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise OutboundUrlError(f"无法解析远程地址：{hostname}") from exc
        ordered_addresses = []
        seen: set[str] = set()
        for answer in answers:
            if len(answer) < 5 or not answer[4]:
                continue
            raw_address = str(answer[4][0]).split("%", 1)[0]
            try:
                address = ipaddress.ip_address(raw_address)
            except ValueError as exc:
                raise OutboundUrlError("远程地址解析结果不正确") from exc
            if not _is_public_ip(address):
                raise OutboundUrlError("不允许访问本机、局域网或保留网络地址")
            normalized = str(address)
            if normalized not in seen:
                seen.add(normalized)
                ordered_addresses.append(normalized)
        if not ordered_addresses:
            raise OutboundUrlError(f"无法解析远程地址：{hostname}")

    try:
        sni_hostname = hostname.encode("idna").decode("ascii")
    except UnicodeError as exc:
        raise OutboundUrlError("远程地址格式不正确") from exc

    return _ResolvedPublicTarget(
        url=text,
        scheme=scheme,
        hostname=hostname,
        host_header=parsed.netloc,
        sni_hostname=sni_hostname,
        port=port,
        addresses=tuple(ordered_addresses),
        is_ip_literal=is_ip_literal,
    )


def validate_public_http_url(
    url: str,
    *,
    resolver: Optional[Callable] = None,
) -> str:
    return _resolve_public_http_target(url, resolver=resolver).url


def _replace_url_host(url: str, ip_address: str) -> str:
    parsed = urllib.parse.urlsplit(url)
    ip_host = f"[{ip_address}]" if ":" in ip_address else ip_address
    pinned_netloc = f"{ip_host}:{parsed.port}" if parsed.port is not None else ip_host
    return urllib.parse.urlunsplit(
        (parsed.scheme, pinned_netloc, parsed.path, parsed.query, parsed.fragment)
    )


class _PinnedConnectionMixin:
    _pinned_addresses: tuple[str, ...] = ()
    _expected_host: str = ""

    def _new_conn(self) -> socket.socket:
        normalized_host = str(self.host or "").strip("[]").rstrip(".").lower()
        if self._expected_host and normalized_host != self._expected_host:
            raise OutboundUrlError("不允许连接到未验证的远程主机")
        if not self._pinned_addresses:
            raise OutboundUrlError("缺少已验证的远程地址")
        last_exc: Optional[OSError] = None
        for raw_ip in self._pinned_addresses:
            try:
                ip_obj = ipaddress.ip_address(raw_ip)
            except ValueError as exc:
                raise OutboundUrlError("远程地址解析结果不正确") from exc
            if not _is_public_ip(ip_obj):
                raise OutboundUrlError("不允许访问本机、局域网或保留网络地址")
            family = socket.AF_INET6 if ip_obj.version == 6 else socket.AF_INET
            sock: Optional[socket.socket] = None
            try:
                sock = socket.socket(family, socket.SOCK_STREAM)
                urllib3_connection._set_socket_options(sock, self.socket_options)
                if self.timeout is not _DEFAULT_TIMEOUT:
                    sock.settimeout(self.timeout)
                if self.source_address:
                    sock.bind(self.source_address)
                sock.connect((str(ip_obj), self.port))
                sys.audit("http.client.connect", self, self.host, self.port)
                return sock
            except TimeoutError as exc:
                if sock is not None:
                    sock.close()
                last_exc = exc
            except OSError as exc:
                if sock is not None:
                    sock.close()
                last_exc = exc
        if isinstance(last_exc, TimeoutError):
            raise ConnectTimeoutError(
                self,
                f"Connection to {self.host} timed out. (connect timeout={self.timeout})",
            ) from last_exc
        raise NewConnectionError(
            self, f"Failed to establish a new connection: {last_exc}"
        ) from last_exc


class _PinnedHTTPAdapter(HTTPAdapter):
    def __init__(self, target: _ResolvedPublicTarget, **kwargs: Any) -> None:
        self._target = target
        super().__init__(**kwargs)

    def init_poolmanager(
        self,
        connections: int,
        maxsize: int,
        block: bool = False,
        **pool_kwargs: Any,
    ) -> None:
        super().init_poolmanager(connections, maxsize, block=block, **pool_kwargs)
        target = self._target

        class _BoundHTTPConnection(_PinnedConnectionMixin, HTTPConnection):
            _pinned_addresses = target.addresses
            _expected_host = target.hostname

        class _BoundHTTPSConnection(_PinnedConnectionMixin, HTTPSConnection):
            _pinned_addresses = target.addresses
            _expected_host = target.hostname

        class _BoundHTTPConnectionPool(HTTPConnectionPool):
            ConnectionCls = _BoundHTTPConnection

        class _BoundHTTPSConnectionPool(HTTPSConnectionPool):
            ConnectionCls = _BoundHTTPSConnection

        self.poolmanager.pool_classes_by_scheme = {
            "http": _BoundHTTPConnectionPool,
            "https": _BoundHTTPSConnectionPool,
        }


def _requests_get_hop(target: _ResolvedPublicTarget, **kwargs: Any) -> requests.Response:
    adapter = _PinnedHTTPAdapter(target)
    with requests.Session() as session:
        session.mount("http://", adapter)
        session.mount("https://", adapter)
        return session.get(target.url, allow_redirects=False, **kwargs)


def requests_get_public(
    url: str,
    *,
    max_redirects: int = 5,
    resolver: Optional[Callable] = None,
    **kwargs,
) -> requests.Response:
    target = _resolve_public_http_target(url, resolver=resolver)
    kwargs.pop("allow_redirects", None)
    for _ in range(max_redirects + 1):
        response = _requests_get_hop(target, **kwargs)
        if response.status_code not in REDIRECT_STATUSES:
            return response
        location = str(response.headers.get("location") or "").strip()
        response.close()
        if not location:
            raise OutboundUrlError("远程服务器返回了无效跳转")
        target = _resolve_public_http_target(
            urllib.parse.urljoin(target.url, location),
            resolver=resolver,
        )
    raise OutboundUrlError("远程地址跳转次数过多")


async def httpx_get_public(
    client: httpx.AsyncClient,
    url: str,
    *,
    max_redirects: int = 5,
    resolver: Optional[Callable] = None,
    **kwargs,
) -> httpx.Response:
    target = _resolve_public_http_target(url, resolver=resolver)
    kwargs.pop("follow_redirects", None)
    for _ in range(max_redirects + 1):
        transport = (
            client._transport_for_url(httpx.URL(target.url))
            if hasattr(client, "_transport_for_url")
            else None
        )
        uses_http_proxy = isinstance(
            getattr(transport, "_pool", None),
            httpcore.AsyncHTTPProxy,
        )
        if uses_http_proxy:
            response = await client.get(target.url, follow_redirects=False, **kwargs)
        else:
            raw_headers = kwargs.get("headers")
            base_headers = {
                key: value
                for key, value in (
                    raw_headers.items() if hasattr(raw_headers, "items") else (raw_headers or ())
                )
                if str(key).lower() != "host"
            }
            base_headers["Host"] = target.host_header
            base_extensions = dict(kwargs.get("extensions") or {})
            if target.scheme == "https" and not target.is_ip_literal:
                base_extensions["sni_hostname"] = target.sni_hostname
            hop_kwargs = {
                key: value
                for key, value in kwargs.items()
                if key not in {"headers", "extensions"}
            }
            response = None
            last_exc: Optional[Exception] = None
            for ip_address in target.addresses:
                pinned_url = _replace_url_host(target.url, ip_address)
                try:
                    response = await client.get(
                        pinned_url,
                        follow_redirects=False,
                        headers=base_headers,
                        extensions=base_extensions,
                        **hop_kwargs,
                    )
                    break
                except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                    last_exc = exc
            if response is None:
                assert last_exc is not None
                raise last_exc
        if response.status_code not in REDIRECT_STATUSES:
            return response
        location = str(response.headers.get("location") or "").strip()
        await response.aclose()
        if not location:
            raise OutboundUrlError("远程服务器返回了无效跳转")
        target = _resolve_public_http_target(
            urllib.parse.urljoin(target.url, location),
            resolver=resolver,
        )
    raise OutboundUrlError("远程地址跳转次数过多")


__all__ = [
    "OutboundUrlError",
    "httpx_get_public",
    "requests_get_public",
    "validate_public_http_url",
]

"""HTTP caching for explicitly generated frontend URLs; never rewrites sources."""
from collections import OrderedDict
import gzip
import os
import re
import hashlib
import threading
from functools import lru_cache
from pathlib import Path

from starlette.datastructures import Headers, QueryParams
from starlette.staticfiles import NotModifiedResponse, StaticFiles
from starlette.responses import FileResponse, RedirectResponse, Response

_COMPRESSIBLE_SUFFIXES = frozenset(
    {".js", ".mjs", ".css", ".svg", ".json", ".html", ".txt", ".xml"}
)
_GZIP_MIN_BYTES = 512
_GZIP_MAX_BYTES = 2 * 1024 * 1024
_GZIP_CACHE_MAX_ENTRIES = 128
_GZIP_CACHE_LOCK = threading.Lock()
_GZIP_CACHE: OrderedDict[tuple[str, int, int], bytes] = OrderedDict()


def _cached_gzip_bytes(file_path: str, mtime_ns: int, size: int) -> bytes:
    key = (file_path, mtime_ns, size)
    with _GZIP_CACHE_LOCK:
        cached = _GZIP_CACHE.get(key)
        if cached is not None:
            _GZIP_CACHE.move_to_end(key)
            return cached
    raw = Path(file_path).read_bytes()
    compressed = gzip.compress(raw, compresslevel=5)
    with _GZIP_CACHE_LOCK:
        _GZIP_CACHE[key] = compressed
        _GZIP_CACHE.move_to_end(key)
        while len(_GZIP_CACHE) > _GZIP_CACHE_MAX_ENTRIES:
            _GZIP_CACHE.popitem(last=False)
    return compressed


@lru_cache(maxsize=4)
def _manifest_revision(path: str, modified: int, size: int) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def frontend_revision(manifest: Path) -> str:
    """Read the generated inventory, using file metadata only to invalidate cache."""
    try:
        stat = manifest.stat()
        return _manifest_revision(str(manifest), stat.st_mtime_ns, stat.st_size)
    except OSError:
        return ""


_QVALUE_RE = re.compile(r"^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$")


def _parse_qvalue(params: list[str]) -> float:
    for param in params:
        key, sep, raw_value = param.partition("=")
        if sep and key.strip().lower() == "q":
            value = raw_value.strip()
            if not _QVALUE_RE.fullmatch(value):
                return 0.0
            return float(value)
    return 1.0


def _accepts_gzip(accept_encoding: str) -> bool:
    if not accept_encoding:
        return False
    gzip_q: float | None = None
    xgzip_q: float | None = None
    wildcard_q: float | None = None
    for item in accept_encoding.split(","):
        part = item.strip()
        if not part:
            continue
        tokens = [segment.strip() for segment in part.split(";")]
        coding = tokens[0].lower()
        qvalue = _parse_qvalue(tokens[1:])
        if coding == "gzip":
            gzip_q = qvalue if gzip_q is None else max(gzip_q, qvalue)
        elif coding == "x-gzip":
            xgzip_q = qvalue if xgzip_q is None else max(xgzip_q, qvalue)
        elif coding == "*":
            wildcard_q = qvalue if wildcard_q is None else max(wildcard_q, qvalue)
    if gzip_q is not None:
        return gzip_q > 0.0
    if xgzip_q is not None:
        return xgzip_q > 0.0
    if wildcard_q is not None:
        return wildcard_q > 0.0
    return False


def _gzip_etag(etag: str) -> str:
    if not etag:
        return ""
    weak = etag.startswith("W/")
    quoted = etag[2:] if weak else etag
    if len(quoted) >= 2 and quoted[0] == '"' and quoted[-1] == '"':
        derived = f'"{quoted[1:-1]}-gzip"'
    else:
        derived = f'"{quoted}-gzip"'
    return f"W/{derived}" if weak else derived


def _if_none_match_matches(if_none_match: str, etag: str) -> bool:
    if not if_none_match or not etag:
        return False
    if if_none_match.strip() == "*":
        return True
    normalized_etag = etag.strip().removeprefix("W/")
    return normalized_etag in [
        tag.strip().removeprefix("W/") for tag in if_none_match.split(",")
    ]


def _append_vary_accept_encoding(headers: dict[str, str]) -> None:
    existing = headers.get("vary", "")
    tokens = [token.strip() for token in existing.split(",") if token.strip()]
    if not any(token.lower() == "accept-encoding" for token in tokens):
        tokens.append("Accept-Encoding")
    headers["vary"] = ", ".join(tokens)


class FrontendStaticFiles(StaticFiles):
    async def get_response(self, path, scope):
        if path in {'zimage.html', 'enhance.html', 'klein.html', 'angle.html'}:
            return RedirectResponse('/', status_code=307, headers={'Cache-Control': 'no-cache'})
        response = await super().get_response(path, scope)
        version = QueryParams(scope.get('query_string', b'').decode()).get('v', '')
        if path.endswith('.html'):
            cache_control = 'no-cache'
        elif re.fullmatch(r'asset-[0-9a-f]{12}', version) and response.status_code in (200, 304):
            cache_control = 'public, max-age=31536000, immutable'
        else:
            cache_control = 'no-cache'
        response.headers['Cache-Control'] = cache_control
        request_headers = Headers(scope=scope)
        if (
            scope.get('method', 'GET') == 'GET'
            and response.status_code == 200
            and isinstance(response, FileResponse)
            and Path(path).suffix.lower() in _COMPRESSIBLE_SUFFIXES
            and 'content-encoding' not in response.headers
            and 'range' not in request_headers
        ):
            file_path = str(response.path)
            try:
                stat = response.stat_result or os.stat(file_path)
            except OSError:
                return response
            if _GZIP_MIN_BYTES <= stat.st_size <= _GZIP_MAX_BYTES:
                existing_vary = response.headers.get('vary', '')
                vary_tokens = [token.strip() for token in existing_vary.split(',') if token.strip()]
                if not any(token.lower() == 'accept-encoding' for token in vary_tokens):
                    vary_tokens.append('Accept-Encoding')
                response.headers['Vary'] = ', '.join(vary_tokens)
                if not _accepts_gzip(request_headers.get('accept-encoding', '')):
                    return response
                compressed = _cached_gzip_bytes(
                    file_path,
                    stat.st_mtime_ns,
                    stat.st_size,
                )
                if len(compressed) < stat.st_size:
                    headers = {
                        k.lower(): v
                        for k, v in response.headers.items()
                        if k.lower() not in {'content-length', 'content-encoding', 'cache-control', 'vary'}
                    }
                    gzip_etag = _gzip_etag(headers.get('etag', ''))
                    if gzip_etag:
                        headers['etag'] = gzip_etag
                    headers['content-encoding'] = 'gzip'
                    _append_vary_accept_encoding(headers)
                    headers['cache-control'] = cache_control
                    if gzip_etag and _if_none_match_matches(
                        request_headers.get('if-none-match', ''),
                        gzip_etag,
                    ):
                        not_modified_headers = Headers(
                            {
                                k: v
                                for k, v in headers.items()
                                if k in {'etag', 'last-modified', 'cache-control', 'expires', 'vary'}
                            }
                        )
                        return NotModifiedResponse(not_modified_headers)
                    return Response(
                        content=compressed,
                        status_code=200,
                        headers=headers,
                    )
        return response

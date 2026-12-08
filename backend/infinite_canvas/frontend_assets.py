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
from starlette.staticfiles import StaticFiles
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
        if (
            scope.get('method', 'GET') == 'GET'
            and response.status_code == 200
            and isinstance(response, FileResponse)
            and Path(path).suffix.lower() in _COMPRESSIBLE_SUFFIXES
            and 'gzip' in Headers(scope=scope).get('accept-encoding', '').lower()
            and 'content-encoding' not in response.headers
            and 'range' not in Headers(scope=scope)
        ):
            file_path = str(response.path)
            try:
                stat = response.stat_result or os.stat(file_path)
            except OSError:
                return response
            if _GZIP_MIN_BYTES <= stat.st_size <= _GZIP_MAX_BYTES:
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
                    headers['content-encoding'] = 'gzip'
                    headers['vary'] = 'Accept-Encoding'
                    headers['cache-control'] = cache_control
                    return Response(
                        content=compressed,
                        status_code=200,
                        headers=headers,
                    )
        return response

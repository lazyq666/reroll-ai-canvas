"""Standard-library HTTP/1.1 keep-alive transport for the offline CLI bundle."""
from contextlib import contextmanager
import http.client
import json as json_module
import threading
from urllib.parse import quote, urlencode, urlsplit
import uuid


class TransportError(OSError):
    pass


class Response:
    def __init__(self, raw, *, method):
        self.raw = raw
        self.headers = raw.headers
        self.status_code = raw.status
        self.is_success = 200 <= self.status_code < 300
        length = self.headers.get('Content-Length', '')
        self.length = int(length) if length.isdigit() and method != 'HEAD' else None
        self.content = None
        self._consumed = False

    def iter_bytes(self):
        total = 0
        while chunk := self.raw.read(65536):
            total += len(chunk)
            yield chunk
        self._consumed = True
        if self.length is not None and total != self.length:
            raise TransportError('incomplete response')

    def read(self):
        if self.content is None:
            self.content = b''.join(self.iter_bytes())
        return self.content

    def json(self):
        try:
            return json_module.loads(self.read())
        except UnicodeError as error:
            raise ValueError('invalid JSON') from error


def multipart(file):
    # Agent uploads carry only one file. Its caller may rewind and retry without
    # buffering a potentially large video in memory.
    name, source, content_type = file
    name = name.replace('"', '%22').replace('\r', '%0D').replace('\n', '%0A').replace('\\', '%5C')
    boundary = uuid.uuid4().hex
    start = (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
             f'Content-Type: {content_type}\r\n\r\n').encode()
    end = f'\r\n--{boundary}--\r\n'.encode()
    offset = source.tell()
    length = source.seek(0, 2) - offset
    source.seek(offset)

    def chunks():
        yield start
        remaining = length
        while remaining:
            block = source.read(min(65536, remaining))
            if not block:
                raise TransportError('incomplete upload')
            remaining -= len(block)
            yield block
        yield end

    return chunks(), {'Content-Type': f'multipart/form-data; boundary={boundary}',
                      'Content-Length': str(len(start) + length + len(end))}


_THREAD_CONNS = threading.local()


def _conn_pool():
    pool = getattr(_THREAD_CONNS, 'pool', None)
    if pool is None:
        pool = {}
        _THREAD_CONNS.pool = pool
    return pool


class Client:
    def __init__(self, base_url, *, headers=None, timeout=60):
        self.base_url = base_url.rstrip('/')
        parsed = urlsplit(self.base_url)
        self._scheme = parsed.scheme.lower()
        self._host = parsed.hostname or ''
        self._port = parsed.port or (443 if self._scheme == 'https' else 80)
        self._base_path = parsed.path.rstrip('/')
        self._pool_key = (self._scheme, self._host, self._port)
        self.headers = dict(headers or {})
        self.timeout = timeout

    def _acquire(self, effective_timeout):
        pool = _conn_pool()
        conn = pool.get(self._pool_key)
        if conn is not None:
            conn.timeout = effective_timeout
            if conn.sock is not None:
                try:
                    conn.sock.settimeout(effective_timeout)
                except OSError:
                    self._discard(conn)
                    conn = None
        if conn is None:
            if self._scheme == 'https':
                conn = http.client.HTTPSConnection(self._host, self._port, timeout=effective_timeout)
            else:
                conn = http.client.HTTPConnection(self._host, self._port, timeout=effective_timeout)
            pool[self._pool_key] = conn
        return conn

    def _discard(self, conn=None):
        pool = _conn_pool()
        existing = pool.pop(self._pool_key, None)
        target = conn or existing
        if target is not None:
            try:
                target.close()
            except OSError:
                pass

    def close(self):
        self._discard()

    @contextmanager
    def stream(self, method, path, *, json=None, params=None, files=None, headers=None, timeout=None):
        parsed = urlsplit(path)
        if parsed.scheme or parsed.netloc or parsed.fragment or '\\' in path or path.startswith('//'):
            raise ValueError('invalid request path')
        target = self._base_path + '/' + quote(path.lstrip('/'), safe="/%:@?&=+;,[]!$'()*~-._")
        if params:
            target += ('&' if parsed.query else '?') + urlencode(params)
        fields = {'Connection': 'keep-alive', **self.headers, **(headers or {})}
        body = None
        if files:
            body, upload_headers = multipart(files['file'])
            fields.update(upload_headers)
        elif json is not None:
            body = json_module.dumps(json).encode('utf-8')
            fields['Content-Type'] = 'application/json'
            fields['Content-Length'] = str(len(body))
        effective_timeout = self.timeout if timeout is None else timeout

        raw = None
        conn = None
        for attempt in range(2):
            reused = self._pool_key in _conn_pool()
            conn = self._acquire(effective_timeout)
            try:
                if files and attempt > 0:
                    files['file'][1].seek(0)
                    body, upload_headers = multipart(files['file'])
                    fields.update(upload_headers)
                if files:
                    conn.putrequest(method, target)
                    for header_name, header_val in fields.items():
                        conn.putheader(header_name, header_val)
                    conn.endheaders()
                    for chunk in body:
                        conn.send(chunk)
                else:
                    conn.request(method, target, body=body, headers=fields)
                raw = conn.getresponse()
                break
            except (http.client.RemoteDisconnected, http.client.CannotSendRequest,
                    http.client.ResponseNotReady, BrokenPipeError, ConnectionResetError) as error:
                self._discard(conn)
                if attempt == 0 and reused:
                    continue
                raise TransportError('request failed') from error
            except (http.client.HTTPException, OSError, TimeoutError) as error:
                self._discard(conn)
                raise TransportError('request failed') from error

        response = Response(raw, method=method)
        try:
            yield response
        finally:
            try:
                if not response._consumed or raw.will_close:
                    self._discard(conn)
                else:
                    # Drain any unread trailing bytes so the keep-alive socket stays clean.
                    if not raw.isclosed():
                        raw.read()
            except Exception:
                self._discard(conn)

    def request(self, method, path, **options):
        with self.stream(method, path, **options) as response:
            response.read()
            return response

    def get(self, path, **options):
        return self.request('GET', path, **options)

    def post(self, path, **options):
        return self.request('POST', path, **options)

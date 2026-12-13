"""Standard-library transport for the offline CLI bundle."""
from contextlib import contextmanager
import http.client
import json as json_module
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener
import uuid


class TransportError(OSError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


class Response:
    def __init__(self, raw, *, method):
        self.raw = raw
        self.headers = raw.headers
        self.status_code = raw.code
        self.is_success = 200 <= self.status_code < 300
        length = self.headers.get('Content-Length', '')
        self.length = int(length) if length.isdigit() and method != 'HEAD' else None
        self.content = None

    def iter_bytes(self):
        total = 0
        while chunk := self.raw.read(65536):
            total += len(chunk)
            yield chunk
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


class Client:
    def __init__(self, base_url, *, headers=None, timeout=60):
        self.base_url = base_url.rstrip('/')
        self.headers = dict(headers or {})
        self.timeout = timeout
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    @contextmanager
    def stream(self, method, path, *, json=None, params=None, files=None, headers=None, timeout=None):
        parsed = urlsplit(path)
        if parsed.scheme or parsed.netloc or parsed.fragment or '\\' in path or path.startswith('//'):
            raise ValueError('invalid request path')
        url = self.base_url + '/' + quote(path.lstrip('/'), safe="/%:@?&=+;,[]!$'()*~-._")
        if params:
            url += ('&' if parsed.query else '?') + urlencode(params)
        fields = {**self.headers, **(headers or {})}
        data = None
        if files:
            data, upload_headers = multipart(files['file'])
            fields.update(upload_headers)
        elif json is not None:
            data = json_module.dumps(json).encode('utf-8')
            fields['Content-Type'] = 'application/json'
        request = Request(url, method=method, headers=fields, data=data)
        try:
            try:
                raw = self.opener.open(request, timeout=self.timeout if timeout is None else timeout)
            except HTTPError as response:
                raw = response
            with raw:
                yield Response(raw, method=method)
        except (URLError, http.client.HTTPException, ConnectionError, TimeoutError) as error:
            raise TransportError('request failed') from error

    def request(self, method, path, **options):
        with self.stream(method, path, **options) as response:
            response.read()
            return response

    def get(self, path, **options):
        return self.request('GET', path, **options)

    def post(self, path, **options):
        return self.request('POST', path, **options)

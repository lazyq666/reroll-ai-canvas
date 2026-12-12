"""Private credentials for a client at one Reroll URL and Workspace."""
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import tempfile


def write_json(path, data, *, create=False):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=path.parent, prefix='.' + path.stem + '-')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as output:
            json.dump(data, output)
            output.flush()
            os.fsync(output.fileno())
        if create:
            try:
                os.link(temporary, path)
            except FileExistsError:
                pass  # Another process already created this identity.
        else:
            os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def credential_path(url, name, directory=None, *, scope=''):
    directory = Path(directory or Path.home() / '.config' / 'reroll' / 'mcp').expanduser().resolve()
    identity = url.rstrip('/') + '\n' + name
    if scope:
        identity = scope + '\n' + identity
    digest = hashlib.sha256(identity.encode()).hexdigest()
    return directory / (digest + '.json')


def _windows_protect(data, *, decrypt=False):
    # DPAPI binds the secret to the current Windows user, independently of
    # inherited filesystem ACLs on the selected configuration directory.
    import ctypes
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [('size', wintypes.DWORD), ('data', ctypes.c_void_p)]

    buffer = ctypes.create_string_buffer(data)
    source = Blob(len(data), ctypes.cast(buffer, ctypes.c_void_p))
    result = Blob()
    crypt = ctypes.WinDLL('Crypt32', use_last_error=True)
    call = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    call.restype = wintypes.BOOL
    if not call(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(result)):
        raise OSError('Windows credential protection failed')
    free = ctypes.WinDLL('Kernel32').LocalFree
    free.argtypes = [ctypes.c_void_p]
    free.restype = ctypes.c_void_p
    try:
        return ctypes.string_at(result.data, result.size)
    finally:
        free(result.data)


def store_credential(path, data, *, create=False):
    if os.name == 'nt':
        secret = _windows_protect(data['token'].encode())
        data = {'dpapi': base64.b64encode(secret).decode('ascii'), 'approved': data['approved']}
    write_json(path, data, create=create)


class Credentials:
    def __init__(self, url, name, directory=None, *, scope=''):
        self.name = name
        self.path = credential_path(url, name, directory, scope=scope)
        try:
            self.data = self.load()
        except FileNotFoundError:
            self.data = self.new()
            self.save(create=True)
            self.data = self.load()

    @staticmethod
    def new():
        return {'token': 'reroll_agent_' + secrets.token_urlsafe(32), 'approved': False}

    def load(self):
        data = json.loads(self.path.read_text(encoding='utf-8'))
        if isinstance(data, dict) and 'dpapi' in data and os.name == 'nt':
            data['token'] = _windows_protect(base64.b64decode(data['dpapi'], validate=True), decrypt=True).decode()
            del data['dpapi']
        if not isinstance(data.get('token'), str) or not data['token'].startswith('reroll_agent_') or type(data.get('approved')) is not bool:
            raise ValueError('invalid credential')
        return data

    def save(self, create=False):
        store_credential(self.path, self.data, create=create)

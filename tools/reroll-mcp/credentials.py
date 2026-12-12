"""Private credentials for a client at one Reroll URL and Workspace."""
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
        if not isinstance(data.get('token'), str) or not data['token'].startswith('reroll_agent_') or type(data.get('approved')) is not bool:
            raise ValueError('invalid credential')
        return data

    def save(self, create=False):
        write_json(self.path, self.data, create=create)

    def reset(self):
        self.data = self.new()
        self.save()

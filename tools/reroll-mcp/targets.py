"""Persistent Reroll profiles and credential-free discovery of local services."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
from urllib.parse import urlsplit

from cli_http import Client, TransportError
from credentials import write_json


DEFAULT_URL = 'http://127.0.0.1:3000'
HEALTH_PATH = '/api/agent/installer/status'
SAFE_ID = re.compile(r'[A-Za-z0-9_-]{1,160}')
ALIAS = re.compile(r'[a-z][a-z0-9_-]{0,79}')


class TargetError(ValueError):
    def __init__(self, code, **details):
        super().__init__(code)
        self.code = code
        self.details = details


def config_root():
    return Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config').expanduser() / 'reroll'


def canonical_url(value):
    try:
        if not isinstance(value, str) or len(value) > 2048 or any(ord(char) <= 32 or ord(char) == 127 for char in value) or '\\' in value:
            raise ValueError()
        url = urlsplit(value)
        if (url.scheme not in {'http', 'https'} or not url.hostname or url.username is not None
                or url.password is not None or '?' in value or '#' in value or url.netloc.endswith(':') or url.port == 0):
            raise ValueError()
        host = url.hostname
        if ':' in host:
            host = f'[{ipaddress.IPv6Address(host)}]'
        elif not re.fullmatch(r'[a-z0-9][a-z0-9.-]*', host):
            raise ValueError()
        standard_port = 443 if url.scheme == 'https' else 80
        port = f':{url.port}' if url.port and url.port != standard_port else ''
        return f'{url.scheme}://{host}{port}{url.path.rstrip("/")}'
    except ValueError:
        raise TargetError('invalid_server_url') from None


def url_port(url):
    parts = urlsplit(url)
    return parts.port or (443 if parts.scheme == 'https' else 80)


def port_selector(value):
    text = str(value)
    if not re.fullmatch(r'[0-9]{1,5}', text):
        return None
    port = int(text)
    if not 1 <= port <= 65535:
        raise TargetError('invalid_server_url')
    return port


@dataclass(frozen=True)
class Target:
    url: str
    service_id: str = ''
    workspace_id: str = ''
    name: str = ''

    @property
    def identity(self):
        return (self.service_id, self.workspace_id)

    @property
    def headers(self):
        if not self.service_id:
            return {}
        return {'X-Reroll-Service': self.service_id, 'X-Reroll-Workspace': self.workspace_id}

    @property
    def credential_scope(self):
        return '\n'.join(self.identity) if self.service_id else ''

    def bind(self, health):
        if not health:
            raise TargetError('server_unreachable', url=self.url)
        if self.service_id and self.identity != (health['service_id'], health['workspace_id']):
            raise TargetError('target_changed', url=self.url, workspace_id=self.workspace_id)
        return Target(self.url, health['service_id'], health['workspace_id'], self.name)


def probe(url):
    try:
        with Client(url, timeout=1.5).stream('GET', HEALTH_PATH) as response:
            if not response.is_success or (response.length is not None and response.length > 8192):
                return None
            content = bytearray()
            for chunk in response.iter_bytes():
                content.extend(chunk)
                if len(content) > 8192:
                    return None
        value = json.loads(content)
        if not isinstance(value, dict) or value.get('service') != 'reroll' or value.get('status') != 'ready':
            return None
        for field in ('service_id', 'workspace_id', 'boot_id'):
            item = value.get(field)
            if not isinstance(item, str) or not (SAFE_ID.fullmatch(item) or field == 'workspace_id' and item == ''):
                return None
        return value
    except (OSError, ValueError, TransportError):
        return None


def default_name(url):
    host = urlsplit(url).hostname
    host = 'local' if host in {'localhost', '127.0.0.1', '::1'} else re.sub('[^a-z0-9]+', '-', host).strip('-')
    if not host[0].isalpha():
        host = 'reroll-' + host
    return f'{host[:70]}-{url_port(url)}'


class Profiles:
    def __init__(self, root=None):
        self.root = root or config_root()
        self.directory = self.root / 'profiles'
        self.selection = self.root / 'default-profile.json'

    def saved(self):
        profiles = {}
        for path in sorted(self.directory.glob('*.json')):
            try:
                record = json.loads(path.read_text(encoding='utf-8'))
                name = path.stem
                service, workspace = record['service_id'], record['workspace_id']
                if not (ALIAS.fullmatch(name) and SAFE_ID.fullmatch(service) and (workspace == '' or SAFE_ID.fullmatch(workspace))):
                    continue
                profiles[name] = Target(canonical_url(record['url']), service, workspace, name)
            except (OSError, ValueError, TypeError, KeyError):
                continue
        return profiles

    def default(self):
        try:
            value = json.loads(self.selection.read_text(encoding='utf-8'))['name']
            if not isinstance(value, str) or not ALIAS.fullmatch(value):
                raise ValueError()
            return value
        except FileNotFoundError:
            return None
        except (OSError, ValueError, TypeError, KeyError):
            raise TargetError('profile_store_unavailable') from None

    def health(self, saved):
        records = []
        for path in sorted((self.root / 'instances').glob('*.json')):
            try:
                record = json.loads(path.read_text(encoding='utf-8'))
                if (path.stem == record['boot_id'] and SAFE_ID.fullmatch(path.stem)):
                    records.append((canonical_url(record['url']), path.stem))
            except (OSError, ValueError, TypeError, KeyError):
                continue
        urls = sorted({target.url for target in saved.values()} | {url for url, _ in records})
        if urls:
            with ThreadPoolExecutor(max_workers=min(8, len(urls))) as workers:
                status = dict(zip(urls, workers.map(probe, urls)))
        else:
            status = {}
        live = {url: status[url] for url, boot in records if status[url] and status[url]['boot_id'] == boot}
        return status, live

    def resolve(self, selector=None, *, fresh=False):
        saved = self.saved()
        if selector is None:
            default = self.default()
            if default is not None:
                if default not in saved:
                    raise TargetError('profile_store_unavailable')
                return saved[default]
            selector = DEFAULT_URL
        if not fresh and selector.lower() in saved:
            return saved[selector.lower()]
        port = port_selector(selector)
        if port is None and '://' not in selector:
            raise TargetError('target_not_found')
        if port is not None:
            _, live = self.health({})
            urls = [address for address in live if url_port(address) == port]
            if len(urls) > 1:
                raise TargetError('target_ambiguous', candidates=urls)
            url = urls[0] if urls else f'http://127.0.0.1:{port}'
        else:
            url = canonical_url(selector)
        if fresh:
            return Target(url)
        matches = [target for target in saved.values() if target.url == url]
        identities = {target.identity for target in matches}
        if len(identities) > 1:
            raise TargetError('target_ambiguous', candidates=[target.name for target in matches])
        return next(iter(matches), Target(url))

    def save(self, target, name=None, *, default=True):
        saved = self.saved()
        if not name and not target.name:
            name = default_name(target.url)
            current = saved.get(name)
            if current and (current.url != target.url or current.identity != target.identity):
                key = target.url + '\n' + target.credential_scope
                name = f'{name[:70]}-{hashlib.sha256(key.encode()).hexdigest()[:8]}'
        name = name.lower() if name else target.name
        if not ALIAS.fullmatch(name) or not target.service_id:
            raise TargetError('invalid_profile_name')
        target = Target(target.url, target.service_id, target.workspace_id, name)
        path = self.directory / (name + '.json')
        try:
            write_json(path, asdict(target), create=True)
            if self.saved().get(name) != target:
                raise TargetError('target_name_in_use')
            if default:
                write_json(self.selection, {'name': name})
        except OSError:
            raise TargetError('profile_store_unavailable') from None
        return target

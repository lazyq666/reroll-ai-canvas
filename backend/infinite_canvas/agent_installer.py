"""Serve the standalone CLI, Skill, and credential-free legacy MCP installer."""
from contextlib import contextmanager
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import socket
import tempfile
import uuid
from urllib.parse import urlsplit
import zipfile

from fastapi import Request
from fastapi.responses import JSONResponse, Response

ROOT = Path(__file__).resolve().parents[2]
CLIENTS = {'codex', 'claude-code', 'claude-desktop'}
PLATFORMS = {'macos', 'windows'}
PREFIX = '/api/agent/installer/'
SCRIPTS = {'install.sh', 'install.ps1', 'install.bat'}
PUBLIC_DOWNLOADS = {PREFIX + name for name in (*SCRIPTS, 'reroll.pyz', 'status')}
BOOT_ID = uuid.uuid4().hex
NO_STORE = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}
CLI_FILES = ('bridge.py', 'credentials.py', 'reroll_cli.py', 'reroll_cli_i18n.py',
             'targets.py', 'cli_access.py', 'cli_http.py', 'cli_images.py', 'cli_studio.py', 'SKILL.md')
PACKAGE_FILES = ('pyproject.toml', 'reroll_mcp.py', *CLI_FILES)


def installer_origin(url: str) -> str:
    if not isinstance(url, str) or not re.fullmatch(r'https?://[A-Za-z0-9.\-:\[\]]+/?', url):
        raise ValueError('invalid_installer')
    parsed = urlsplit(url)
    host = parsed.hostname
    if not host or parsed.netloc.endswith(':') or parsed.port == 0:
        raise ValueError('invalid_installer')
    if parsed.netloc.startswith('['):
        host = f'[{ipaddress.IPv6Address(host)}]'
    elif not re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]*[a-z0-9.])?', host):
        raise ValueError('invalid_installer')
    default = 443 if parsed.scheme == 'https' else 80
    if parsed.port is not None and parsed.port != default:
        host = f'{host}:{parsed.port}'
    return f'{parsed.scheme}://{host}'


def lan_addresses(request: Request) -> list[str]:
    from launcher import _lan_ips

    host = (os.getenv('INFINITE_CANVAS_HOST') or '0.0.0.0').strip()
    if host in {'localhost', '127.0.0.1', '::1'}:
        return []
    port = (request.scope.get('server') or (None, None))[1]
    if not port:
        return []
    family = socket.AF_INET if host == '0.0.0.0' else socket.AF_INET6 if host == '::' else socket.AF_UNSPEC
    candidates = _lan_ips() if host == '0.0.0.0' else []
    if host != '0.0.0.0':
        try:
            candidates.extend(str(entry[4][0]) for entry in socket.getaddrinfo(
                socket.gethostname() if host == '::' else host, port, family, socket.SOCK_STREAM,
            ))
        except OSError:
            pass
    addresses = []
    for candidate in candidates:
        try:
            ip = ipaddress.ip_address(candidate)
        except ValueError:
            continue
        ipv4 = ip.ipv4_mapped if isinstance(ip, ipaddress.IPv6Address) else ip
        if (ip.is_loopback or ip.is_unspecified or ip.is_multicast or ip.is_link_local
                or ipv4 and ipv4.is_loopback):
            continue
        authority = f'[{ip}]' if ip.version == 6 else str(ip)
        url = f'http://{authority}:{port}'
        if url not in addresses:
            addresses.append(url)
    return addresses


def build_cli_package() -> bytes:
    package = ROOT / 'tools/reroll-mcp'
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        for name in PACKAGE_FILES:
            archive.write(package / name, name)
        archive.write(package / 'installer/cli_bootstrap.py', '__main__.py')
    return buffer.getvalue()


@contextmanager
def register_local_service(url):
    """Keep the discovery record for the ASGI lifespan, including SIGTERM shutdown."""
    if not url:
        yield
        return
    root = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config').expanduser()
    directory = root / 'reroll' / 'instances'
    path = directory / f'{BOOT_ID}.json'
    temporary = None
    try:
        url = installer_origin(url)
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=directory, mode='w', encoding='utf-8', delete=False) as output:
            temporary = Path(output.name)
            json.dump({'url': url, 'boot_id': BOOT_ID}, output)
        temporary.replace(path)
    except (OSError, ValueError):
        pass  # Discovery is optional for installations with a read-only home.
    try:
        yield
    finally:
        for candidate in (temporary, path):
            if candidate:
                try:
                    candidate.unlink(missing_ok=True)
                except OSError:
                    pass


def catalog(language, namespace='agent.install.'):
    # Installer copy shares the browser's bilingual authority; only literal JSON
    # entries in the reserved agent.install namespace are exported.
    source = (ROOT / 'static/js/i18n/preferences.js').read_text('utf-8')
    entries = re.findall(r'^\s*"(agent\.(?:install|cli)\.[\w]+)":\s*(\{[^\n]+\}),?\s*$', source, re.M)
    return {key: json.loads(value)[language] for key, value in entries if key.startswith(namespace)}


def build_bundle(options):
    client, platform, language = (options.get(key) for key in ('client', 'platform', 'language'))
    url = options.get('url', '')
    if client not in CLIENTS or platform not in PLATFORMS or language not in {'zh', 'en'} or not isinstance(url, str) or len(url) > 2048:
        raise ValueError('invalid_installer')
    url = installer_origin(url)
    messages = catalog(language)
    package = ROOT / 'tools/reroll-mcp'
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', zipfile.ZIP_DEFLATED) as archive:
        def add(name, content, mode=0o644):
            info = zipfile.ZipInfo('Reroll-MCP/' + name)
            info.create_system = 3
            info.external_attr = (0o100000 | mode) << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, content.encode('utf-8') if isinstance(content, str) else content)
        for filename in PACKAGE_FILES:
            add('mcp/' + filename, (package / filename).read_bytes())
        add('install.py', (package / 'installer/install.py').read_bytes())
        add('settings.json', json.dumps({'client': client, 'platform': platform, 'url': url.rstrip('/'), 'language': language}, ensure_ascii=False))
        add('messages.json', json.dumps(messages, ensure_ascii=False))
        add('README.txt', messages['agent.install.readme'] + '\n\n' + messages['agent.install.address'] + ': ' + url + '\n')
        launchers = ('Install.command',) if platform == 'macos' else ('Install.cmd', 'Install.ps1')
        for filename in launchers:
            script = (package / 'installer' / filename).read_text('utf-8')
            for marker, key in [('START', 'starting'), ('FAIL', 'failed'), ('CLOSE', 'close')]:
                text = messages['agent.install.' + key]
                quoted = shlex.quote(text) if platform == 'macos' else "'" + text.replace("'", "''") + "'"
                script = script.replace('@@' + marker + '@@', quoted)
            if platform == 'windows':
                script = script.replace('\n', '\r\n')
                if filename.endswith('.ps1'):
                    script = '\ufeff' + script  # Windows PowerShell 5.1 UTF-8 detection.
            add(filename, script, 0o755 if platform == 'macos' else 0o644)
    return buffer.getvalue()


def install_routes(app):
    @app.get(PREFIX + 'status')
    def status(request: Request):
        return JSONResponse({'service': 'reroll', 'status': 'ready', 'boot_id': BOOT_ID,
                             **request.app.state.agent_identity()}, headers=NO_STORE)

    @app.get(PREFIX + 'reroll.pyz')
    def package():
        return Response(build_cli_package(), media_type='application/zip', headers={
            **NO_STORE, 'Content-Disposition': 'attachment; filename="reroll.pyz"',
        })

    @app.get(PREFIX + '{script}')
    def cli_installer(script: str, request: Request):
        if script not in SCRIPTS:
            return JSONResponse({'code': 'not_found'}, status_code=404)
        try:
            origin = installer_origin(f'{request.url.scheme}://{request.headers.get("host", "")}')
        except ValueError:
            return JSONResponse({'code': 'invalid_installer'}, status_code=400)
        template = ROOT / 'tools/reroll-mcp/installer' / ('cli-' + script)
        content = template.read_text(encoding='utf-8').replace('@REROLL_BASE_URL@', origin)
        if script != 'install.sh':
            content = content.replace('\n', '\r\n')
        return Response(content, media_type='text/plain', headers=NO_STORE)

    @app.post('/api/account/agent-installer')
    async def download(request: Request):
        actor = getattr(request.state, 'user', None)
        if not actor or actor.get('status') != 'active' or actor.get('role') not in {'admin', 'designer'}:
            return JSONResponse({'code': 'forbidden'}, status_code=403)
        try:
            body = bytearray()
            async for chunk in request.stream():
                body.extend(chunk)
                if len(body) > 4096:
                    raise ValueError()
            options = json.loads(body)
            if not isinstance(options, dict):
                raise ValueError()
            data = build_bundle(options)
        except (ValueError, TypeError):
            return JSONResponse({'code': 'invalid_installer'}, status_code=400)
        return Response(data, media_type='application/zip', headers={
            'Content-Disposition': f'attachment; filename="Reroll-MCP-{options["client"]}-{options["platform"]}.zip"',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        })

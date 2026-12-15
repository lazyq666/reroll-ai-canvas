"""Install the CLI, Skill and optional stdio MCP bridge for the current user."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import zipfile

from bridge import Bridge
from cli_access import authorized_summary, credential_file, credential_options, row
from cli_http import Client, TransportError
from credentials import Credentials, store_credential, write_json
from targets import SAFE_ID, Profiles, Target, TargetError, canonical_url, config_root, probe


PATH_MARKER = '# Reroll CLI PATH'
CLIENT_NAME = 'Reroll CLI'


def replace_file(path, content, mode=0o600):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor, name = tempfile.mkstemp(dir=path.parent)
    temporary = Path(name)
    try:
        with os.fdopen(descriptor, 'wb') as output:
            output.write(content)
        temporary.chmod(mode)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def posix_path():
    home = Path.home()
    shell = Path(os.environ.get('SHELL', '')).name
    if shell == 'fish':
        path = config_root().parent / 'fish/conf.d/reroll.fish'
        replace_file(path, b'fish_add_path --prepend $HOME/.local/bin\n')
        return
    dotdir = Path(os.environ.get('ZDOTDIR') or home)
    bash_login = next((home / file for file in ('.bash_profile', '.bash_login') if (home / file).is_file()), home / '.profile')
    files = [dotdir / '.zshrc', dotdir / '.zprofile'] if shell == 'zsh' else [home / '.bashrc', bash_login]
    line = f'\n{PATH_MARKER}\ncase ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) export PATH="$HOME/.local/bin:$PATH" ;; esac\n'
    for path in files:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with path.open('a+b') as config:
            config.seek(0)
            if PATH_MARKER.encode() not in config.read():
                config.write(line.encode())


def windows_path(directory):
    if sys.platform != 'win32':
        return
    import ctypes
    import winreg

    with winreg.CreateKey(winreg.HKEY_CURRENT_USER, 'Environment') as env:
        try:
            existing, kind = winreg.QueryValueEx(env, 'Path')
        except FileNotFoundError:
            existing, kind = '', winreg.REG_EXPAND_SZ
        if not isinstance(existing, str):
            raise OSError('invalid user PATH')
        entries = {os.path.normcase(os.path.normpath(os.path.expandvars(item))) for item in existing.split(';') if item}
        if os.path.normcase(os.path.normpath(directory)) not in entries:
            winreg.SetValueEx(env, 'Path', 0, kind, ';'.join(filter(None, [str(directory), existing])))
    ctypes.windll.user32.SendMessageTimeoutW(0xffff, 0x001a, 0, ctypes.c_wchar_p('Environment'), 2, 1000, None)


def verify_bootstrap(url, encoded):
    if not re.fullmatch(r'[A-Za-z0-9_-]{1,2048}', encoded):
        raise TargetError('invalid_bootstrap')
    envelope = json.loads(base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)))
    if not isinstance(envelope, dict) or set(envelope) != {'target', 'service_id', 'workspace_id', 'grant'}:
        raise TargetError('invalid_bootstrap')
    if canonical_url(envelope['target']) != url:
        raise TargetError('target_changed')
    for field in ('service_id', 'workspace_id'):
        if not isinstance(envelope[field], str) or not SAFE_ID.fullmatch(envelope[field]):
            raise TargetError('invalid_bootstrap')
    grant = envelope['grant']
    if not isinstance(grant, str) or not re.fullmatch(r'rsb_[A-Za-z0-9_-]{43}', grant):
        raise TargetError('invalid_bootstrap')
    target = Target(url, envelope['service_id'], envelope['workspace_id']).bind(probe(url))
    credential = Credentials.new()
    hostname = ''.join(char for char in socket.gethostname().split('.')[0] if char.isprintable()).strip()
    device = f'Reroll CLI · {hostname}'[:80] if hostname else 'Reroll CLI'
    response = Client(url, headers=target.headers).post('api/agent/bootstrap/redeem', timeout=10, json={
        'grant': grant, 'name': device, 'token_hash': hashlib.sha256(credential['token'].encode()).hexdigest(),
    })
    value = response.json()
    if not response.is_success or value != {'authorized': True}:
        code = value.get('code','') if isinstance(value, dict) else ''
        known = ('agent_access_disabled', 'bootstrap_unavailable', 'forbidden', 'target_changed', 'token_limit')
        raise TargetError(code if code in known else 'invalid_bootstrap')
    # Use the same authenticated info and model checks as doctor before changing
    # an existing installation or its selected profile.
    bridge = Bridge(url, token=credential['token'], binding=target, client=Client(url))
    live = bridge.info()
    summary = authorized_summary(bridge, live)
    credential['approved'] = True
    return target, credential, summary


def save_connected_profile(profiles, target, credential):
    path = credential_file(target)
    original = path.read_bytes() if path.is_file() else None
    store_credential(path, credential)
    written = path.read_bytes()
    try:
        return profiles.save(target)
    except (OSError, TargetError):
        # A profile failure must not replace the previously usable credential.
        # Another successful install may already have published a newer grant.
        if path.read_bytes() == written:
            if original is None:
                path.unlink(missing_ok=True)
            else:
                replace_file(path, original)
        raise


def skill_plugin(directory, source):
    # Magpie Library can import a local plugin via its CLI. Never offer the
    # Reroll config root (which also contains credentials) for recursive import.
    plugin = directory / 'skill-plugin'
    manifest = plugin / '.claude-plugin/plugin.json'
    skill = plugin / 'skills/reroll/SKILL.md'
    allowed = {manifest, manifest.parent, skill, skill.parent, skill.parent.parent}
    try:
        if plugin.is_symlink() or any(path not in allowed or path.is_symlink() for path in plugin.rglob('*')):
            return None
        replace_file(manifest, b'{"name":"reroll","description":"Reroll CLI Skill"}\n')
        replace_file(skill, source)
        return str(plugin.absolute())
    except OSError:
        return None


def mcp_python(destination):
    import tomllib

    def run(*command, timeout=20):
        subprocess.run(list(command), check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=timeout,
                       env={k: v for k, v in os.environ.items() if not k.startswith('REROLL_')})

    def check(python):
        run(str(python), '-I', str(destination), '--check-mcp')
        return str(python)

    # Keep the standalone CLI usable offline. Only the access prompt opts into
    # installing the bridge's dependencies, never into the system interpreter.
    try:
        return check(sys.executable)
    except subprocess.CalledProcessError:
        pass
    with zipfile.ZipFile(destination) as package:
        requirements = tomllib.loads(package.read('pyproject.toml').decode())['project']['dependencies']
    digest = hashlib.sha256(json.dumps([sys.version, requirements]).encode()).hexdigest()[:16]
    runtime = destination.parent / ('mcp-' + digest)
    python = runtime / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
    try:
        runtime.mkdir(mode=0o700)
    except FileExistsError:
        if runtime.is_symlink() or not (runtime / '.ready').is_file():
            raise OSError('runtime unavailable') from None
        return check(python)
    try:
        run(sys.executable, '-I', '-m', 'venv', str(runtime), timeout=60)
        run(str(python), '-I', '-m', 'pip', '--isolated', '--disable-pip-version-check', '--no-input',
            'install', '--only-binary=:all:', '--retries', '1', *requirements, timeout=120)
        check(python)
        (runtime / '.ready').touch()
        return str(python)
    except BaseException:
        shutil.rmtree(runtime, ignore_errors=True)
        raise


def prepare_mcp(destination, target):
    destination = destination.absolute()
    try:
        python = mcp_python(destination)
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, zipfile.BadZipFile):
        return {'status': 'unavailable', 'reason': 'mcp_dependencies_unavailable'}
    # A URL may have several saved workspaces after a port is reused.
    env = {'REROLL_URL': target.url, 'REROLL_TARGET': target.name,
           'REROLL_CLIENT_NAME': CLIENT_NAME, 'REROLL_ALLOWED_DIRS': '[]'}
    if os.getenv('REROLL_CREDENTIAL_DIR'):
        env['REROLL_CREDENTIAL_DIR'] = str(credential_file(target).parent)
    if os.getenv('XDG_CONFIG_HOME'):
        env['XDG_CONFIG_HOME'] = str(config_root().absolute().parent)
    return {'status': 'ready', 'command': python, 'args': ['-I', str(destination), '--mcp'], 'env': env}


def retry_mcp(url):
    # Never consume a new grant or accept a legacy environment token on retry.
    os.environ['REROLL_CLIENT_NAME'] = CLIENT_NAME
    url = canonical_url(url)
    profiles = Profiles()
    target = profiles.saved().get(profiles.default())
    if not target or target.url != url:
        target = profiles.resolve(url)
    if not target.name or not credential_file(target).is_file():
        raise TargetError('authorization_required')
    target = target.bind(probe(target.url))
    Bridge(target.url, binding=target, **credential_options(target)).info()
    launch = prepare_mcp(Path(sys.argv[0]), target)
    print(json.dumps(launch))
    return 0 if launch['status'] == 'ready' else 1


def install(base_url, bootstrap=None, *, with_mcp=False):
    url = canonical_url(base_url)
    archive = Path(sys.argv[0])
    with zipfile.ZipFile(archive) as package:
        skill_source = package.read('SKILL.md')
    authorization = None
    if bootstrap is not None:
        target, credential, authorization = verify_bootstrap(url, bootstrap)
    else:
        target = Target(url).bind(probe(url))
    root = config_root()
    if os.name == 'nt':
        local = Path(os.environ['LOCALAPPDATA']) / 'Reroll'
        destination = local / 'cli/reroll.pyz'
        binary = local / 'bin'
        launcher = os.getenv('REROLL_INSTALL_PYTHON', 'py')
        command = {'py': 'py.exe -3', 'python': 'python.exe', 'python3': 'python3.exe'}[launcher]
        wrapper = f'@echo off\r\n{command} -I "%~dp0..\\cli\\reroll.pyz" %*\r\n'
        filename = binary / 'reroll.cmd'
    else:
        destination = root / 'cli/reroll.pyz'
        binary = Path.home() / '.local/bin'
        wrapper = f'#!/bin/sh\nexec {shlex.quote(sys.executable)} -I {shlex.quote(str(destination))} "$@"\n'
        filename = binary / 'reroll'

    replace_file(destination, archive.read_bytes())
    skill = root / 'skills/reroll/SKILL.md'
    replace_file(skill, skill_source)
    replace_file(filename, wrapper.encode(), 0o755)
    if os.name == 'nt':
        windows_path(binary)
    else:
        posix_path()
    profiles = Profiles(root)
    matching = next((item for item in profiles.saved().values()
                     if item.url == target.url and item.identity == target.identity), None)
    if authorization is not None:
        selected = save_connected_profile(profiles, matching or target, credential)
        if with_mcp:
            authorization['skill_plugin_path'] = skill_plugin(destination.parent, skill_source)
            authorization['mcp'] = prepare_mcp(destination, selected)
        print(json.dumps({'status': 'ready', 'target': row(selected, selected.name,
                          {'service_id': target.service_id, 'workspace_id': target.workspace_id}),
                          'cli_path': str(filename), 'skill_path': str(skill), **authorization}, ensure_ascii=True))
    else:
        # A package-only update preserves an existing default and its device.
        matching = matching or profiles.save(target, default=False)
        if profiles.default() is None:
            write_json(profiles.selection, {'name': matching.name}, create=True)
        print(f'Reroll CLI installed at {filename}')
        print(f'Skill: {skill}')


def mcp_main(check):
    # Use the bridge shipped by this service, never an unrelated executable on PATH.
    from importlib.metadata import version
    try:
        import reroll_mcp
        major, minor = version('mcp').split('.')[:2]
        if major != '1' or int(minor) < 20:
            return 1
    except (ImportError, ValueError):
        return 1
    if check:
        return 0
    # GUI clients may inherit legacy token and target overrides from a login shell.
    selected = Profiles().saved().get(os.environ.get('REROLL_TARGET'))
    if not selected or selected.url != os.environ.get('REROLL_URL'):
        return 1
    os.environ.pop('REROLL_AGENT_TOKEN', None)
    os.environ['REROLL_CLIENT_NAME'] = CLIENT_NAME
    reroll_mcp.main()
    return 0


def main():
    if sys.argv[1:] in (['--mcp'], ['--check-mcp']):
        return mcp_main(sys.argv[1] == '--check-mcp')
    if len(sys.argv) > 1 and sys.argv[1] in ('--install', '--prepare-mcp'):
        try:
            arguments = sys.argv[2:]
            if sys.argv[1] == '--prepare-mcp':
                if len(arguments) != 1:
                    raise TargetError('invalid_server_url')
                return retry_mcp(arguments[0])
            if len(arguments) == 1:
                install(arguments[0])
            elif arguments[1:] in (['--bootstrap-stdin'], ['--bootstrap-stdin', '--with-mcp']):
                with_mcp = '--with-mcp' in arguments
                if with_mcp:
                    os.environ['REROLL_CLIENT_NAME'] = CLIENT_NAME
                install(arguments[0], sys.stdin.readline(2050).strip(), with_mcp=with_mcp)
            else:
                raise TargetError('invalid_bootstrap')
        except (OSError, KeyError, TypeError, ValueError, TransportError, zipfile.BadZipFile) as error:
            reason = error.code if isinstance(error, TargetError) else type(error).__name__
            print(f'Reroll CLI installation failed ({reason}).', file=sys.stderr)
            return 1
        return 0
    from reroll_cli import main as cli_main
    return cli_main()


if __name__ == '__main__':
    raise SystemExit(main())

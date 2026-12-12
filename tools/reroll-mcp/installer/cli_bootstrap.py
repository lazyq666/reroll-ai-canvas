"""Install the CLI zipapp and its Skill into the current user's directories."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import socket
import sys
import tempfile
import zipfile

from bridge import Bridge
from cli_access import authorized_summary, credential_file, row
from cli_http import Client, TransportError
from credentials import Credentials, store_credential, write_json
from targets import SAFE_ID, Profiles, Target, TargetError, canonical_url, config_root, probe


PATH_MARKER = '# Reroll CLI PATH'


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


def install(base_url, bootstrap=None):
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
        print(json.dumps({'status': 'ready', 'target': row(selected, selected.name,
                          {'service_id': target.service_id, 'workspace_id': target.workspace_id}),
                          'skill_path': str(skill), **authorization}, ensure_ascii=True))
    else:
        # A package-only update preserves an existing default and its device.
        matching = matching or profiles.save(target, default=False)
        if profiles.default() is None:
            write_json(profiles.selection, {'name': matching.name}, create=True)
        print(f'Reroll CLI installed at {filename}')
        print(f'Skill: {skill}')


def main():
    if len(sys.argv) > 1 and sys.argv[1] == '--install':
        try:
            arguments = sys.argv[2:]
            if len(arguments) == 1:
                install(arguments[0])
            elif len(arguments) == 2 and arguments[1] == '--bootstrap-stdin':
                install(arguments[0], sys.stdin.readline(2050).strip())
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

"""Install the CLI zipapp and its Skill into the current user's directories."""
import hashlib
import os
from pathlib import Path
import shlex
import sys
import tempfile
import zipfile

from credentials import write_json
from targets import Profiles, Target, TargetError, canonical_url, config_root, default_name, probe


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


def install(base_url):
    url = canonical_url(base_url)
    target = Target(url).bind(probe(url))
    archive = Path(sys.argv[0])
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
    with zipfile.ZipFile(archive) as package:
        replace_file(skill, package.read('SKILL.md'))
    profiles = Profiles(root)
    saved = profiles.saved()
    matching = next((item for item in saved.values() if item.url == target.url and item.identity == target.identity), None)
    # Install from a second service without disturbing the current selection.
    if not matching:
        name = default_name(target.url)
        if name in saved:
            suffix = hashlib.sha256(target.credential_scope.encode()).hexdigest()[:8]
            name = f'{name[:70]}-{suffix}'
        matching = profiles.save(target, name, default=False)
    if profiles.default() is None:
        write_json(profiles.selection, {'name': matching.name}, create=True)
    replace_file(filename, wrapper.encode(), 0o755)
    if os.name == 'nt':
        windows_path(binary)
    else:
        posix_path()
    print(f'Reroll CLI installed at {filename}')
    print(f'Skill: {skill}')
    if os.name != 'nt':
        print('In the current shell, run: export PATH="$HOME/.local/bin:$PATH"')
    print(f'Check your connection: reroll doctor --target {url}')


def main():
    if len(sys.argv) == 3 and sys.argv[1] == '--install':
        try:
            install(sys.argv[2])
        except (OSError, KeyError, TargetError, zipfile.BadZipFile) as error:
            reason = error.code if isinstance(error, TargetError) else type(error).__name__
            print(f'Reroll CLI installation failed ({reason}).', file=sys.stderr)
            return 1
        return 0
    from reroll_cli import main as cli_main
    return cli_main()


if __name__ == '__main__':
    raise SystemExit(main())

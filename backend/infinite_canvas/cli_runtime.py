"""Provider CLI discovery and child environments for desktop and shell launches."""
from __future__ import annotations

import asyncio
import os
import shutil
import sys


def _search_path(env) -> str | None:
    if sys.platform != "darwin":
        return None
    # Finder often omits user tools and both Homebrew locations. Keep the
    # inherited order and never introduce an empty (current directory) entry.
    paths = (env.get("PATH") or os.defpath).split(os.pathsep)
    for directory in (os.path.expanduser("~/.local/bin"), "/opt/homebrew/bin", "/usr/local/bin"):
        if directory not in paths:
            paths.append(directory)
    return os.pathsep.join(paths)


def find_cli(*names: str) -> str:
    path = _search_path(os.environ)
    for name in names:
        found = shutil.which(name, path=path)
        if found:
            return found
    return ""


def cli_environment(env=None):
    # npm launchers also need /usr/bin/env to find node. Never modify the host
    # process or merge account-specific environments with the parent again.
    source = os.environ if env is None else env
    path = _search_path(source)
    if path is None or path == source.get("PATH"):
        return env
    return {**source, "PATH": path}


async def start_cli(*argv, env=None, **kwargs):
    return await asyncio.create_subprocess_exec(*argv, env=cli_environment(env), **kwargs)

"""Stable identity and storage scope for one source checkout."""

from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path


INSTALLATIONS_DIRECTORY = "installations"
INSTALLATION_ID_ENV = "INFINITE_CANVAS_INSTALLATION_ID"
DESKTOP_CONTROL_DIR_ENV = "INFINITE_CANVAS_DESKTOP_CONTROL_DIR"


def installation_identity(project_dir: str | Path) -> str:
    """Use the host's durable identity, or the original checkout identity."""

    configured = os.environ.get(INSTALLATION_ID_ENV)
    if configured is not None:
        if not re.fullmatch(r"[0-9a-f]{24}", configured):
            raise ValueError(f"{INSTALLATION_ID_ENV} must be 24 lowercase hex digits")
        return configured
    canonical = str(Path(project_dir).expanduser().resolve())
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:24]


def installation_directory(
    base_directory: str | Path,
    project_dir: str | Path,
) -> Path:
    """Scope an operating-system data root to one project checkout."""

    return (
        Path(base_directory).expanduser().resolve()
        / INSTALLATIONS_DIRECTORY
        / installation_identity(project_dir)
    )


__all__ = [
    "DESKTOP_CONTROL_DIR_ENV",
    "INSTALLATION_ID_ENV",
    "INSTALLATIONS_DIRECTORY",
    "installation_directory",
    "installation_identity",
]

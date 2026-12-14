"""Durable public team metadata for one host installation."""

from __future__ import annotations

import json
import os
import stat
import tempfile
import uuid
from collections.abc import Mapping
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path

from .device_state import identity_file_lock


VERSION = 1


@dataclass(frozen=True)
class HostIdentity:
    team_id: str
    team_name: str
    updated_at: str
    version: int = VERSION


def _uuid4(value: object) -> str:
    if not isinstance(value, str):
        return ""
    try:
        identity = uuid.UUID(value.strip())
    except ValueError:
        return ""
    return str(identity) if identity.version == 4 else ""


def _read_record(path: Path) -> dict[str, object]:
    try:
        record = json.loads(path.read_text(encoding="utf-8-sig"))
    except (FileNotFoundError, ValueError):
        return {}
    if isinstance(record, dict) and record.get("version") == VERSION:
        return record
    return {}


def _write_record(path: Path, identity: HostIdentity) -> None:
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            mode="w",
            encoding="utf-8",
            delete=False,
        ) as output:
            temporary = Path(output.name)
            # Windows inherits the application-state directory's ACL.
            if os.name == "posix":
                os.fchmod(output.fileno(), 0o600)
            json.dump(asdict(identity), output, ensure_ascii=False, indent=2)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def load_host_identity(
    state_dir: str | Path,
    *,
    environment: Mapping[str, str] | None = None,
) -> HostIdentity:
    """Load or create an identity, persisting valid environment overrides."""
    env = os.environ if environment is None else environment
    requested_id = _uuid4(env.get("INFINITE_CANVAS_TEAM_ID"))
    requested_name = env.get("INFINITE_CANVAS_TEAM_NAME", "").strip()
    directory = Path(state_dir).expanduser()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = directory / "host-identity.json"

    with identity_file_lock(directory / ".host-identity.lock"):
        record = _read_record(path)
        saved_id = record.get("team_id")
        saved_name = record.get("team_name")
        updated_at = record.get("updated_at")
        team_id = requested_id or _uuid4(saved_id) or str(uuid.uuid4())
        team_name = requested_name or (saved_name if isinstance(saved_name, str) else "")

        if (
            team_id == saved_id
            and team_name == saved_name
            and isinstance(updated_at, str)
            and updated_at
        ):
            identity = HostIdentity(team_id, team_name, updated_at)
            if os.name == "posix" and stat.S_IMODE(path.stat().st_mode) != 0o600:
                _write_record(path, identity)
            return identity

        identity = HostIdentity(team_id, team_name, datetime.now(timezone.utc).isoformat())
        _write_record(path, identity)
        return identity

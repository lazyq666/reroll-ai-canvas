"""Conservative manual and scheduled collection of unreferenced Workspace media.

The application freezes HTTP work and realtime mutations during collection.
Manual cleanup removes only a previously previewed set; scheduled cleanup
tracks when unreferenced files are first observed and removes them only after
they remain continuously unreferenced for the configured retention period;
confirmed record erasure removes only that record's released files. All paths
recheck references, and media used during this service session is temporarily
pinned.
"""

from __future__ import annotations

import asyncio
import datetime
import html
import json
import logging
import os
import re
import sqlite3
import stat
import threading
import time
import uuid
import unicodedata
from contextlib import asynccontextmanager, closing
from dataclasses import dataclass
from pathlib import Path
from typing import Awaitable, Callable
from urllib.parse import unquote, urlsplit

from .media import _MEDIA_EXTENSIONS


# Legacy Canvas snapshots can contain inline media and exceed 64 MiB.
_MAX_JSON_REFERENCE_BYTES = 256 * 1024 * 1024
_LEGACY_MATTING_MODELS = {
    ('models', 'matting', 'birefnet-general.onnx'),
    ('models', 'matting', 'birefnet-general-lite.onnx'),
}
DEFAULT_AUTO_CLEANUP_DAYS = 30
MIN_AUTO_CLEANUP_DAYS = 1
MAX_AUTO_CLEANUP_DAYS = 365
AUTO_CLEANUP_CHECK_INTERVAL_SECONDS = 86400
_AUTO_CLEANUP_STATE_VERSION = 1


class MediaCleanupError(Exception):
    def __init__(self, code: str = "unreadable") -> None:
        super().__init__(code)
        self.code = code


class MediaCleanupGate:
    """Drain admitted requests and mutations before the short exclusive scan."""

    def __init__(self) -> None:
        self._condition = asyncio.Condition()
        self._active = 0
        self._exclusive = False

    @asynccontextmanager
    async def activity(self):
        async with self._condition:
            await self._condition.wait_for(lambda: not self._exclusive)
            self._active += 1
        try:
            yield
        finally:
            async with self._condition:
                self._active -= 1
                self._condition.notify_all()

    @asynccontextmanager
    async def exclusive(self, *, timeout: float = 10.0, skip_if_active: bool = False):
        async with self._condition:
            if self._exclusive or (skip_if_active and self._active > 0):
                raise MediaCleanupError("busy")
            self._exclusive = True
        try:
            async with self._condition:
                try:
                    await asyncio.wait_for(
                        self._condition.wait_for(lambda: self._active == 0), timeout
                    )
                except TimeoutError as exc:
                    raise MediaCleanupError("busy") from exc
            yield
        finally:
            async with self._condition:
                self._exclusive = False
                self._condition.notify_all()


class MediaCleanupTraffic:
    """ASGI admission, including uploads and reads that lazily persist data."""

    def __init__(self, app, *, gate, lease, admission=None) -> None:
        self.app, self.gate, self.lease = app, gate, lease
        self.admission = admission

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        cleanup_paths = {
            "/api/workspace-storage-settings/cleanup/scan",
            "/api/workspace-storage-settings/cleanup/confirm",
            "/api/workspace-storage-settings/cloud",
        }
        record_deletion = scope.get("method") == "DELETE" and re.fullmatch(r"/api/music/runs/[^/]+", path)
        if scope["type"] != "http" or path in cleanup_paths or record_deletion:
            return await self.app(scope, receive, send)
        async with self.gate.activity():
            code = self.admission(path) if self.admission else None
            if code:
                from starlette.responses import JSONResponse
                return await JSONResponse({'code': code, 'detail': {'code': code}}, status_code=503)(scope, receive, send)
            if path.startswith(("/assets/", "/api/storage-files/")):
                self.lease(path)
            await self.app(scope, receive, send)


@dataclass(frozen=True)
class Candidate:
    relative: str
    fingerprint: tuple[int, int, int, int, int]

    @property
    def size(self) -> int:
        return self.fingerprint[2]


class WorkspaceMediaCleanup:
    def __init__(self, *, now=time.time) -> None:
        self._now = now
        self._started = now()
        self._leases: set[str] = set()
        self._lease_lock = threading.Lock()
        self._plans: dict[str, tuple] = {}

    @staticmethod
    def _tokens(value: str) -> set[str]:
        # Basenames and content identities also protect old relative/absolute
        # URLs, Markdown references and URL aliases. Ambiguity retains bytes.
        decoded = unicodedata.normalize("NFC", html.unescape(unquote(value))).casefold()
        tokens = set(re.findall(r"[\w.\-]+", decoded))
        for segment in re.split(r'''[/\\"'<>?\#\r\n]''', decoded):
            tokens.add(segment)
            tokens.add(segment.rstrip(")] \t"))
        return tokens

    def lease(self, value: str) -> None:
        with self._lease_lock:
            self._leases.update(self._tokens(value))

    @staticmethod
    def _fingerprint(path: Path) -> tuple[int, int, int, int, int]:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise MediaCleanupError()
        return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)

    def _collect_value(self, value, used: set[str]) -> None:
        if isinstance(value, str):
            used.update(self._tokens(value))
        elif isinstance(value, dict):
            for key, item in value.items():
                self._collect_value(key, used)
                self._collect_value(item, used)
        elif isinstance(value, list):
            for item in value:
                self._collect_value(item, used)

    @staticmethod
    def _close_backup_containers(text: str) -> str:
        # Some legacy corrupt-* backups end after a complete JSON value. Only
        # append missing object/array delimiters; never invent or discard a
        # string/value. json.loads below still validates the entire document.
        closers: list[str] = []
        quoted = escaped = False
        for char in text:
            if quoted:
                if escaped:
                    escaped = False
                elif char == '\\':
                    escaped = True
                elif char == '"':
                    quoted = False
            elif char == '"':
                quoted = True
            elif char in '{[':
                closers.append('}' if char == '{' else ']')
            elif char in '}]':
                if not closers or closers.pop() != char:
                    raise MediaCleanupError()
        if quoted or not closers:
            raise MediaCleanupError()
        return text + ''.join(reversed(closers))

    def _reference_json(self, path: Path, *, recovery_backup: bool):
        if path.stat().st_size > _MAX_JSON_REFERENCE_BYTES:
            raise MediaCleanupError()
        text = path.read_text(encoding='utf-8-sig')
        try:
            return json.loads(text)
        except json.JSONDecodeError as error:
            if (not recovery_backup
                    or not re.fullmatch(r'.+\.corrupt-\d{8}-\d{6}\.json\.bak', path.name)
                    or error.pos < len(text.rstrip())):
                raise
            return json.loads(self._close_backup_containers(text))

    def _database(self, path: Path, used: set[str], *, released_run_id: str = "") -> None:
        # Reconnect catch-up events and idempotency acknowledgements are not
        # restorable content. Bounded canvas_mutations *are* roots (both sides).
        ignored = {"canvas_events", "canvas_operation_receipts", "applied_generation_effects"}
        with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
            connection.execute("BEGIN")
            if connection.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise MediaCleanupError()
            tables = [row[0] for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )]
            for table in tables:
                if table in ignored or table.startswith("sqlite_"):
                    continue
                quoted = '"' + table.replace('"', '""') + '"'
                query = f"SELECT * FROM {quoted}"
                if table == "generation_log_payloads":
                    query += " WHERE payload_digest IN (SELECT payload_digest FROM canvas_logs)"
                if table in {"generation_effect_outbox", "generation_publication_receipts"}:
                    # Pending retry payloads are durable reference roots below;
                    # only a claimed writer (or unknown state) prevents scanning.
                    if connection.execute(f"SELECT 1 FROM {quoted} WHERE state NOT IN ('pending', 'completed') LIMIT 1").fetchone():
                        raise MediaCleanupError("busy")
                parameters = ()
                if released_run_id and table in {
                    "generation_runs", "generation_run_payloads", "generation_run_attempts",
                    "generation_run_remote_refs", "generation_run_outputs",
                }:
                    query += " WHERE run_id <> ?"
                    parameters = (released_run_id,)
                cursor = connection.execute(query, parameters)
                columns = [column[0] for column in cursor.description]
                for row in cursor:
                    for column, value in zip(columns, row):
                        if isinstance(value, bytes):
                            raise MediaCleanupError()
                        if column.endswith("_json") and value is not None:
                            self._collect_value(json.loads(value), used)
                        else:
                            self._collect_value(value, used)

    @staticmethod
    def _empty_publication_sidecar(path: Path) -> bool:
        # Publishing a verified SQLite backup renames the main file, but its
        # integrity-check connection can leave empty WAL/index sidecars behind.
        # Only a known publication with no remaining database and an empty WAL
        # is proven to contain no recoverable references. Keep the files intact.
        match = re.fullmatch(
            r"\.(canvas-content\.sqlite3|generation-runs\.sqlite3)\."
            r"[a-f0-9]{32}\.(?:publish|resume)-(?:wal|shm)", path.name
        )
        if not match:
            return False
        temporary = path.with_name(path.name.rsplit('-', 1)[0])
        wal = temporary.with_name(temporary.name + '-wal')
        return (
            path.with_name(match[1]).is_file()
            and not temporary.exists()
            and wal.is_file()
            and not wal.is_symlink()
            and wal.stat().st_size == 0
        )

    def _references(self, root: Path, *, sqlite_authority: bool, released_run_id: str = "") -> set[str]:
        used: set[str] = set()
        data = root / "data"
        if not data.is_dir() or data.is_symlink():
            raise MediaCleanupError()
        if sqlite_authority and not all((data / name).is_file() for name in (
            "canvas-content.sqlite3", "generation-runs.sqlite3"
        )):
            raise MediaCleanupError()
        def fail(_error):
            raise MediaCleanupError()
        for directory, dirs, files in os.walk(data, followlinks=False, onerror=fail):
            folder = Path(directory)
            if any((folder / name).is_symlink() for name in dirs + files):
                raise MediaCleanupError()
            if sqlite_authority and folder == data:
                dirs[:] = [name for name in dirs if name != "canvases"]
            for name in files:
                path = folder / name
                if name == ".DS_Store":
                    continue
                if sqlite_authority and folder == data and self._empty_publication_sidecar(path):
                    continue
                if sqlite_authority and folder == data and name in {
                    "generation-history.json", "generation-runs.json", "generation-effects.json"
                }:
                    continue
                relative = path.relative_to(data).parts
                if relative in _LEGACY_MATTING_MODELS and stat.S_ISREG(path.lstat().st_mode):
                    # Known regenerable model caches from the old Workspace
                    # layout contain no Canvas references. Leave their bytes.
                    continue
                recovery_backup = relative[0] == 'recovery' and name.endswith('.json.bak')
                if path.suffix in {".sqlite3", ".db"}:
                    self._database(path, used, released_run_id=(
                        released_run_id if sqlite_authority and path == data / "generation-runs.sqlite3" else ""
                    ))
                elif name.endswith(("-wal", "-shm", "-journal")):
                    if not path.with_name(re.sub(r"-(wal|shm|journal)$", "", name)).is_file():
                        raise MediaCleanupError()
                elif path.suffix == ".json" or recovery_backup:
                    payload = self._reference_json(path, recovery_backup=recovery_backup)
                    if released_run_id and not sqlite_authority and path == data / "generation-runs.json":
                        if not isinstance(payload, dict) or not isinstance(payload.get("runs"), list):
                            raise MediaCleanupError()
                        payload = {**payload, "runs": [run for run in payload["runs"]
                            if not isinstance(run, dict) or run.get("id") != released_run_id]}
                    if folder == data and name == "generation-effects.json" and isinstance(payload, dict) and payload.get("pending"):
                        raise MediaCleanupError("busy")
                    self._collect_value(payload, used)
                elif path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".svg"}:
                    # Dedicated covers are outside the candidate directories.
                    continue
                elif path.suffix.lower() in {".txt", ".md", ".yaml", ".yml"}:
                    self._collect_value(path.read_text(encoding="utf-8"), used)
                else:
                    # Unknown records/recovery files must not be silently lost.
                    raise MediaCleanupError()
        with self._lease_lock:
            used.update(self._leases)
        return used

    def _candidates(self, root: Path, *, sqlite_authority: bool,
                    released_run_id: str = "", only_paths: set[str] | None = None) -> list[Candidate]:
        if (root / "assets").is_symlink():
            raise MediaCleanupError()
        used = self._references(root, sqlite_authority=sqlite_authority, released_run_id=released_run_id)
        result = []
        for kind in ("input", "output", "uploads"):
            base = root / "assets" / kind
            if base.is_symlink() or not base.exists():
                continue
            for directory, dirs, files in os.walk(base, followlinks=False):
                folder = Path(directory)
                dirs[:] = [name for name in dirs if not name.startswith('.') and not (folder / name).is_symlink()]
                for name in files:
                    path = folder / name
                    if only_paths is not None and str(path.relative_to(root)) not in only_paths:
                        continue
                    if (name.startswith(".") or not re.fullmatch(r"[\w .-]+", name)
                            or path.suffix.lower() not in _MEDIA_EXTENSIONS
                            or unicodedata.normalize("NFC", name).casefold() in used
                            or (re.fullmatch(r"[a-f0-9]{64}", path.stem) and path.stem in used)):
                        continue
                    try:
                        fingerprint = self._fingerprint(path)
                    except (OSError, MediaCleanupError):
                        continue
                    # Uploads/results from this process remain protected even
                    # between returning their URL and saving a canvas/draft.
                    if max(fingerprint[3:]) >= int(self._started * 1_000_000_000):
                        continue
                    result.append(Candidate(str(path.relative_to(root)), fingerprint))
        return result

    @staticmethod
    def _safe_unlink_target(root: Path, relative: str) -> Path | None:
        canonical_root = root.resolve(strict=True)
        rel_path = Path(relative)
        if rel_path.is_absolute() or not rel_path.parts:
            return None
        current = canonical_root
        for part in rel_path.parts:
            if part in {"", ".", ".."}:
                return None
            current = current / part
            if current.is_symlink():
                return None
        resolved = current.resolve(strict=True)
        if resolved != current or not resolved.is_relative_to(canonical_root):
            return None
        if (root / rel_path).resolve(strict=True) != resolved:
            return None
        return resolved

    def remove_record_files(self, root: Path, run_id: str, urls: list[str], *,
                            sqlite_authority: bool,
                            on_removed: Callable[[set[str]], None] | None = None) -> dict:
        """Reclaim only the terminal record's released, unshared local media.

        Called under the same traffic/generation exclusion as manual cleanup.
        Session leases, recovery content, all other Runs and Canvas references
        still protect files. A failed unlink keeps the record available to retry.
        """
        paths = set()
        for url in urls:
            parsed = urlsplit(url)
            if parsed.scheme or parsed.netloc:
                continue
            value = unquote(parsed.path)
            parts = value.lstrip("/").split("/")
            if (value.startswith("/assets/") and len(parts) >= 3
                    and parts[1] in {"input", "output", "uploads"}
                    and all(part not in {"", ".", ".."} for part in parts) and "\\" not in value):
                paths.add("/".join(parts))
        if not paths:
            return {"file_count": 0, "total_bytes": 0, "retained_count": 0}
        try:
            options = {"sqlite_authority": sqlite_authority, "released_run_id": run_id, "only_paths": paths}
            candidates = self._candidates(root, **options)
            eligible = {item.relative: item for item in self._candidates(root, **options)}
            present = {relative for relative in paths if (root / relative).exists()}
            removed = total = failed = 0
            removed_paths: set[str] = set()
            for item in candidates:
                if eligible.get(item.relative) != item:
                    continue
                try:
                    target = self._safe_unlink_target(root, item.relative)
                    if target is None or self._fingerprint(target) != item.fingerprint:
                        continue
                    target.unlink()
                    removed += 1
                    total += item.size
                    removed_paths.add(item.relative)
                except (OSError, MediaCleanupError):
                    failed += 1
            if removed_paths and on_removed is not None:
                on_removed(removed_paths)
            if failed:
                raise MediaCleanupError("delete_failed")
            return {"file_count": removed, "total_bytes": total, "retained_count": len(present) - removed}
        except (OSError, ValueError, sqlite3.Error) as exc:
            raise MediaCleanupError() from exc

    def scan(self, root: Path, owner: str, *, sqlite_authority: bool) -> dict:
        try:
            candidates = self._candidates(root, sqlite_authority=sqlite_authority)
        except (OSError, ValueError, sqlite3.Error) as exc:
            raise MediaCleanupError() from exc
        self._plans = {key: plan for key, plan in self._plans.items()
                       if plan[0] > self._now() and plan[2] != owner}
        if len(self._plans) >= 16:
            self._plans.pop(next(iter(self._plans)))
        token = uuid.uuid4().hex
        self._plans[token] = (self._now() + 600, str(root), owner, candidates)
        return {"scan_id": token, "file_count": len(candidates),
                "total_bytes": sum(item.size for item in candidates)}

    def confirm(self, root: Path, owner: str, scan_id: str, *,
                sqlite_authority: bool,
                on_removed: Callable[[set[str]], None] | None = None) -> dict:
        plan = self._plans.get(scan_id)
        if not plan or plan[0] <= self._now() or plan[1:3] != (str(root), owner):
            raise MediaCleanupError("expired")
        try:
            eligible = {item.relative: item for item in self._candidates(
                root, sqlite_authority=sqlite_authority
            )}
        except (OSError, ValueError, sqlite3.Error) as exc:
            raise MediaCleanupError() from exc
        self._plans.pop(scan_id)
        removed = total = failed = skipped = 0
        removed_paths: set[str] = set()
        for item in plan[3]:
            if eligible.get(item.relative) != item:
                skipped += 1
                continue
            try:
                # Recheck physical identity immediately before deletion, and
                # never follow replaced parent directories out of Workspace.
                target = self._safe_unlink_target(root, item.relative)
                if target is None or self._fingerprint(target) != item.fingerprint:
                    skipped += 1
                    continue
                target.unlink()
                removed += 1
                total += item.size
                removed_paths.add(item.relative)
            except (OSError, MediaCleanupError):
                failed += 1
        if removed_paths and on_removed is not None:
            on_removed(removed_paths)
        return {"file_count": removed, "total_bytes": total,
                "skipped_count": skipped, "failed_count": failed}

    def collect_expired(
        self,
        root: Path,
        *,
        sqlite_authority: bool,
        tracked: dict[str, dict],
        retention_days: int,
        delete_expired: bool = True,
    ) -> dict:
        """Update unreferenced-since ledger and remove files past retention_days."""
        try:
            candidates = self._candidates(root, sqlite_authority=sqlite_authority)
        except (OSError, ValueError, sqlite3.Error) as exc:
            raise MediaCleanupError() from exc
        now = float(self._now())
        retention_seconds = max(MIN_AUTO_CLEANUP_DAYS, int(retention_days)) * 86400.0
        next_tracked: dict[str, dict] = {}
        expired: list[Candidate] = []
        for item in candidates:
            fp = list(item.fingerprint)
            previous = tracked.get(item.relative)
            if (
                isinstance(previous, dict)
                and previous.get("fingerprint") == fp
                and isinstance(previous.get("first_unreferenced_at"), (int, float))
                and not isinstance(previous.get("first_unreferenced_at"), bool)
            ):
                first_seen = float(previous["first_unreferenced_at"])
            else:
                first_seen = now
            next_tracked[item.relative] = {
                "first_unreferenced_at": first_seen,
                "fingerprint": fp,
            }
            if delete_expired and (now - first_seen) >= retention_seconds:
                expired.append(item)

        removed = total = failed = skipped = 0
        if expired:
            try:
                eligible = {
                    item.relative: item
                    for item in self._candidates(root, sqlite_authority=sqlite_authority)
                }
            except (OSError, ValueError, sqlite3.Error) as exc:
                raise MediaCleanupError() from exc
            for item in expired:
                current = eligible.get(item.relative)
                if current != item:
                    skipped += 1
                    if current is None:
                        next_tracked.pop(item.relative, None)
                    else:
                        next_tracked[item.relative] = {
                            "first_unreferenced_at": now,
                            "fingerprint": list(current.fingerprint),
                        }
                    continue
                try:
                    target = self._safe_unlink_target(root, item.relative)
                    if target is None or self._fingerprint(target) != item.fingerprint:
                        skipped += 1
                        continue
                    target.unlink()
                    removed += 1
                    total += item.size
                    next_tracked.pop(item.relative, None)
                except (OSError, MediaCleanupError):
                    failed += 1

        tracked_bytes = sum(int(entry["fingerprint"][2]) for entry in next_tracked.values())
        return {
            "checked_at": now,
            "tracked": next_tracked,
            "tracked_count": len(next_tracked),
            "tracked_bytes": tracked_bytes,
            "file_count": removed,
            "total_bytes": total,
            "skipped_count": skipped,
            "failed_count": failed,
        }


def _iso_utc(timestamp: float | int | None) -> str | None:
    if timestamp is None or isinstance(timestamp, bool):
        return None
    try:
        value = float(timestamp)
    except (TypeError, ValueError):
        return None
    if value <= 0:
        return None
    return datetime.datetime.fromtimestamp(value, tz=datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def normalize_auto_cleanup_days(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError("retention_days must be an integer")
    if value < MIN_AUTO_CLEANUP_DAYS or value > MAX_AUTO_CLEANUP_DAYS:
        raise ValueError(
            f"retention_days must be between {MIN_AUTO_CLEANUP_DAYS} and {MAX_AUTO_CLEANUP_DAYS}"
        )
    return value


class AutomaticMediaCleanupStore:
    """Persist per-workspace automatic media cleanup policy and unreferenced ledger."""

    def __init__(
        self,
        path: Path,
        *,
        now: Callable[[], float] = time.time,
        check_interval_seconds: float = AUTO_CLEANUP_CHECK_INTERVAL_SECONDS,
    ) -> None:
        self._path = Path(path)
        self._now = now
        self._check_interval_seconds = float(check_interval_seconds)
        self._lock = threading.Lock()

    @staticmethod
    def _default_entry() -> dict:
        return {
            "enabled": True,
            "retention_days": DEFAULT_AUTO_CLEANUP_DAYS,
            "last_checked_at": None,
            "last_cleaned_at": None,
            "last_cleanup": None,
            "last_error": "",
            "tracked": {},
        }

    @classmethod
    def _sanitize_entry(cls, raw: object) -> dict:
        entry = cls._default_entry()
        if not isinstance(raw, dict):
            return entry
        if isinstance(raw.get("enabled"), bool):
            entry["enabled"] = raw["enabled"]
        try:
            entry["retention_days"] = normalize_auto_cleanup_days(raw.get("retention_days"))
        except ValueError:
            pass
        for key in ("last_checked_at", "last_cleaned_at"):
            val = raw.get(key)
            if isinstance(val, (int, float)) and not isinstance(val, bool) and val > 0:
                entry[key] = float(val)
        last_cleanup = raw.get("last_cleanup")
        if isinstance(last_cleanup, dict):
            cleaned: dict[str, int] = {}
            valid = True
            for field in ("file_count", "total_bytes", "skipped_count", "failed_count"):
                val = last_cleanup.get(field, 0)
                if isinstance(val, bool) or not isinstance(val, int) or val < 0:
                    valid = False
                    break
                cleaned[field] = val
            if valid:
                entry["last_cleanup"] = cleaned
        if isinstance(raw.get("last_error"), str):
            entry["last_error"] = raw["last_error"]
        tracked_raw = raw.get("tracked")
        if isinstance(tracked_raw, dict):
            tracked: dict[str, dict] = {}
            for rel, item in tracked_raw.items():
                if not isinstance(rel, str) or not isinstance(item, dict):
                    continue
                first_seen = item.get("first_unreferenced_at")
                fp = item.get("fingerprint")
                if (
                    isinstance(first_seen, (int, float))
                    and not isinstance(first_seen, bool)
                    and isinstance(fp, list)
                    and len(fp) == 5
                    and all(isinstance(part, int) and not isinstance(part, bool) for part in fp)
                ):
                    tracked[rel] = {
                        "first_unreferenced_at": float(first_seen),
                        "fingerprint": fp,
                    }
            entry["tracked"] = tracked
        return entry

    def _read_locked(self) -> dict[str, dict]:
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8-sig"))
        except (OSError, ValueError, TypeError):
            return {}
        workspaces = raw.get("workspaces") if isinstance(raw, dict) else None
        if not isinstance(workspaces, dict):
            return {}
        return {
            str(wid): self._sanitize_entry(value)
            for wid, value in workspaces.items()
            if isinstance(wid, str) and wid
        }

    def _write_locked(self, workspaces: dict[str, dict]) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        try:
            self._path.parent.chmod(0o700)
        except OSError:
            pass
        temporary = self._path.with_name(f".{self._path.name}.{uuid.uuid4().hex}.tmp")
        try:
            temporary.write_text(
                json.dumps(
                    {"version": _AUTO_CLEANUP_STATE_VERSION, "workspaces": workspaces},
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            try:
                temporary.chmod(0o600)
            except OSError:
                pass
            os.replace(temporary, self._path)
        finally:
            try:
                temporary.unlink()
            except FileNotFoundError:
                pass

    def _entry_locked(self, workspace_id: str) -> tuple[dict[str, dict], dict]:
        workspaces = self._read_locked()
        entry = workspaces.get(workspace_id) or self._default_entry()
        return workspaces, entry

    def _public_from_entry(self, entry: dict) -> dict:
        tracked = entry.get("tracked") or {}
        tracked_bytes = sum(int(item["fingerprint"][2]) for item in tracked.values())
        return {
            "enabled": bool(entry["enabled"]),
            "retention_days": int(entry["retention_days"]),
            "min_retention_days": MIN_AUTO_CLEANUP_DAYS,
            "max_retention_days": MAX_AUTO_CLEANUP_DAYS,
            "check_interval_hours": max(1, int(round(self._check_interval_seconds / 3600.0))),
            "tracked_count": len(tracked),
            "tracked_bytes": tracked_bytes,
            "last_checked_at": _iso_utc(entry.get("last_checked_at")),
            "last_cleaned_at": _iso_utc(entry.get("last_cleaned_at")),
            "last_cleanup": dict(entry["last_cleanup"]) if entry.get("last_cleanup") else None,
            "last_error": str(entry.get("last_error") or ""),
        }

    def get_entry(self, workspace_id: str) -> dict:
        with self._lock:
            _, entry = self._entry_locked(workspace_id)
            return json.loads(json.dumps(entry))

    def public_status(self, workspace_id: str) -> dict:
        with self._lock:
            _, entry = self._entry_locked(workspace_id)
            return self._public_from_entry(entry)

    def update_settings(self, workspace_id: str, *, enabled: bool, retention_days: int) -> dict:
        normalized_days = normalize_auto_cleanup_days(retention_days)
        normalized_enabled = bool(enabled)
        with self._lock:
            workspaces, entry = self._entry_locked(workspace_id)
            previously_enabled = bool(entry["enabled"])
            entry["enabled"] = normalized_enabled
            entry["retention_days"] = normalized_days
            if not normalized_enabled:
                entry["tracked"] = {}
                entry["last_error"] = ""
            elif not previously_enabled:
                entry["tracked"] = {}
                entry["last_checked_at"] = None
                entry["last_error"] = ""
            workspaces[workspace_id] = entry
            self._write_locked(workspaces)
            return self._public_from_entry(entry)

    def seconds_until_due(self, workspace_id: str, *, now: float | None = None) -> float | None:
        current = float(self._now() if now is None else now)
        with self._lock:
            _, entry = self._entry_locked(workspace_id)
            if not entry["enabled"]:
                return None
            last_checked = entry.get("last_checked_at")
            if last_checked is None:
                return 0.0
            return max(0.0, (float(last_checked) + self._check_interval_seconds) - current)

    def record_check_result(self, workspace_id: str, result: dict) -> dict:
        with self._lock:
            workspaces, entry = self._entry_locked(workspace_id)
            if not entry["enabled"]:
                return self._public_from_entry(entry)
            checked_at = float(result["checked_at"])
            entry["tracked"] = dict(result.get("tracked") or {})
            entry["last_checked_at"] = checked_at
            entry["last_error"] = ""
            removed = int(result.get("file_count") or 0)
            if removed > 0:
                entry["last_cleaned_at"] = checked_at
                entry["last_cleanup"] = {
                    "file_count": removed,
                    "total_bytes": int(result.get("total_bytes") or 0),
                    "skipped_count": int(result.get("skipped_count") or 0),
                    "failed_count": int(result.get("failed_count") or 0),
                }
            workspaces[workspace_id] = entry
            self._write_locked(workspaces)
            return self._public_from_entry(entry)

    def record_check_error(self, workspace_id: str, error_code: str, *, checked_at: float | None = None) -> dict:
        when = float(self._now() if checked_at is None else checked_at)
        with self._lock:
            workspaces, entry = self._entry_locked(workspace_id)
            if not entry["enabled"]:
                return self._public_from_entry(entry)
            entry["last_checked_at"] = when
            entry["last_error"] = str(error_code or "unreadable")
            workspaces[workspace_id] = entry
            self._write_locked(workspaces)
            return self._public_from_entry(entry)

    def prune_paths(self, workspace_id: str, removed_paths: set[str]) -> None:
        if not removed_paths or not workspace_id:
            return
        with self._lock:
            workspaces = self._read_locked()
            entry = workspaces.get(workspace_id)
            if not entry or not entry.get("tracked"):
                return
            tracked = entry["tracked"]
            changed = False
            for path in removed_paths:
                if path in tracked:
                    tracked.pop(path, None)
                    changed = True
            if changed:
                workspaces[workspace_id] = entry
                self._write_locked(workspaces)


class AutomaticMediaCleanupScheduler:
    """Daily background scheduler for automatic workspace media cleanup."""

    def __init__(
        self,
        *,
        store: AutomaticMediaCleanupStore,
        workspace_id: Callable[[], str],
        run_once: Callable[[], Awaitable[str]],
        initial_delay_seconds: float = 60.0,
        retry_delay_seconds: float = 900.0,
        max_sleep_seconds: float = 3600.0,
    ) -> None:
        self._store = store
        self._workspace_id = workspace_id
        self._run_once = run_once
        self._initial_delay_seconds = max(0.0, float(initial_delay_seconds))
        self._retry_delay_seconds = max(0.01, float(retry_delay_seconds))
        self._max_sleep_seconds = max(0.01, float(max_sleep_seconds))
        self._task: asyncio.Task | None = None
        self._stop_event: asyncio.Event | None = None
        self._wake_event: asyncio.Event | None = None

    def start(self) -> None:
        if self._task is not None and not self._task.done():
            return
        self._stop_event = asyncio.Event()
        self._wake_event = asyncio.Event()
        self._task = asyncio.create_task(self._loop(), name="infinite-canvas-auto-media-cleanup")

    def notify(self) -> None:
        if self._wake_event is not None:
            self._wake_event.set()

    async def stop(self) -> None:
        task = self._task
        self._task = None
        if self._stop_event is not None:
            self._stop_event.set()
        if self._wake_event is not None:
            self._wake_event.set()
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def _sleep_until(self, seconds: float, *, wake_on_notify: bool) -> bool:
        stop_event = self._stop_event
        wake_event = self._wake_event
        if stop_event is None or stop_event.is_set():
            return False
        waiters = [asyncio.create_task(stop_event.wait())]
        if wake_on_notify and wake_event is not None:
            waiters.append(asyncio.create_task(wake_event.wait()))
        try:
            done, pending = await asyncio.wait(
                waiters, timeout=max(0.0, seconds), return_when=asyncio.FIRST_COMPLETED
            )
            for item in pending:
                item.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            for item in done:
                item.result()
        except asyncio.CancelledError:
            for item in waiters:
                item.cancel()
            await asyncio.gather(*waiters, return_exceptions=True)
            raise
        return not stop_event.is_set()

    async def _loop(self) -> None:
        if self._initial_delay_seconds > 0:
            if not await self._sleep_until(self._initial_delay_seconds, wake_on_notify=False):
                return
        while self._stop_event is not None and not self._stop_event.is_set():
            if self._wake_event is not None:
                self._wake_event.clear()
            wid = self._workspace_id()
            wait = self._store.seconds_until_due(wid) if wid else None
            if wait is None:
                if not await self._sleep_until(self._max_sleep_seconds, wake_on_notify=True):
                    return
                continue
            if wait > 0:
                if not await self._sleep_until(min(wait, self._max_sleep_seconds), wake_on_notify=True):
                    return
                continue
            try:
                outcome = await self._run_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.exception("Automatic workspace media cleanup check failed")
                outcome = "error"
            if outcome == "busy":
                if not await self._sleep_until(self._retry_delay_seconds, wake_on_notify=True):
                    return
            elif outcome in {"skipped", "error"}:
                if not await self._sleep_until(self._max_sleep_seconds, wake_on_notify=True):
                    return

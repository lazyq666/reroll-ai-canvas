"""Read an older installation's account store without opening SQLite there."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import stat
import sys
import tempfile
import time
import uuid
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path

from .device_state import DeviceState
from .installation import INSTALLATIONS_DIRECTORY
from .instance_state import InstanceState, _auth_database_snapshot
from .workspace import WorkspaceService, _WORKSPACE_IDENTITY_FILE
from .workspace_storage import SETTINGS_VERSION, WorkspaceStorageError, default_application_state_root


INVALID_ACCOUNTS_MESSAGE = "旧账号数据无法验证；源数据保持不变，请先从备份恢复"
SOURCE_CONFLICT_CODE = "setup_workspace_account_source_conflict"
INVALID_ACCOUNTS_CODE = "setup_workspace_invalid_accounts"
_ROOT_OVERRIDE = "INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT"
_IMPORT_DIRECTORY = ".legacy-account-import"
_UNDO_PLAN = "undo.json"
_INSTALLATION_METADATA = ("workspace-identity.json", "workspace-storage.json")
_NON_INSTALLATION_DIRECTORIES = {
    INSTALLATIONS_DIRECTORY, "instance-state", "cache", "runtime", "data", "assets", "logs", _IMPORT_DIRECTORY,
}


class _UnsafePath(OSError):
    pass


class _ChangedFile(OSError):
    pass


@dataclass(frozen=True)
class LegacyInstallationAccounts:
    database: Path
    snapshot: dict[str, int]
    model_files: tuple[Path, ...]
    workspace_id: str
    restore_workspace_id: str = ""

    def public(self) -> dict[str, object]:
        return {
            "account_source": "existing_installation",
            "account_count": self.snapshot["users"],
            "has_model_config": bool(self.model_files),
        }


@dataclass(frozen=True)
class _WorkspaceMatch:
    kind: str
    workspace_id: str
    source_id: str
    source_path: Path | None
    directory_id: tuple[int, int]


def _is_reparse_point(info: os.stat_result) -> bool:
    return bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _plain_directory(path: Path) -> bool:
    try:
        info = path.lstat()
        return (
            stat.S_ISDIR(info.st_mode)
            and not _is_reparse_point(info)
            and path.resolve(strict=True) == path
        )
    except (OSError, RuntimeError):
        return False


def _regular_file(path: Path) -> os.stat_result | None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_nlink != 1
        or _is_reparse_point(info)
        or path.resolve(strict=True) != path
    ):
        raise _UnsafePath
    return info


def _file_stamp(info: os.stat_result | None) -> tuple[int, ...] | None:
    if info is None:
        return None
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


@contextmanager
def _read_unchanged(path: Path, expected: os.stat_result):
    # O_NOFOLLOW protects the final path component when available. On all
    # platforms verify the opened file and recheck the path before accepting it.
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    flags |= getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags), "rb") as source:
        stamp = _file_stamp(expected)
        opened = os.fstat(source.fileno())
        if _file_stamp(opened) != stamp or opened.st_nlink != 1:
            raise _ChangedFile
        yield source
        if (
            _file_stamp(os.fstat(source.fileno())) != stamp
            or _file_stamp(_regular_file(path)) != stamp
        ):
            raise _ChangedFile


def _copy_unchanged(path: Path, info: os.stat_result, target: Path) -> None:
    with _read_unchanged(path, info) as source, target.open("wb") as output:
        shutil.copyfileobj(source, output)
        output.flush()
        os.fsync(output.fileno())


def _metadata_field(path: Path, name: str) -> tuple[str, bool]:
    """Return text and whether the metadata was unreadable or unsafe."""
    try:
        info = _regular_file(path)
        if info is None:
            return "", False
        with _read_unchanged(path, info) as source:
            record = json.loads(source.read(65537).decode("utf-8-sig"))
        value = record.get(name, "") if isinstance(record, dict) else None
        return (value.strip(), False) if isinstance(value, str) else ("", True)
    except (OSError, RuntimeError, ValueError):
        return "", True


def _plain_scan_root(path: Path) -> Path | None:
    root = Path(os.path.abspath(path))
    # macOS uses these aliases for its own directories, including temporary homes.
    if sys.platform == "darwin" and len(root.parts) > 1 and root.parts[1] in {"tmp", "var"}:
        root = Path("/private", *root.parts[1:])
    for component in (*reversed(root.parents), root):
        try:
            info = component.lstat()
        except FileNotFoundError:
            return None
        if not stat.S_ISDIR(info.st_mode) or _is_reparse_point(info):
            return None
    return root


def _installation_directories(protected: tuple[Path, ...]) -> Iterator[Path]:
    override = os.environ.get(_ROOT_OVERRIDE)
    if override is not None and not override.strip():
        return
    requested = (Path(os.path.expandvars(override.strip())).expanduser()
                 if override is not None else default_application_state_root())
    base = _plain_scan_root(requested)
    if base is None or any(base.is_relative_to(path) for path in protected):
        return

    name = base.name.casefold()
    if name in _NON_INSTALLATION_DIRECTORIES and name != INSTALLATIONS_DIRECTORY:
        return
    nested = base / INSTALLATIONS_DIRECTORY
    state_root = name != INSTALLATIONS_DIRECTORY and (
        override is None or os.path.lexists(nested)
        or any(os.path.lexists(base / marker) for marker in _INSTALLATION_METADATA)
    )
    container = nested if state_root else base
    directories = [base] if state_root else []
    if (not any(container.is_relative_to(path) for path in protected)
            and _plain_directory(container)):
        directories.extend(container.iterdir())

    seen = set()
    for directory in directories:
        if (directory.name.casefold() in _NON_INSTALLATION_DIRECTORIES
                or any(_overlaps(directory, path) for path in protected)
                or not _plain_directory(directory)):
            continue
        try:
            info = directory.lstat()
        except FileNotFoundError:
            continue
        identity = (info.st_dev, info.st_ino)
        if identity not in seen:
            seen.add(identity)
            yield directory


def _installation_match(directory: Path, workspace: Path) -> _WorkspaceMatch | None:
    if not _plain_directory(directory):
        return None
    workspace_id, unsafe_workspace_id = _metadata_field(workspace / _WORKSPACE_IDENTITY_FILE, "workspace_id")
    identity_file, selection_file = _INSTALLATION_METADATA
    source_id, unsafe_source_id = _metadata_field(directory / identity_file, "workspace_id")
    parent, unsafe_parent = _metadata_field(directory / selection_file, "parent_dir")
    exact_id = bool(workspace_id and workspace_id == source_id)
    configured = None
    if parent:
        try:
            path = Path(os.path.expandvars(parent)).expanduser()
            if path.is_absolute():
                configured = path.resolve()
            else:
                unsafe_parent = True
        except (OSError, RuntimeError, ValueError):
            unsafe_parent = True
    same_path = configured == workspace
    if not exact_id and not same_path:
        return None
    conflicting_id = bool(source_id and workspace_id and not exact_id)
    # A stale, now-missing path is usual after moving a Workspace. A recorded
    # location that still exists is competing evidence even with an exact ID.
    competing_path = False
    if exact_id and configured is not None and not same_path:
        try:
            configured.stat()
            competing_path = True
        except FileNotFoundError:
            pass
        except OSError:
            competing_path = True
    kind = "identity" if exact_id else "path"
    if conflicting_id or competing_path or unsafe_workspace_id or unsafe_source_id or unsafe_parent:
        kind = "conflict"
    info = directory.lstat()
    return _WorkspaceMatch(kind, workspace_id, source_id, configured, (info.st_dev, info.st_ino))


def _overlaps(path: Path, other: Path) -> bool:
    return path.is_relative_to(other) or other.is_relative_to(path)


def _database_sidecars(path: Path) -> tuple[Path, Path, Path]:
    return tuple(path.with_name(path.name + suffix) for suffix in ("-wal", "-shm", "-journal"))


def _stage_database(source: Path, staged: Path) -> None:
    wal, shm, journal = _database_sidecars(source)
    staged_wal = _database_sidecars(staged)[0]
    # Compare the entire DB/WAL pair before and after copying. A checkpoint,
    # commit, unlink or rotation can invalidate a pair read without SQLite's
    # source locks. SHM is transient and rebuilt only inside the private copy.
    for attempt in range(3):
        try:
            database_info = _regular_file(source)
            wal_info = _regular_file(wal)
            _regular_file(shm)
            if database_info is None or _regular_file(journal) is not None:
                raise _ChangedFile
            _copy_unchanged(source, database_info, staged)
            if wal_info is not None:
                _copy_unchanged(wal, wal_info, staged_wal)
            else:
                staged_wal.unlink(missing_ok=True)
            if (
                _file_stamp(_regular_file(source)) == _file_stamp(database_info)
                and _file_stamp(_regular_file(wal)) == _file_stamp(wal_info)
                and _regular_file(journal) is None
            ):
                return
        except (FileNotFoundError, _ChangedFile):
            pass
        if attempt < 2:
            time.sleep(0.02)
    raise _ChangedFile


def _verified_snapshot(path: Path) -> dict[str, int] | None:
    snapshot = _auth_database_snapshot(path)
    if snapshot is None:
        return None
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
        db.execute("PRAGMA query_only = ON")
        if db.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            return None
        if snapshot["users"] and not db.execute(
            """SELECT 1 FROM users WHERE role = 'admin' AND status = 'active'
               AND length(trim(username)) > 0 AND instr(password_hash, 'pbkdf2_sha256$') = 1
               LIMIT 1"""
        ).fetchone():
            return None
    return snapshot


def _workspace_id_to_restore(match: _WorkspaceMatch, workspace: Path, staged: Path) -> str:
    marker = workspace / _WORKSPACE_IDENTITY_FILE
    if match.workspace_id:
        try:
            uuid.UUID(match.workspace_id)
            return ""
        except ValueError:
            pass
    if match.source_id and not os.path.lexists(marker):
        try:
            return str(uuid.UUID(match.source_id))
        except ValueError:
            pass
    # A new ID would drop the explicit Project allow-lists of old members.
    with closing(sqlite3.connect(f"{staged.as_uri()}?mode=ro", uri=True)) as db:
        scopes = db.execute(
            "SELECT 1 FROM sqlite_master WHERE name='user_project_access_scopes' AND type='table'"
        ).fetchone()
        if scopes and db.execute("SELECT 1 FROM user_project_access_scopes LIMIT 1").fetchone():
            raise _UnsafePath
    return ""


def _stage_model_files(source: Path, names: tuple[str, ...], staging: Path) -> tuple[Path, ...]:
    models = []
    for name in names:
        file = source / name
        try:
            info = _regular_file(file)
        except _UnsafePath:
            continue
        if info is not None and info.st_size:
            target = staging / name
            _copy_unchanged(file, info, target)
            models.append(target)
    return tuple(models)


@contextmanager
def legacy_installation_accounts(workspace: Path, device: DeviceState, instance: InstanceState):
    """Yield a verified, private local copy of the best matching account store."""
    protected = (
        device.directory, instance.directory.resolve(), workspace,
        *((workspace / name).resolve() for name in ("data", "assets", ".infinite-canvas-service")),
    )
    try:
        installations = list(_installation_directories(protected))
    except (OSError, RuntimeError, ValueError):
        raise WorkspaceStorageError(INVALID_ACCOUNTS_MESSAGE, code=INVALID_ACCOUNTS_CODE) from None
    candidates = []
    conflict = unavailable = False
    for directory in installations:
        try:
            match = _installation_match(directory, workspace)
        except (OSError, RuntimeError, ValueError):
            continue
        if match is None:
            continue
        if match.kind == "conflict":
            conflict = True
            continue
        databases = []
        for folder in (directory / "instance-state", directory):
            if not _plain_directory(folder):
                continue
            source = folder / "auth.db"
            try:
                info = _regular_file(source)
                if info is not None:
                    wal = _regular_file(_database_sidecars(source)[0])
                    databases.append((source, max(info.st_mtime_ns, wal.st_mtime_ns if wal else 0)))
            except (OSError, RuntimeError):
                unavailable = True
        if databases:
            candidates.append((directory, match, databases))

    model_names = (device.provider_credentials.name, device.provider_connections.name)
    if candidates:
        with tempfile.TemporaryDirectory(prefix=".legacy-source-", dir=instance.directory) as temporary:
            staging = Path(temporary).resolve()
            verified = []
            for index, (directory, match, databases) in enumerate(candidates):
                path_only = match.kind != "identity"
                if conflict and path_only:
                    continue
                # Within one installation the active instance wins over a flat copy.
                for layout, (source, modified) in enumerate(databases):
                    private = staging / f"{index}-{layout}"
                    private.mkdir(mode=0o700)
                    staged = private / "auth.db"
                    try:
                        _stage_database(source, staged)
                        snapshot = _verified_snapshot(staged)
                        if snapshot is None:
                            unavailable = True
                            continue
                        if not snapshot["users"]:
                            continue
                        models = _stage_model_files(directory, model_names, private)
                        if _installation_match(directory, workspace) != match:
                            raise _ChangedFile
                        restore_id = _workspace_id_to_restore(match, workspace, staged)
                    except (OSError, RuntimeError, sqlite3.Error, ValueError):
                        unavailable = True
                        continue
                    rank = (path_only, -modified, directory.name, directory)
                    accounts = LegacyInstallationAccounts(staged, snapshot, models, match.workspace_id, restore_id)
                    verified.append((rank, directory, match, accounts))
                    break

            for _, directory, match, accounts in sorted(verified, key=lambda candidate: candidate[0]):
                try:
                    unchanged = _installation_match(directory, workspace) == match
                except (OSError, RuntimeError, ValueError):
                    unchanged = False
                if not unchanged:
                    unavailable = True
                    continue
                yield accounts
                return
    if conflict:
        raise WorkspaceStorageError(
            "旧安装记录的工作区身份和保存位置出现冲突，请核对原工作区",
            code=SOURCE_CONFLICT_CODE,
        )
    if unavailable:
        raise WorkspaceStorageError(INVALID_ACCOUNTS_MESSAGE, code=INVALID_ACCOUNTS_CODE)
    yield None


@contextmanager
def _private_file_next_to(path: Path, *, database: bool = False):
    prefix, suffix = (".auth.legacy-", ".db") if database else (".legacy-", ".tmp")
    fd, name = tempfile.mkstemp(prefix=prefix, suffix=suffix, dir=path.parent)
    temporary = Path(name)
    try:
        os.close(fd)
        yield temporary
    finally:
        temporary.unlink(missing_ok=True)


@contextmanager
def preserve_workspace_selection(path: Path):
    """Restore the previous selection if opening or requesting restart fails."""
    info = _regular_file(path)
    with _private_file_next_to(path) as prior:
        if info is not None:
            _copy_unchanged(path, info, prior)
        try:
            yield
        except Exception:
            if _file_stamp(_regular_file(path)) != _file_stamp(info):
                if info is None:
                    path.unlink(missing_ok=True)
                else:
                    os.utime(prior, ns=(info.st_atime_ns, info.st_mtime_ns))
                    os.chmod(prior, stat.S_IMODE(info.st_mode))
                    os.replace(prior, path)
            raise


def _check_target_sidecars(target: Path) -> None:
    if any(os.path.lexists(path) for path in _database_sidecars(target)):
        raise WorkspaceStorageError("当前安装的账号库仍在使用中，请稍后重试")


def _digest(path: Path, info: os.stat_result | None) -> str | None:
    if info is None:
        return None
    with _read_unchanged(path, info) as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _path_digest(path: Path) -> str:
    return hashlib.sha256(os.fsencode(path)).hexdigest()


def _targets(instance: InstanceState, device: DeviceState) -> dict[str, Path]:
    return {path.name: path for path in (
        device.workspace_selection, device.provider_credentials, device.provider_connections,
        instance.auth_database,
    )}


def _write_undo_plan(directory: Path, manifest: dict) -> None:
    temporary = directory / "undo.tmp"
    with temporary.open("x", encoding="utf-8") as file:
        json.dump(manifest, file)
        file.flush()
        os.fsync(file.fileno())
    os.replace(temporary, directory / _UNDO_PLAN)


def _restore_interrupted_import(
    directory: Path, instance: InstanceState, device: DeviceState, *, touched: set[str] | None = None,
) -> None:
    if not _plain_directory(directory):
        raise _UnsafePath
    plan = directory / _UNDO_PLAN
    info = _regular_file(plan)
    if info is not None:
        with _read_unchanged(plan, info) as source:
            manifest = json.load(source)
        if manifest["instance"] != _path_digest(instance.directory):
            raise ValueError("account import target changed")
        targets = _targets(instance, device)
        workspace = Path(manifest["workspace"])
        if _WORKSPACE_IDENTITY_FILE in manifest["files"] and _plain_directory(workspace):
            targets[_WORKSPACE_IDENTITY_FILE] = workspace / _WORKSPACE_IDENTITY_FILE
        # A newly installed model file can still share the private staging
        # inode if the process stopped just after publishing the hard link.
        for name in (device.provider_credentials.name, device.provider_connections.name):
            (directory / f"after-{name}").unlink(missing_ok=True)
        failed = False
        for name, record in reversed(tuple(manifest["files"].items())):
            if touched is not None and name not in touched:
                continue
            # An unavailable workspace can prevent restoring its marker.
            # Continue restoring the account and configuration files on this device.
            try:
                _restore_import_file(directory, targets[name], record, device, instance, workspace)
            except (OSError, RuntimeError, TypeError, ValueError, KeyError):
                failed = True
        if failed:
            raise WorkspaceStorageError("上次账号导入未完成，无法安全恢复当前安装的文件") from None
        plan.unlink()
    shutil.rmtree(directory)


def _restore_import_file(directory, target, record, device, instance, workspace):
    current = _regular_file(target)
    digest = _digest(target, current)
    if digest == record["before"]:
        return
    expected_metadata = None
    if target == device.workspace_selection:
        if _path_digest(workspace) != record["after"]:
            raise ValueError("workspace selection changed")
        expected_metadata = {"version": SETTINGS_VERSION, "parent_dir": str(workspace)}
    elif target.name == _WORKSPACE_IDENTITY_FILE:
        expected_metadata = {"version": 1, "workspace_id": record["after"]}
    elif digest != record["after"]:
        raise ValueError("account import target changed")
    if expected_metadata is not None:
        if current is None:
            raise _ChangedFile
        with _read_unchanged(target, current) as source:
            if json.load(source) != expected_metadata:
                raise _ChangedFile

    def check_before_restoring():
        if target == instance.auth_database:
            _check_target_sidecars(target)
        if _file_stamp(_regular_file(target)) != _file_stamp(current):
            raise _ChangedFile

    if record["before"] is None:
        check_before_restoring()
        target.unlink()
        return
    previous = directory / f"before-{target.name}"
    previous_info = _regular_file(previous)
    if _digest(previous, previous_info) != record["before"]:
        raise ValueError("account import backup changed")
    with _private_file_next_to(target) as copy:
        _copy_unchanged(previous, previous_info, copy)
        os.utime(copy, ns=(record["atime"], record["mtime"]))
        os.chmod(copy, record["mode"])
        check_before_restoring()
        os.replace(copy, target)


def recover_interrupted_installation_import(instance: InstanceState, device: DeviceState) -> None:
    """Resolve a partial publication before startup reads the selection or credentials."""
    directory = device.directory / _IMPORT_DIRECTORY
    if not os.path.lexists(directory):
        return
    try:
        with instance.initial_setup_guard():
            if os.path.lexists(directory):
                _restore_interrupted_import(directory, instance, device)
    except (OSError, RuntimeError, TypeError, ValueError, KeyError):
        raise WorkspaceStorageError("上次账号导入未完成，无法安全恢复当前安装的文件") from None


def _prepare_import_backup(accounts: LegacyInstallationAccounts, backup: Path) -> None:
    with (
        closing(sqlite3.connect(f"{accounts.database.as_uri()}?mode=ro", uri=True)) as source,
        closing(sqlite3.connect(backup)) as destination,
    ):
        source.backup(destination)
        destination.execute("PRAGMA journal_mode = DELETE")
    if _verified_snapshot(backup) != accounts.snapshot:
        raise WorkspaceStorageError("导入的账号库无法验证")


def _require_empty_target(prior: Path) -> None:
    snapshot = _auth_database_snapshot(prior, immutable=True)
    if snapshot is None:
        raise WorkspaceStorageError("当前安装的账号库无法验证")
    if snapshot["users"]:
        raise WorkspaceStorageError("当前安装已有账号，无法再次导入")
    with closing(sqlite3.connect(f"{prior.as_uri()}?immutable=1", uri=True)) as db:
        if db.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            raise WorkspaceStorageError("当前安装的账号库无法验证")


@contextmanager
def publish_installation_accounts(
    accounts: LegacyInstallationAccounts, instance: InstanceState,
    device: DeviceState, workspace: Path, service: WorkspaceService,
):
    """Publish accounts and model settings before opening, with undo through restart."""
    target = instance.auth_database
    directory = device.directory / _IMPORT_DIRECTORY
    plan = directory / _UNDO_PLAN
    touched = set()
    with _private_file_next_to(target, database=True) as backup:
        directory.mkdir(mode=0o700)
        try:
            _prepare_import_backup(accounts, backup)
            marker = workspace / _WORKSPACE_IDENTITY_FILE
            workspace_id, unsafe = _metadata_field(marker, "workspace_id")
            if unsafe or workspace_id != accounts.workspace_id:
                raise WorkspaceStorageError("工作区身份已变化，请重新检查")
            _check_target_sidecars(target)
            changes = {target: backup}
            before = {target: _regular_file(target)}
            for source_file in accounts.model_files:
                config = device.directory / source_file.name
                try:
                    existing = _regular_file(config)
                except _UnsafePath:
                    continue
                # First launch creates a zero-byte api.env before setup.
                if existing is not None and (config != device.provider_credentials or existing.st_size):
                    continue
                copied = directory / f"after-{config.name}"
                copied.touch(mode=0o600, exist_ok=False)
                _copy_unchanged(source_file, source_file.stat(), copied)
                changes[config] = copied
                before[config] = existing
            changes[device.workspace_selection] = None
            before[device.workspace_selection] = _regular_file(device.workspace_selection)
            if accounts.restore_workspace_id:
                if os.path.lexists(marker):
                    raise WorkspaceStorageError("工作区身份已变化，请重新检查")
                changes[marker] = None
                before[marker] = None
            files = {}
            for path, replacement in changes.items():
                info = before[path]
                if path == marker:
                    after = accounts.restore_workspace_id
                elif replacement is None:
                    after = _path_digest(workspace)
                else:
                    after = _digest(replacement, replacement.stat())
                record = {"after": after, "before": None}
                if info is not None:
                    prior = directory / f"before-{path.name}"
                    prior.touch(mode=0o600, exist_ok=False)
                    _copy_unchanged(path, info, prior)
                    record.update(before=_digest(prior, prior.stat()), atime=info.st_atime_ns,
                                  mtime=info.st_mtime_ns, mode=stat.S_IMODE(info.st_mode))
                    if path == target:
                        _require_empty_target(prior)
                files[path.name] = record
            _write_undo_plan(directory, {
                "instance": _path_digest(instance.directory), "files": files,
                "workspace": str(workspace),
            })
            for path, replacement in changes.items():
                if replacement is None:
                    continue
                if path == target:
                    _check_target_sidecars(target)
                if _file_stamp(_regular_file(path)) != _file_stamp(before[path]):
                    raise WorkspaceStorageError("当前安装的数据已变化，请重新打开工作区")
                if path != target and before[path] is None:
                    os.link(replacement, path)
                    touched.add(path.name)
                    replacement.unlink()
                else:
                    os.replace(replacement, path)
                    touched.add(path.name)
            if _file_stamp(_regular_file(device.workspace_selection)) != _file_stamp(before[device.workspace_selection]):
                raise WorkspaceStorageError("工作区选择已变化，请重新检查")
            workspace_id, unsafe = _metadata_field(marker, "workspace_id")
            if unsafe or workspace_id != accounts.workspace_id:
                raise WorkspaceStorageError("工作区身份已变化，请重新检查")
            touched.add(device.workspace_selection.name)
            selected = service.open_existing(str(workspace))
            if accounts.restore_workspace_id:
                if os.path.lexists(marker):
                    raise WorkspaceStorageError("工作区身份已变化，请重新检查")
                touched.add(marker.name)
                service.ensure_identity(workspace, expected_identity=accounts.restore_workspace_id)
            yield selected
        except Exception:
            if plan.is_file():
                _restore_interrupted_import(directory, instance, device, touched=touched)
            raise
        else:
            plan.unlink()
        finally:
            for sidecar in _database_sidecars(backup):
                sidecar.unlink(missing_ok=True)
            if directory.exists() and not plan.exists():
                shutil.rmtree(directory)

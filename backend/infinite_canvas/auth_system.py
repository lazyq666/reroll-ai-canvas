"""Instance-owned account authentication for Reroll.

The module intentionally exposes a small surface:

- :class:`AuthSystem` owns one installation's SQLite account/session store.
- :func:`install_auth_routes` adds registration/login/logout/current-user HTTP contracts.

Self-registration creates a pending designer application and is capped for a
small team. An administrator must approve the application before login.
"""

from __future__ import annotations

import base64
import contextvars
import hashlib
import hmac
import inspect
import ipaddress
import json
import math
import os
import re
import secrets
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager, nullcontext
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, Optional

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel
from starlette.concurrency import run_in_threadpool

from .avatar_assets import AVATAR_ASSET_SET, random_avatar_asset
from .instance_state import InstanceState
from .workspace_storage import WorkspaceStorageError


SESSION_COOKIE = "ic_session"
SESSION_LAST_SEEN_UPDATE_INTERVAL_SECONDS = 60
_AUTH_CACHE_MAX_ENTRIES = 512
_AUTH_CACHE_TTL_SECONDS = 5.0


def _path_stat_token(path: Path) -> Optional[tuple[int, int, int, int]]:
    try:
        st = os.stat(path)
        return (st.st_dev, st.st_ino, st.st_mtime_ns, st.st_size)
    except OSError:
        return None
VALID_ROLES = {"admin", "designer", "guest"}
VALID_STATUSES = {"active", "disabled"}
_CURRENT_USER: contextvars.ContextVar[Optional[Dict[str, Any]]] = contextvars.ContextVar(
    "infinite_canvas_current_user", default=None
)

PUBLIC_EXACT_PATHS = {
    "/setup",
    "/api/setup",
    "/api/setup/status",
    "/api/setup/select-directory",
    "/api/setup/prepare-directory",
    "/api/setup/inspect-workspace",
    "/api/setup/open-workspace",
    "/login",
    "/api/auth/login",
    "/api/auth/register",
    "/api/auth/registration",
    "/api/auth/password-reset-requests",
    "/api/auth/logout",
    "/api/auth/me",
}
PUBLIC_PREFIXES = (
    "/share/",
    "/api/shares/",
    "/static/css/",
    "/static/js/",
    "/static/images/",
    "/static/vendor/",
)
ADMIN_ONLY_PREFIXES = (
    "/api/admin/",
    "/api/providers",
    "/api/workspace-storage-settings",
    "/api/jimeng/login",
    "/api/jimeng/logout",
    "/api/jimeng/help",
    "/api/codex/",
    "/api/gemini-cli/",
    "/api/update-from-",
    "/api/update-rollback",
    "/docs",
    "/redoc",
    "/openapi.json",
)
ADMIN_ONLY_HTML = {
    "/ui-component-library",
    "/static/account-management.html",
    "/static/api-settings.html",
    "/static/available-model-management.html",
    "/static/prompt-optimization-settings.html",
    "/static/ui-component-library.html",
}


class LoginRequest(BaseModel):
    username: str
    password: str


class RegisterRequest(BaseModel):
    username: str
    display_name: str = ""
    password: str


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str


class PasswordResetRequestPayload(BaseModel):
    username: str
    new_password: str


class InitialSetupRequest(BaseModel):
    username: str
    display_name: str = ""
    password: str
    workspace_directory: str = ""
    parent_dir: str = ""

    def selected_workspace_directory(self) -> str:
        return str(self.workspace_directory or self.parent_dir or "").strip()


class WorkspaceSelectionRequest(BaseModel):
    workspace_directory: str


def _b64encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _b64decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def _pbkdf2_iterations() -> int:
    if os.environ.get("INFINITE_CANVAS_FAST_TEST_KDF") == "1":
        return 1_000
    return 600_000


def _derive_password_hash(password: str) -> str:
    salt = secrets.token_bytes(16)
    iterations = _pbkdf2_iterations()
    derived = hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), salt, iterations, dklen=32
    )
    return f"pbkdf2_sha256${iterations}${_b64encode(salt)}${_b64encode(derived)}"


def hash_password(password: str) -> str:
    if len(password or "") < 8:
        raise ValueError("password must contain at least 8 characters")
    return _derive_password_hash(password)


def verify_password(password: str, encoded: str) -> bool:
    try:
        algorithm, raw_iterations, raw_salt, raw_hash = encoded.split("$", 3)
        if algorithm != "pbkdf2_sha256":
            return False
        expected = _b64decode(raw_hash)
        actual = hashlib.pbkdf2_hmac(
            "sha256",
            password.encode("utf-8"),
            _b64decode(raw_salt),
            int(raw_iterations),
            dklen=len(expected),
        )
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


class AuthSystem:
    def __init__(
        self,
        database_path: Path | str,
        *,
        session_ttl_seconds: int = 7 * 24 * 60 * 60,
        secure_cookies: bool = False,
        max_accounts: int = 40,
        registration_enabled: bool = True,
        secure_directory: bool = False,
        legacy_workspace_id: str = "legacy-workspace",
        onboarding_scope: str = "default",
    ) -> None:
        self.onboarding_scope = onboarding_scope
        self.database_path = Path(database_path)
        self._wal_path = Path(f"{self.database_path}-wal")
        self._shm_path = Path(f"{self.database_path}-shm")
        self.database_path.parent.mkdir(parents=True, exist_ok=True)
        self.secure_directory = bool(secure_directory)
        self._cache_lock = threading.RLock()
        self._write_epoch = 0
        self._cache_signature: Optional[tuple[Any, ...]] = None
        self._cache_loaded_at = 0.0
        self._needs_setup_cache: Optional[bool] = None
        self._session_cache: Dict[str, tuple[Optional[Dict[str, Any]], int, int]] = {}
        self._project_ids_cache: Dict[tuple[str, str], Optional[tuple[str, ...]]] = {}
        self._secured_inodes: Dict[str, int] = {}
        self._secure_storage_permissions()
        self.session_ttl_seconds = int(session_ttl_seconds)
        self.secure_cookies = bool(secure_cookies)
        self.max_accounts = max(1, int(max_accounts))
        self.registration_enabled = bool(registration_enabled)
        self.legacy_workspace_id = (
            str(legacy_workspace_id or "").strip() or "legacy-workspace"
        )
        self._backup_existing_database_once()
        self._initialize()
        self._secure_storage_permissions(force=True)
        self._invalidate_caches()

    def _clear_caches_locked(self) -> None:
        self._needs_setup_cache = None
        self._session_cache.clear()
        self._project_ids_cache.clear()
        self._cache_signature = None
        self._cache_loaded_at = 0.0

    def _invalidate_caches(self) -> None:
        with self._cache_lock:
            self._write_epoch += 1
            self._clear_caches_locked()

    def _current_cache_signature(self) -> tuple[Any, ...]:
        return (
            self._write_epoch,
            _path_stat_token(self.database_path),
            _path_stat_token(self._wal_path),
        )

    def _ensure_cache_fresh_locked(self) -> tuple[Any, ...]:
        signature = self._current_cache_signature()
        now_mono = time.monotonic()
        if (
            self._cache_signature != signature
            or (now_mono - self._cache_loaded_at) >= _AUTH_CACHE_TTL_SECONDS
        ):
            self._clear_caches_locked()
            self._cache_signature = signature
            self._cache_loaded_at = now_mono
        return signature

    def agent_settings(self, user_id: str = "") -> dict:
        with self._connect() as connection:
            rows = dict(connection.execute("SELECT key, value FROM agent_preferences"))
        prefs = json.loads(rows.get(user_id, '{}'))
        return {"enabled": rows.get('enabled', 'true') == 'true',
                "concurrency": prefs.get('concurrency', 2),
                "confirmation": prefs.get('confirmation', False)}

    @staticmethod
    def agent_enabled(connection: sqlite3.Connection) -> bool:
        row = connection.execute("SELECT value FROM agent_preferences WHERE key='enabled'").fetchone()
        return row is None or row[0] == 'true'

    def agent_service_id(self) -> str:
        with self._connect(invalidate_cache=False) as connection:
            row = connection.execute("SELECT value FROM agent_preferences WHERE key='service_id'").fetchone()
            if row is None:
                connection.execute("INSERT OR IGNORE INTO agent_preferences VALUES ('service_id', ?)", (uuid.uuid4().hex,))
                row = connection.execute("SELECT value FROM agent_preferences WHERE key='service_id'").fetchone()
            return row[0]

    def save_agent_settings(self, actor: dict, values: dict) -> dict:
        if 'enabled' in values and actor['role'] != 'admin':
            raise PermissionError('forbidden')
        prefs = self.agent_settings(actor['id'])
        concurrency = values.get('concurrency', prefs['concurrency'])
        if type(concurrency) is not int or not 1 <= concurrency <= 8:
            raise ValueError('invalid_concurrency')
        for key in ('enabled', 'confirmation'):
            if key in values and type(values[key]) is not bool:
                raise ValueError('invalid_setting')
        with self._connect() as connection:
            if 'enabled' in values:
                connection.execute("INSERT OR REPLACE INTO agent_preferences VALUES ('enabled', ?)",
                                   (json.dumps(values['enabled']),))
                if not values['enabled']:
                    connection.execute('DELETE FROM agent_bootstrap_grants')
            connection.execute("INSERT OR REPLACE INTO agent_preferences VALUES (?, ?)",
                               (actor['id'], json.dumps({"concurrency": concurrency,
                                "confirmation": values.get('confirmation', prefs['confirmation'])})))
        return self.agent_settings(actor['id'])

    def create_agent_token(self, actor: dict, name: str, scopes: list, days: int = 0) -> dict:
        if actor.get('role') not in {'admin', 'designer'} or actor.get('status') != 'active':
            raise PermissionError('forbidden')
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
            raise ValueError('invalid_name')
        if not isinstance(scopes, list) or 'authoring' not in scopes or set(scopes) - {'authoring', 'run'}:
            raise ValueError('invalid_scopes')
        if type(days) is not int or days not in (0, 30, 90):
            raise ValueError('invalid_expiry')
        token = 'reroll_agent_' + secrets.token_urlsafe(32)
        now = int(time.time())
        token_id = uuid.uuid4().hex
        with self._connect() as connection:
            connection.execute('BEGIN IMMEDIATE')
            count = connection.execute('SELECT count(*) FROM agent_tokens WHERE user_id=? AND revoked_at IS NULL AND (expires_at=0 OR expires_at>?)', (actor['id'], now)).fetchone()[0]
            if count >= 10:
                raise ValueError('token_limit')
            connection.execute('INSERT INTO agent_tokens(id,user_id,token_hash,name,scopes,created_at,expires_at) VALUES (?,?,?,?,?,?,?)',
                               (token_id, actor['id'], self._token_hash(token), name.strip(), json.dumps(sorted(set(scopes))), now, now + days*86400 if days else 0))
        return {"id": token_id, "token": token, "name": name.strip(), "scopes": scopes}

    def list_agent_tokens(self, actor: dict, *, workspace_id: str | None = None) -> list:
        with self._connect() as connection:
            connection.execute('DELETE FROM agent_tokens WHERE revoked_at < ?', (int(time.time()) - 90*86400,))
            query = 'SELECT id,user_id,name,scopes,created_at,expires_at,revoked_at,last_used_at,last_ip FROM agent_tokens'
            if workspace_id is not None:
                rows = connection.execute(query + " WHERE user_id=? AND workspace_id IN ('', ?)",
                                          (actor['id'], workspace_id)).fetchall()
            elif actor['role'] == 'admin':
                rows = connection.execute(query).fetchall()
            else:
                rows = connection.execute(query + ' WHERE user_id=?', (actor['id'],)).fetchall()
        return [{**dict(row), 'scopes': json.loads(row['scopes'])} for row in rows]

    def revoke_agent_token(self, actor: dict, token_id: str, *, workspace_id: str | None = None) -> None:
        with self._connect() as connection:
            row = connection.execute('SELECT user_id,workspace_id FROM agent_tokens WHERE id=?', (token_id,)).fetchone()
            if row is None or (row['user_id'] != actor['id'] and actor['role'] != 'admin'):
                raise PermissionError('forbidden')
            if workspace_id is not None and (row['user_id'] != actor['id'] or row['workspace_id'] not in ('', workspace_id)):
                raise PermissionError('forbidden')
            connection.execute('UPDATE agent_tokens SET revoked_at=? WHERE id=?', (int(time.time()), token_id))

    def authenticate_agent(self, token: str, ip: str, *, workspace_id: str = "", record_use: bool = True) -> tuple[dict, dict]:
        now = int(time.time())
        with self._connect(invalidate_cache=False) as connection:
            if not self.agent_enabled(connection):
                raise PermissionError('agent_access_disabled')
            if not token.startswith('reroll_agent_') or len(token) > 200:
                raise PermissionError('unauthorized')
            digest = self._token_hash(token)
            row = connection.execute('SELECT * FROM agent_tokens WHERE token_hash=?', (digest,)).fetchone()
            if row is None or not hmac.compare_digest(row['token_hash'], digest) or row['revoked_at'] is not None or (row['expires_at'] and row['expires_at'] <= now):
                raise PermissionError('unauthorized')
            if row['workspace_id'] and row['workspace_id'] != workspace_id:
                raise PermissionError('workspace_mismatch')
            user = connection.execute('SELECT * FROM users WHERE id=?', (row['user_id'],)).fetchone()
            if user is None or user['status'] != 'active' or user['role'] not in {'designer', 'admin'}:
                raise PermissionError('forbidden')
            cutoff = now - 300
            if record_use and (row['last_used_at'] is None or row['last_used_at'] <= cutoff):
                connection.execute('''UPDATE agent_tokens SET last_used_at=?,last_ip=?
                    WHERE id=? AND revoked_at IS NULL AND (last_used_at IS NULL OR last_used_at<=?)''',
                    (now, ip, row['id'], cutoff))
        return self.public_user(user), {"id": row['id'], "scopes": json.loads(row['scopes'])}

    def _secure_storage_permissions(self, *, force: bool = False) -> None:
        if self.secure_directory:
            try:
                parent = self.database_path.parent
                parent_key = str(parent)
                parent_ino = parent.stat().st_ino
                if force or self._secured_inodes.get(parent_key) != parent_ino:
                    parent.chmod(0o700)
                    self._secured_inodes[parent_key] = parent_ino
            except OSError:
                pass
        for path in (
            self.database_path,
            self._wal_path,
            self._shm_path,
        ):
            try:
                st = path.stat()
            except OSError:
                continue
            path_key = str(path)
            if not force and self._secured_inodes.get(path_key) == st.st_ino:
                continue
            try:
                path.chmod(0o600)
                self._secured_inodes[path_key] = st.st_ino
            except OSError:
                pass

    def _backup_existing_database_once(self) -> None:
        if not self.database_path.is_file() or self.database_path.stat().st_size <= 0:
            return
        backup_dir = self.database_path.parent / "recovery"
        backup_path = backup_dir / f"{self.database_path.stem}.pre-v0-account-sharing.db"
        if backup_path.exists():
            return
        backup_dir.mkdir(parents=True, exist_ok=True)
        try:
            backup_dir.chmod(0o700)
        except OSError:
            pass
        source = sqlite3.connect(str(self.database_path), timeout=5)
        target = sqlite3.connect(str(backup_path), timeout=5)
        try:
            source.backup(target)
        finally:
            target.close()
            source.close()
        try:
            backup_path.chmod(0o600)
        except OSError:
            pass

    @contextmanager
    def _connect(
        self,
        *,
        read_only: bool = False,
        invalidate_cache: bool = True,
    ) -> Iterator[sqlite3.Connection]:
        connection = sqlite3.connect(str(self.database_path), timeout=5)
        changed = False
        try:
            connection.row_factory = sqlite3.Row
            connection.execute("PRAGMA busy_timeout = 5000")
            connection.execute("PRAGMA foreign_keys = ON")
            if read_only:
                yield connection
            else:
                before_changes = connection.total_changes
                with connection:
                    yield connection
                changed = connection.total_changes != before_changes
        finally:
            connection.close()
            if changed:
                if invalidate_cache:
                    self._invalidate_caches()
                self._secure_storage_permissions()

    def _initialize(self) -> None:
        with self._connect() as connection:
            connection.execute("PRAGMA journal_mode = WAL")
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS agent_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS agent_tokens (
                    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, scopes TEXT NOT NULL,
                    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL DEFAULT 0,
                    revoked_at INTEGER, last_used_at INTEGER, last_ip TEXT NOT NULL DEFAULT '',
                    workspace_id TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE IF NOT EXISTS agent_bootstrap_grants (
                    digest TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    workspace_id TEXT NOT NULL, target_origin TEXT NOT NULL, expires_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    display_name TEXT NOT NULL,
                    avatar_color_slot INTEGER NOT NULL DEFAULT 0,
                    avatar_asset TEXT,
                    password_hash TEXT NOT NULL,
                    role TEXT NOT NULL CHECK (role IN ('admin', 'designer', 'guest')),
                    status TEXT NOT NULL CHECK (status IN ('active', 'disabled')),
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );

                CREATE TABLE IF NOT EXISTS onboarding_progress (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    pending INTEGER NOT NULL DEFAULT 1,
                    services_json TEXT NOT NULL DEFAULT '{}'
                );

                CREATE TABLE IF NOT EXISTS sessions (
                    token_hash TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    created_at INTEGER NOT NULL,
                    last_seen_at INTEGER NOT NULL,
                    expires_at INTEGER NOT NULL,
                    revoked_at INTEGER
                );

                CREATE INDEX IF NOT EXISTS idx_sessions_user_id
                    ON sessions(user_id);

                CREATE TABLE IF NOT EXISTS user_canvas_view_states (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    workspace_id TEXT NOT NULL,
                    canvas_id TEXT NOT NULL,
                    center_x REAL NOT NULL,
                    center_y REAL NOT NULL,
                    scale REAL NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (user_id, workspace_id, canvas_id)
                );

                CREATE TABLE IF NOT EXISTS account_applications (
                    id TEXT PRIMARY KEY,
                    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    display_name TEXT NOT NULL,
                    password_hash TEXT NOT NULL,
                    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
                    requested_at INTEGER NOT NULL,
                    reviewed_at INTEGER,
                    reviewed_by TEXT REFERENCES users(id)
                );

                CREATE INDEX IF NOT EXISTS idx_account_applications_status
                    ON account_applications(status, requested_at);

                CREATE TABLE IF NOT EXISTS password_reset_requests (
                    id TEXT PRIMARY KEY,
                    user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
                    username TEXT NOT NULL,
                    display_name TEXT NOT NULL DEFAULT '',
                    password_hash TEXT NOT NULL,
                    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
                    requested_at INTEGER NOT NULL,
                    reviewed_at INTEGER,
                    reviewed_by TEXT REFERENCES users(id)
                );

                CREATE INDEX IF NOT EXISTS idx_password_reset_requests_status
                    ON password_reset_requests(status, requested_at);

                CREATE TABLE IF NOT EXISTS canvas_shares (
                    token_hash TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL,
                    canvas_id TEXT NOT NULL,
                    created_by TEXT NOT NULL REFERENCES users(id),
                    created_at INTEGER NOT NULL,
                    revoked_at INTEGER,
                    revoked_by TEXT REFERENCES users(id)
                );

                CREATE TABLE IF NOT EXISTS user_project_access_scopes (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    workspace_id TEXT NOT NULL,
                    configured_at INTEGER NOT NULL,
                    PRIMARY KEY (user_id, workspace_id)
                );

                CREATE TABLE IF NOT EXISTS user_project_permissions (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    workspace_id TEXT NOT NULL,
                    project_id TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (user_id, workspace_id, project_id)
                );

                CREATE TABLE IF NOT EXISTS audit_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    action TEXT NOT NULL,
                    actor_id TEXT NOT NULL,
                    target_type TEXT NOT NULL,
                    target_id TEXT NOT NULL,
                    result TEXT NOT NULL,
                    details_json TEXT NOT NULL,
                    workspace_id TEXT,
                    created_at INTEGER NOT NULL
                );
                """
            )
            if 'workspace_id' not in self._table_columns(connection, 'agent_tokens'):
                connection.execute("ALTER TABLE agent_tokens ADD COLUMN workspace_id TEXT NOT NULL DEFAULT ''")
            # Preserve older singleton progress records; add ownership without
            # replacing tables or changing primary keys.
            if "scope" not in self._table_columns(connection, "onboarding_progress"):
                connection.execute("SAVEPOINT onboarding_scope_upgrade")
                try:
                    connection.execute("ALTER TABLE onboarding_progress ADD COLUMN scope TEXT NOT NULL DEFAULT 'default'")
                    connection.execute("UPDATE onboarding_progress SET scope = ?", (self.onboarding_scope,))
                    connection.execute("RELEASE SAVEPOINT onboarding_scope_upgrade")
                except Exception:
                    connection.execute("ROLLBACK TO SAVEPOINT onboarding_scope_upgrade")
                    raise
            self._migrate_account_avatar_schema(connection)
            self._migrate_workspace_scoped_schema(connection)
            connection.executescript(
                """
                CREATE INDEX IF NOT EXISTS idx_user_canvas_view_states_canvas_id
                    ON user_canvas_view_states(workspace_id, canvas_id);
                CREATE INDEX IF NOT EXISTS idx_canvas_shares_canvas_id
                    ON canvas_shares(workspace_id, canvas_id, created_at);
                CREATE INDEX IF NOT EXISTS idx_user_project_permissions_workspace
                    ON user_project_permissions(workspace_id, project_id);
                CREATE INDEX IF NOT EXISTS idx_audit_events_created_at
                    ON audit_events(created_at);
                CREATE INDEX IF NOT EXISTS idx_audit_events_workspace_id
                    ON audit_events(workspace_id, created_at);
                """
            )

    @staticmethod
    def _table_columns(
        connection: sqlite3.Connection,
        table: str,
    ) -> set[str]:
        return {
            str(row[1])
            for row in connection.execute(f'PRAGMA table_info("{table}")')
        }

    def _migrate_account_avatar_schema(
        self,
        connection: sqlite3.Connection,
    ) -> None:
        """Add Account Avatar fields and give legacy accounts one stable asset."""

        if "avatar_color_slot" not in self._table_columns(connection, "users"):
            connection.execute(
                "ALTER TABLE users ADD COLUMN avatar_color_slot "
                "INTEGER NOT NULL DEFAULT 0"
            )
        connection.execute(
            """
            UPDATE users
            SET avatar_color_slot = 1 + ABS(RANDOM() % 10)
            WHERE avatar_color_slot NOT BETWEEN 1 AND 10
            """
        )
        if "avatar_asset" not in self._table_columns(connection, "users"):
            connection.execute("ALTER TABLE users ADD COLUMN avatar_asset TEXT")
        legacy_rows = connection.execute(
            """
            SELECT id FROM users
            WHERE avatar_asset IS NULL OR TRIM(avatar_asset) = ''
            """
        ).fetchall()
        for row in legacy_rows:
            connection.execute(
                "UPDATE users SET avatar_asset = ? WHERE id = ?",
                (random_avatar_asset(), row["id"]),
            )

    def _migrate_workspace_scoped_schema(
        self,
        connection: sqlite3.Connection,
    ) -> None:
        """Assign legacy content-linked records to the current Workspace."""

        workspace_id = self.legacy_workspace_id
        if "workspace_id" not in self._table_columns(
            connection,
            "user_canvas_view_states",
        ):
            connection.executescript(
                """
                ALTER TABLE user_canvas_view_states
                    RENAME TO user_canvas_view_states_legacy;
                CREATE TABLE user_canvas_view_states (
                    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                    workspace_id TEXT NOT NULL,
                    canvas_id TEXT NOT NULL,
                    center_x REAL NOT NULL,
                    center_y REAL NOT NULL,
                    scale REAL NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (user_id, workspace_id, canvas_id)
                );
                """
            )
            connection.execute(
                """
                INSERT INTO user_canvas_view_states
                    (user_id, workspace_id, canvas_id, center_x, center_y,
                     scale, updated_at)
                SELECT user_id, ?, canvas_id, center_x, center_y, scale, updated_at
                FROM user_canvas_view_states_legacy
                """,
                (workspace_id,),
            )
            connection.execute("DROP TABLE user_canvas_view_states_legacy")

        if "workspace_id" not in self._table_columns(
            connection,
            "canvas_shares",
        ):
            connection.executescript(
                """
                ALTER TABLE canvas_shares RENAME TO canvas_shares_legacy;
                CREATE TABLE canvas_shares (
                    token_hash TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL,
                    canvas_id TEXT NOT NULL,
                    created_by TEXT NOT NULL REFERENCES users(id),
                    created_at INTEGER NOT NULL,
                    revoked_at INTEGER,
                    revoked_by TEXT REFERENCES users(id)
                );
                """
            )
            connection.execute(
                """
                INSERT INTO canvas_shares
                    (token_hash, workspace_id, canvas_id, created_by,
                     created_at, revoked_at, revoked_by)
                SELECT token_hash, ?, canvas_id, created_by,
                       created_at, revoked_at, revoked_by
                FROM canvas_shares_legacy
                """,
                (workspace_id,),
            )
            connection.execute("DROP TABLE canvas_shares_legacy")

        if "workspace_id" not in self._table_columns(
            connection,
            "audit_events",
        ):
            connection.execute(
                "ALTER TABLE audit_events ADD COLUMN workspace_id TEXT"
            )
            connection.execute(
                """
                UPDATE audit_events
                SET workspace_id = ?
                WHERE target_type IN ('canvas', 'project', 'workspace')
                """,
                (workspace_id,),
            )

    def audit(
        self,
        action: str,
        *,
        actor_id: str = "system",
        target_type: str = "system",
        target_id: str = "",
        result: str = "success",
        details: Optional[Dict[str, Any]] = None,
        workspace_id: Optional[str] = None,
    ) -> None:
        safe_details = {
            str(key): value
            for key, value in (details or {}).items()
            if str(key).lower() not in {"password", "token", "session", "api_key", "secret"}
        }
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO audit_events
                    (action, actor_id, target_type, target_id, result,
                     details_json, workspace_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(action or "unknown")[:80],
                    str(actor_id or "system")[:120],
                    str(target_type or "system")[:80],
                    str(target_id or "")[:200],
                    str(result or "unknown")[:40],
                    json.dumps(safe_details, ensure_ascii=False, separators=(",", ":")),
                    (str(workspace_id).strip() if workspace_id else None),
                    int(time.time()),
                ),
            )

    def list_audit_events(self, limit: int = 200) -> list[Dict[str, Any]]:
        limit = max(1, min(2000, int(limit)))
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM audit_events ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
        return [
            {
                "id": row["id"],
                "action": row["action"],
                "actor_id": row["actor_id"],
                "target_type": row["target_type"],
                "target_id": row["target_id"],
                "result": row["result"],
                "details": json.loads(row["details_json"] or "{}"),
                "workspace_id": row["workspace_id"],
                "created_at": row["created_at"],
            }
            for row in rows
        ]

    @staticmethod
    def public_user(row: sqlite3.Row | Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": row["id"],
            "username": row["username"],
            "display_name": row["display_name"],
            "avatar_color_slot": int(row["avatar_color_slot"]),
            "avatar_asset": str(row["avatar_asset"] or ""),
            "role": row["role"],
            "status": row["status"],
        }

    def create_user(
        self,
        *,
        username: str,
        password: str,
        role: str,
        display_name: str = "",
    ) -> Dict[str, Any]:
        username = str(username or "").strip()
        role = str(role or "").strip().lower()
        if not username:
            raise ValueError("username must not be empty")
        if role not in VALID_ROLES:
            raise ValueError(f"unsupported role: {role}")
        now = int(time.time())
        user_id = uuid.uuid4().hex
        try:
            with self._connect() as connection:
                connection.execute(
                    """
                    INSERT INTO users
                        (id, username, display_name, avatar_color_slot, avatar_asset,
                         password_hash, role, status, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
                    """,
                    (
                        user_id,
                        username,
                        (str(display_name or "").strip() or username)[:120],
                        secrets.randbelow(10) + 1,
                        random_avatar_asset(),
                        hash_password(password),
                        role,
                        now,
                        now,
                    ),
                )
                row = connection.execute(
                    "SELECT * FROM users WHERE id = ?", (user_id,)
                ).fetchone()
        except sqlite3.IntegrityError as exc:
            raise ValueError(f"username already exists: {username}") from exc
        user = self.public_user(row)
        self.audit(
            "account_created",
            actor_id="local-cli",
            target_type="user",
            target_id=user["id"],
            details={"username": user["username"], "role": user["role"]},
        )
        return user

    def onboarding_status(self) -> Dict[str, Any]:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT pending, services_json FROM onboarding_progress WHERE id = 1 AND scope = ?",
                (self.onboarding_scope,),
            ).fetchone()
        return {"pending": bool(row and row["pending"]),
                "services": json.loads(row["services_json"]) if row else {}}

    def record_onboarding_service(self, provider_id: str, result: Dict[str, Any]) -> None:
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT services_json FROM onboarding_progress WHERE id = 1 AND scope = ?",
                (self.onboarding_scope,),
            ).fetchone()
            if row is None:
                raise ValueError("onboarding_not_started")
            services = json.loads(row["services_json"])
            services[provider_id] = result
            connection.execute(
                "UPDATE onboarding_progress SET services_json = ? WHERE id = 1 AND scope = ?",
                (json.dumps(services), self.onboarding_scope),
            )

    def finish_onboarding(self) -> None:
        with self._connect() as connection:
            connection.execute("UPDATE onboarding_progress SET pending = 0 WHERE id = 1 AND scope = ?", (self.onboarding_scope,))

    def needs_initial_setup(self) -> bool:
        with self._cache_lock:
            signature = self._ensure_cache_fresh_locked()
            if self._needs_setup_cache is not None:
                return self._needs_setup_cache
        with self._connect(read_only=True) as connection:
            needs = not bool(
                connection.execute("SELECT 1 FROM users LIMIT 1").fetchone()
            )
        with self._cache_lock:
            if self._current_cache_signature() == signature:
                self._cache_signature = signature
                self._cache_loaded_at = time.monotonic()
                self._needs_setup_cache = needs
        return needs

    def create_initial_admin(
        self,
        *,
        username: str,
        password: str,
        display_name: str = "",
        start_onboarding: bool = False,
    ) -> Dict[str, Any]:
        """Create the first administrator from user-supplied credentials."""
        username = str(username or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{2,31}", username):
            raise ValueError(
                "账号需为 3-32 位英文字母、数字或 _.-，且必须以字母或数字开头"
            )
        password_hash = hash_password(password)
        now = int(time.time())
        user_id = uuid.uuid4().hex
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if connection.execute("SELECT 1 FROM users LIMIT 1").fetchone():
                raise ValueError("初始化已经完成，不能再次创建管理员")
            connection.execute(
                """
                INSERT INTO users
                    (id, username, display_name, avatar_color_slot, avatar_asset,
                     password_hash, role, status,
                     created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 'admin', 'active', ?, ?)
                """,
                (
                    user_id,
                    username,
                    (str(display_name or "").strip() or username)[:120],
                    secrets.randbelow(10) + 1,
                    random_avatar_asset(),
                    password_hash,
                    now,
                    now,
                ),
            )
            if start_onboarding:
                connection.execute(
                    "INSERT INTO onboarding_progress (id, pending, scope) VALUES (1, 1, ?)",
                    (self.onboarding_scope,),
                )
            row = connection.execute(
                "SELECT * FROM users WHERE id = ?", (user_id,)
            ).fetchone()
        user = self.public_user(row)
        self.audit(
            "initial_admin_created",
            actor_id="system",
            target_type="user",
            target_id=user["id"],
            details={"username": user["username"], "role": user["role"]},
        )
        return user

    def authenticate(self, username: str, password: str) -> Optional[Dict[str, Any]]:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM users WHERE username = ? COLLATE NOCASE",
                (str(username or "").strip(),),
            ).fetchone()
        if not row or row["status"] != "active":
            return None
        if not verify_password(password, row["password_hash"]):
            return None
        return self.public_user(row)

    def randomize_avatar_asset(self, user_id: str) -> Dict[str, Any]:
        """Atomically replace one account's avatar with a different valid asset."""

        now = int(time.time())
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT * FROM users WHERE id = ? AND status = 'active'",
                (str(user_id or ""),),
            ).fetchone()
            if row is None:
                raise ValueError("账号不存在或已停用")
            current = str(row["avatar_asset"] or "")
            next_asset = random_avatar_asset(
                excluding=current if current in AVATAR_ASSET_SET else ""
            )
            connection.execute(
                """
                UPDATE users
                SET avatar_asset = ?, updated_at = ?
                WHERE id = ?
                """,
                (next_asset, now, row["id"]),
            )
            updated = connection.execute(
                "SELECT * FROM users WHERE id = ?", (row["id"],)
            ).fetchone()
        user = self.public_user(updated)
        self.audit(
            "account_avatar_randomized",
            actor_id=user["id"],
            target_type="user",
            target_id=user["id"],
            details={"avatar_asset": user["avatar_asset"]},
        )
        return user

    @staticmethod
    def public_application(row: sqlite3.Row | Dict[str, Any]) -> Dict[str, Any]:
        return {
            "id": row["id"],
            "username": row["username"],
            "display_name": row["display_name"],
            "role": "designer",
            "status": row["status"],
            "requested_at": row["requested_at"],
            "reviewed_at": row["reviewed_at"],
            "reviewed_by": row["reviewed_by"],
        }

    def submit_registration(
        self, *, username: str, password: str, display_name: str = ""
    ) -> Dict[str, Any]:
        if not self.registration_enabled:
            raise PermissionError("当前服务未开放自助注册")
        if not self.first_admin():
            raise PermissionError("首次管理员设置尚未完成")
        username = str(username or "").strip()
        now = int(time.time())
        application_id = uuid.uuid4().hex
        password_hash = hash_password(password)
        try:
            with self._connect() as connection:
                connection.execute("BEGIN IMMEDIATE")
                existing_user = connection.execute(
                    "SELECT 1 FROM users WHERE username = ? COLLATE NOCASE",
                    (username,),
                ).fetchone()
                if existing_user:
                    raise ValueError(f"账号已存在: {username}")
                active_count = connection.execute(
                    "SELECT COUNT(*) FROM users WHERE status = 'active'"
                ).fetchone()[0]
                pending_count = connection.execute(
                    "SELECT COUNT(*) FROM account_applications WHERE status = 'pending'"
                ).fetchone()[0]
                if int(active_count) + int(pending_count) >= self.max_accounts:
                    raise ValueError(
                        f"当前服务最多允许 {self.max_accounts} 个账号及待审核申请"
                    )
                existing_application = connection.execute(
                    "SELECT * FROM account_applications WHERE username = ? COLLATE NOCASE",
                    (username,),
                ).fetchone()
                if existing_application and existing_application["status"] == "pending":
                    raise ValueError(f"账号申请正在等待审核: {username}")
                display = (str(display_name or "").strip() or username)[:120]
                if existing_application:
                    application_id = existing_application["id"]
                    connection.execute(
                        """
                        UPDATE account_applications
                        SET display_name = ?, password_hash = ?, status = 'pending',
                            requested_at = ?, reviewed_at = NULL, reviewed_by = NULL
                        WHERE id = ?
                        """,
                        (display, password_hash, now, application_id),
                    )
                else:
                    connection.execute(
                        """
                        INSERT INTO account_applications
                            (id, username, display_name, password_hash, status,
                             requested_at, reviewed_at, reviewed_by)
                        VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL)
                        """,
                        (application_id, username, display, password_hash, now),
                    )
                row = connection.execute(
                    "SELECT * FROM account_applications WHERE id = ?", (application_id,)
                ).fetchone()
        except sqlite3.IntegrityError as exc:
            raise ValueError(f"账号已存在: {username}") from exc
        application = self.public_application(row)
        self.audit(
            "account_application_submitted",
            actor_id="anonymous",
            target_type="account_application",
            target_id=application["id"],
            details={"username": application["username"]},
        )
        return application

    def registration_status(self) -> Dict[str, Any]:
        with self._connect() as connection:
            active_count = int(
                connection.execute(
                    "SELECT COUNT(*) FROM users WHERE status = 'active'"
                ).fetchone()[0]
            )
            pending_count = int(
                connection.execute(
                    "SELECT COUNT(*) FROM account_applications WHERE status = 'pending'"
                ).fetchone()[0]
            )
        has_admin = bool(self.first_admin())
        enabled = self.registration_enabled and has_admin
        return {
            "enabled": enabled,
            "max_accounts": self.max_accounts,
            "active_accounts": active_count,
            "pending_applications": pending_count,
            "remaining": max(0, self.max_accounts - active_count - pending_count),
            "reason": "" if enabled else (
                "disabled" if not self.registration_enabled else "admin_required"
            ),
        }

    def list_users(self) -> list[Dict[str, Any]]:
        with self._connect() as connection:
            rows = connection.execute(
                "SELECT * FROM users ORDER BY created_at, username"
            ).fetchall()
        return [self.public_user(row) for row in rows]

    def get_user(self, user_id: str) -> Optional[Dict[str, Any]]:
        with self._connect() as connection:
            row = connection.execute(
                "SELECT * FROM users WHERE id = ?", (user_id,)
            ).fetchone()
        return self.public_user(row) if row else None

    def get_user_project_ids(
        self,
        user_id: str,
        workspace_id: str,
    ) -> Optional[list[str]]:
        """Return an explicit Project allow-list, or ``None`` for legacy all-access."""

        normalized_user_id = str(user_id or "").strip()
        normalized_workspace_id = str(workspace_id or "").strip()
        if not normalized_user_id or not normalized_workspace_id:
            return None
        cache_key = (normalized_user_id, normalized_workspace_id)
        with self._cache_lock:
            signature = self._ensure_cache_fresh_locked()
            if cache_key in self._project_ids_cache:
                cached = self._project_ids_cache[cache_key]
                return list(cached) if cached is not None else None
        with self._connect(read_only=True) as connection:
            configured = connection.execute(
                """
                SELECT 1 FROM user_project_access_scopes
                WHERE user_id = ? AND workspace_id = ?
                """,
                (normalized_user_id, normalized_workspace_id),
            ).fetchone()
            rows = (
                connection.execute(
                    """
                    SELECT project_id FROM user_project_permissions
                    WHERE user_id = ? AND workspace_id = ?
                    ORDER BY project_id
                    """,
                    (normalized_user_id, normalized_workspace_id),
                ).fetchall()
                if configured
                else None
            )
        result = (
            None
            if rows is None
            else tuple(str(row["project_id"]) for row in rows)
        )
        with self._cache_lock:
            if self._current_cache_signature() == signature:
                if len(self._project_ids_cache) >= _AUTH_CACHE_MAX_ENTRIES:
                    self._project_ids_cache.clear()
                self._cache_signature = signature
                self._cache_loaded_at = time.monotonic()
                self._project_ids_cache[cache_key] = result
        return None if result is None else list(result)

    def set_user_project_ids(
        self,
        user_id: str,
        workspace_id: str,
        project_ids: list[str],
        *,
        actor_id: str,
    ) -> list[str]:
        """Replace one account's Project allow-list for a Workspace."""

        normalized_user_id = str(user_id or "").strip()
        normalized_workspace_id = str(workspace_id or "").strip()
        normalized_project_ids = sorted(
            {
                str(project_id or "").strip()
                for project_id in (project_ids or [])
                if str(project_id or "").strip()
            }
        )
        if not normalized_user_id or not normalized_workspace_id:
            raise ValueError("账号和工作区不能为空")
        now = int(time.time())
        with self._connect() as connection:
            user = connection.execute(
                "SELECT role FROM users WHERE id = ?",
                (normalized_user_id,),
            ).fetchone()
            if not user:
                raise ValueError("账号不存在")
            if user["role"] != "designer":
                raise ValueError("只有设计师账号需要设置项目权限")
            connection.execute(
                """
                INSERT INTO user_project_access_scopes
                    (user_id, workspace_id, configured_at)
                VALUES (?, ?, ?)
                ON CONFLICT(user_id, workspace_id) DO UPDATE SET
                    configured_at = excluded.configured_at
                """,
                (normalized_user_id, normalized_workspace_id, now),
            )
            connection.execute(
                """
                DELETE FROM user_project_permissions
                WHERE user_id = ? AND workspace_id = ?
                """,
                (normalized_user_id, normalized_workspace_id),
            )
            connection.executemany(
                """
                INSERT INTO user_project_permissions
                    (user_id, workspace_id, project_id, created_at)
                VALUES (?, ?, ?, ?)
                """,
                [
                    (
                        normalized_user_id,
                        normalized_workspace_id,
                        project_id,
                        now,
                    )
                    for project_id in normalized_project_ids
                ],
            )
        self.audit(
            "account_project_permissions_changed",
            actor_id=actor_id,
            target_type="user",
            target_id=normalized_user_id,
            details={"project_ids": normalized_project_ids},
            workspace_id=normalized_workspace_id,
        )
        return normalized_project_ids

    def user_with_project_access(
        self,
        user: Optional[Dict[str, Any]],
        workspace_id: str,
    ) -> Optional[Dict[str, Any]]:
        if not user:
            return None
        enriched = dict(user)
        enriched["project_ids"] = self.get_user_project_ids(
            enriched.get("id", ""),
            workspace_id,
        )
        return enriched

    @staticmethod
    def _canvas_view_state(row: sqlite3.Row | Dict[str, Any]) -> Dict[str, Any]:
        return {
            "center_x": float(row["center_x"]),
            "center_y": float(row["center_y"]),
            "scale": float(row["scale"]),
            "updated_at": int(row["updated_at"]),
        }

    def get_canvas_view_state(
        self,
        user_id: str,
        workspace_id: str,
        canvas_id: str,
    ) -> Optional[Dict[str, Any]]:
        """Return one account's private camera position for a canvas."""

        with self._connect() as connection:
            row = connection.execute(
                """
                SELECT center_x, center_y, scale, updated_at
                FROM user_canvas_view_states
                WHERE user_id = ? AND workspace_id = ? AND canvas_id = ?
                """,
                (
                    str(user_id or ""),
                    str(workspace_id or ""),
                    str(canvas_id or ""),
                ),
            ).fetchone()
        return self._canvas_view_state(row) if row else None

    def save_canvas_view_state(
        self,
        user_id: str,
        workspace_id: str,
        canvas_id: str,
        *,
        center_x: float,
        center_y: float,
        scale: float,
    ) -> Dict[str, Any]:
        """Upsert a minimap-compatible camera position for one account."""

        normalized_user_id = str(user_id or "").strip()
        normalized_workspace_id = str(workspace_id or "").strip()
        normalized_canvas_id = str(canvas_id or "").strip()
        values = (float(center_x), float(center_y), float(scale))
        if (
            not normalized_user_id
            or not normalized_workspace_id
            or not normalized_canvas_id
        ):
            raise ValueError("user_id, workspace_id and canvas_id are required")
        if not all(math.isfinite(value) for value in values):
            raise ValueError("canvas view state must contain finite numbers")
        if abs(values[0]) > 1_000_000_000 or abs(values[1]) > 1_000_000_000:
            raise ValueError("canvas view center is out of range")
        if values[2] < 0.02 or values[2] > 8:
            raise ValueError("canvas view scale is out of range")
        updated_at = int(time.time() * 1000)
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO user_canvas_view_states
                    (user_id, workspace_id, canvas_id, center_x, center_y,
                     scale, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(user_id, workspace_id, canvas_id) DO UPDATE SET
                    center_x = excluded.center_x,
                    center_y = excluded.center_y,
                    scale = excluded.scale,
                    updated_at = excluded.updated_at
                """,
                (
                    normalized_user_id,
                    normalized_workspace_id,
                    normalized_canvas_id,
                    values[0],
                    values[1],
                    values[2],
                    updated_at,
                ),
            )
        return {
            "center_x": values[0],
            "center_y": values[1],
            "scale": values[2],
            "updated_at": updated_at,
        }

    def delete_canvas_view_states(
        self,
        workspace_id: str,
        canvas_id: str,
    ) -> int:
        """Remove private camera positions after a canvas is permanently purged."""

        with self._connect() as connection:
            cursor = connection.execute(
                """
                DELETE FROM user_canvas_view_states
                WHERE workspace_id = ? AND canvas_id = ?
                """,
                (str(workspace_id or ""), str(canvas_id or "")),
            )
        return max(0, int(cursor.rowcount or 0))

    def delete_user(self, user_id: str, *, actor_id: str) -> None:
        if user_id == actor_id:
            raise ValueError("不能删除当前登录的管理员账号")
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT * FROM users WHERE id = ?", (user_id,)
            ).fetchone()
            if not row:
                raise ValueError("账号不存在")
            if row["role"] == "admin":
                admin_count = int(
                    connection.execute(
                        "SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active'"
                    ).fetchone()[0]
                )
                if admin_count <= 1:
                    raise ValueError("不能删除最后一个启用的管理员账号")
            connection.execute(
                "UPDATE account_applications SET reviewed_by = NULL WHERE reviewed_by = ?",
                (user_id,),
            )
            connection.execute(
                "UPDATE password_reset_requests SET reviewed_by = NULL WHERE reviewed_by = ?",
                (user_id,),
            )
            connection.execute(
                "DELETE FROM canvas_shares WHERE created_by = ?", (user_id,)
            )
            connection.execute(
                "UPDATE canvas_shares SET revoked_by = NULL WHERE revoked_by = ?",
                (user_id,),
            )
            connection.execute("DELETE FROM users WHERE id = ?", (user_id,))
        self.audit(
            "account_deleted",
            actor_id=actor_id,
            target_type="user",
            target_id=user_id,
            details={"username": row["username"], "role": row["role"]},
        )

    def list_applications(self) -> list[Dict[str, Any]]:
        with self._connect() as connection:
            rows = connection.execute(
                """
                SELECT * FROM account_applications
                WHERE status IN ('pending', 'rejected')
                ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,
                         requested_at, username
                """
            ).fetchall()
        return [self.public_application(row) for row in rows]

    def approve_application(
        self, application_id: str, actor_id: str
    ) -> Dict[str, Any]:
        now = int(time.time())
        user_id = uuid.uuid4().hex
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT * FROM account_applications WHERE id = ?",
                (application_id,),
            ).fetchone()
            if not row:
                raise ValueError("账号申请不存在")
            if row["status"] != "pending":
                raise ValueError("该账号申请已处理")
            active_count = int(
                connection.execute(
                    "SELECT COUNT(*) FROM users WHERE status = 'active'"
                ).fetchone()[0]
            )
            if active_count >= self.max_accounts:
                raise ValueError(f"当前服务最多允许 {self.max_accounts} 个启用账号")
            try:
                connection.execute(
                    """
                    INSERT INTO users
                        (id, username, display_name, avatar_color_slot, avatar_asset,
                         password_hash, role, status,
                         created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, 'designer', 'active', ?, ?)
                    """,
                    (
                        user_id,
                        row["username"],
                        row["display_name"],
                        secrets.randbelow(10) + 1,
                        random_avatar_asset(),
                        row["password_hash"],
                        now,
                        now,
                    ),
                )
            except sqlite3.IntegrityError as exc:
                raise ValueError(f"账号已存在: {row['username']}") from exc
            connection.execute(
                """
                UPDATE account_applications
                SET status = 'approved', reviewed_at = ?, reviewed_by = ?
                WHERE id = ?
                """,
                (now, actor_id, application_id),
            )
            user = self._updated_user(connection, user_id)
        self.audit(
            "account_application_approved",
            actor_id=actor_id,
            target_type="user",
            target_id=user_id,
            details={"username": user["username"]},
        )
        return user

    def reject_application(
        self, application_id: str, actor_id: str
    ) -> Dict[str, Any]:
        now = int(time.time())
        with self._connect() as connection:
            cursor = connection.execute(
                """
                UPDATE account_applications
                SET status = 'rejected', reviewed_at = ?, reviewed_by = ?
                WHERE id = ? AND status = 'pending'
                """,
                (now, actor_id, application_id),
            )
            if not cursor.rowcount:
                row = connection.execute(
                    "SELECT status FROM account_applications WHERE id = ?",
                    (application_id,),
                ).fetchone()
                if not row:
                    raise ValueError("账号申请不存在")
                raise ValueError("该账号申请已处理")
            row = connection.execute(
                "SELECT * FROM account_applications WHERE id = ?",
                (application_id,),
            ).fetchone()
        application = self.public_application(row)
        self.audit(
            "account_application_rejected",
            actor_id=actor_id,
            target_type="account_application",
            target_id=application_id,
            details={"username": application["username"]},
        )
        return application

    def first_admin(self) -> Optional[Dict[str, Any]]:
        with self._connect() as connection:
            row = connection.execute(
                """
                SELECT * FROM users
                WHERE role = 'admin'
                ORDER BY created_at, rowid
                LIMIT 1
                """
            ).fetchone()
        return self.public_user(row) if row else None

    def _updated_user(self, connection: sqlite3.Connection, user_id: str) -> Dict[str, Any]:
        row = connection.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not row:
            raise ValueError("user does not exist")
        return self.public_user(row)

    def set_user_role(self, user_id: str, role: str) -> Dict[str, Any]:
        role = str(role or "").strip().lower()
        if role not in VALID_ROLES:
            raise ValueError(f"unsupported role: {role}")
        with self._connect() as connection:
            cursor = connection.execute(
                "UPDATE users SET role = ?, updated_at = ? WHERE id = ?",
                (role, int(time.time()), user_id),
            )
            if not cursor.rowcount:
                raise ValueError("user does not exist")
            user = self._updated_user(connection, user_id)
        self.audit("account_role_changed", actor_id="local-cli", target_type="user", target_id=user_id, details={"role": role})
        return user

    def set_user_status(self, user_id: str, status: str) -> Dict[str, Any]:
        status = str(status or "").strip().lower()
        if status not in VALID_STATUSES:
            raise ValueError(f"unsupported status: {status}")
        now = int(time.time())
        with self._connect() as connection:
            cursor = connection.execute(
                "UPDATE users SET status = ?, updated_at = ? WHERE id = ?",
                (status, now, user_id),
            )
            if not cursor.rowcount:
                raise ValueError("user does not exist")
            if status == "disabled":
                connection.execute(
                    "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                    (now, user_id),
                )
            user = self._updated_user(connection, user_id)
        self.audit("account_status_changed", actor_id="local-cli", target_type="user", target_id=user_id, details={"status": status})
        return user

    def reset_password(
        self, user_id: str, password: str, *, actor_id: str = "local-cli"
    ) -> Dict[str, Any]:
        now = int(time.time())
        password_hash = hash_password(password)
        with self._connect() as connection:
            cursor = connection.execute(
                "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                (password_hash, now, user_id),
            )
            if not cursor.rowcount:
                raise ValueError("user does not exist")
            connection.execute(
                "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                (now, user_id),
            )
            connection.execute(
                "DELETE FROM password_reset_requests WHERE user_id = ? AND status = 'pending'",
                (user_id,),
            )
            user = self._updated_user(connection, user_id)
        self.audit(
            "account_password_reset",
            actor_id=actor_id,
            target_type="user",
            target_id=user_id,
        )
        return user

    @staticmethod
    def public_password_reset_request(
        row: sqlite3.Row | Dict[str, Any],
    ) -> Dict[str, Any]:
        return {
            "id": row["id"],
            "user_id": row["user_id"],
            "username": row["username"],
            "display_name": row["display_name"],
            "status": row["status"],
            "requested_at": row["requested_at"],
            "reviewed_at": row["reviewed_at"],
            "reviewed_by": row["reviewed_by"],
        }

    def change_password(
        self,
        user_id: str,
        current_password: str,
        new_password: str,
    ) -> Dict[str, Any]:
        now = int(time.time())
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT * FROM users WHERE id = ?", (user_id,)
            ).fetchone()
            if not row or row["status"] != "active":
                raise ValueError("账号不存在或已停用")
            if row["role"] == "guest":
                raise PermissionError("当前账号不支持修改密码")
            if not verify_password(current_password or "", row["password_hash"]):
                raise PermissionError("当前密码错误")
            if (new_password or "") == (current_password or ""):
                raise ValueError("新密码不能与当前密码相同")
            password_hash = hash_password(new_password)
            connection.execute(
                "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                (password_hash, now, user_id),
            )
            connection.execute(
                "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                (now, user_id),
            )
            connection.execute(
                "DELETE FROM password_reset_requests WHERE user_id = ? AND status = 'pending'",
                (user_id,),
            )
            user = self._updated_user(connection, user_id)
        self.audit(
            "account_password_changed",
            actor_id=user_id,
            target_type="user",
            target_id=user_id,
            details={"username": user["username"]},
        )
        return user

    def submit_password_reset_request(
        self, *, username: str, new_password: str
    ) -> Dict[str, Any]:
        if not self.first_admin():
            raise PermissionError("首次管理员设置尚未完成")
        normalized_username = str(username or "").strip()
        if not normalized_username:
            raise ValueError("请输入登录账号")
        password_hash = hash_password(new_password)
        now = int(time.time())
        request_id = uuid.uuid4().hex
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            user = connection.execute(
                "SELECT * FROM users WHERE username = ? COLLATE NOCASE",
                (normalized_username,),
            ).fetchone()
            if not user:
                raise ValueError("账号不存在")
            if user["status"] != "active":
                raise ValueError("该账号已停用，请联系管理员")
            if user["role"] == "guest":
                raise ValueError("游客账号不支持找回密码")
            if user["role"] == "admin":
                active_admins = int(
                    connection.execute(
                        "SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active'"
                    ).fetchone()[0]
                )
                if active_admins <= 1:
                    raise ValueError(
                        "唯一管理员账号无法在线审批，请在主机上使用账号管理工具重置密码"
                    )
            existing = connection.execute(
                "SELECT * FROM password_reset_requests WHERE user_id = ?",
                (user["id"],),
            ).fetchone()
            if existing:
                request_id = existing["id"]
                connection.execute(
                    """
                    UPDATE password_reset_requests
                    SET username = ?, display_name = ?, password_hash = ?,
                        status = 'pending', requested_at = ?,
                        reviewed_at = NULL, reviewed_by = NULL
                    WHERE id = ?
                    """,
                    (
                        user["username"],
                        user["display_name"],
                        password_hash,
                        now,
                        request_id,
                    ),
                )
            else:
                connection.execute(
                    """
                    INSERT INTO password_reset_requests
                        (id, user_id, username, display_name, password_hash,
                         status, requested_at, reviewed_at, reviewed_by)
                    VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)
                    """,
                    (
                        request_id,
                        user["id"],
                        user["username"],
                        user["display_name"],
                        password_hash,
                        now,
                    ),
                )
            row = connection.execute(
                "SELECT * FROM password_reset_requests WHERE id = ?",
                (request_id,),
            ).fetchone()
        reset_request = self.public_password_reset_request(row)
        self.audit(
            "password_reset_request_submitted",
            actor_id="anonymous",
            target_type="password_reset_request",
            target_id=reset_request["id"],
            details={"username": reset_request["username"]},
        )
        return reset_request

    def list_password_reset_requests(self) -> list[Dict[str, Any]]:
        with self._connect() as connection:
            rows = connection.execute(
                """
                SELECT * FROM password_reset_requests
                WHERE status IN ('pending', 'rejected')
                ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,
                         requested_at, username
                """
            ).fetchall()
        return [self.public_password_reset_request(row) for row in rows]

    def approve_password_reset_request(
        self, request_id: str, actor_id: str
    ) -> Dict[str, Any]:
        now = int(time.time())
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(
                "SELECT * FROM password_reset_requests WHERE id = ?",
                (request_id,),
            ).fetchone()
            if not row:
                raise ValueError("密码重置申请不存在")
            if row["status"] != "pending":
                raise ValueError("该密码重置申请已处理")
            user = connection.execute(
                "SELECT * FROM users WHERE id = ?", (row["user_id"],)
            ).fetchone()
            if not user:
                raise ValueError("账号不存在")
            if user["status"] != "active":
                raise ValueError("该账号已停用，无法批准密码重置")
            connection.execute(
                "UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?",
                (row["password_hash"], now, user["id"]),
            )
            connection.execute(
                "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
                (now, user["id"]),
            )
            connection.execute(
                """
                UPDATE password_reset_requests
                SET status = 'approved', reviewed_at = ?, reviewed_by = ?
                WHERE id = ?
                """,
                (now, actor_id, request_id),
            )
            updated_row = connection.execute(
                "SELECT * FROM password_reset_requests WHERE id = ?",
                (request_id,),
            ).fetchone()
            updated_user = self._updated_user(connection, user["id"])
        reset_request = self.public_password_reset_request(updated_row)
        self.audit(
            "password_reset_request_approved",
            actor_id=actor_id,
            target_type="user",
            target_id=updated_user["id"],
            details={"username": updated_user["username"], "request_id": request_id},
        )
        return {"request": reset_request, "user": updated_user}

    def reject_password_reset_request(
        self, request_id: str, actor_id: str
    ) -> Dict[str, Any]:
        now = int(time.time())
        with self._connect() as connection:
            cursor = connection.execute(
                """
                UPDATE password_reset_requests
                SET status = 'rejected', reviewed_at = ?, reviewed_by = ?
                WHERE id = ? AND status = 'pending'
                """,
                (now, actor_id, request_id),
            )
            if not cursor.rowcount:
                row = connection.execute(
                    "SELECT status FROM password_reset_requests WHERE id = ?",
                    (request_id,),
                ).fetchone()
                if not row:
                    raise ValueError("密码重置申请不存在")
                raise ValueError("该密码重置申请已处理")
            row = connection.execute(
                "SELECT * FROM password_reset_requests WHERE id = ?",
                (request_id,),
            ).fetchone()
        reset_request = self.public_password_reset_request(row)
        self.audit(
            "password_reset_request_rejected",
            actor_id=actor_id,
            target_type="password_reset_request",
            target_id=request_id,
            details={"username": reset_request["username"]},
        )
        return reset_request

    @staticmethod
    def _token_hash(token: str) -> str:
        return hashlib.sha256(token.encode("utf-8")).hexdigest()

    def create_session(self, user_id: str) -> str:
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        with self._connect() as connection:
            connection.execute(
                """
                INSERT INTO sessions
                    (token_hash, user_id, created_at, last_seen_at, expires_at, revoked_at)
                VALUES (?, ?, ?, ?, ?, NULL)
                """,
                (
                    self._token_hash(token),
                    user_id,
                    now,
                    now,
                    now + self.session_ttl_seconds,
                ),
            )
        return token

    def user_for_session(self, token: str) -> Optional[Dict[str, Any]]:
        if not token:
            return None
        now = int(time.time())
        token_hash = self._token_hash(token)
        with self._cache_lock:
            signature = self._ensure_cache_fresh_locked()
            cached = self._session_cache.get(token_hash)
        if cached is not None:
            cached_user, expires_at, last_seen_at = cached
            if cached_user is None:
                return None
            if expires_at > now:
                if now - last_seen_at >= SESSION_LAST_SEEN_UPDATE_INTERVAL_SECONDS:
                    stale_signature = False
                    updated = 0
                    with self._connect(invalidate_cache=False) as write_conn:
                        write_conn.execute("BEGIN IMMEDIATE")
                        if self._current_cache_signature() != signature:
                            stale_signature = True
                        else:
                            cursor = write_conn.execute(
                                """
                                UPDATE sessions
                                SET last_seen_at = ?
                                WHERE token_hash = ?
                                  AND revoked_at IS NULL
                                  AND expires_at > ?
                                  AND EXISTS (
                                      SELECT 1 FROM users
                                      WHERE users.id = sessions.user_id
                                        AND users.status = 'active'
                                  )
                                """,
                                (now, token_hash, now),
                            )
                            updated = cursor.rowcount
                    if stale_signature:
                        self._invalidate_caches()
                        with self._cache_lock:
                            signature = self._ensure_cache_fresh_locked()
                    elif updated <= 0:
                        self._invalidate_caches()
                        return None
                    else:
                        new_signature = self._current_cache_signature()
                        with self._cache_lock:
                            if self._cache_signature == signature:
                                self._cache_signature = new_signature
                                self._cache_loaded_at = time.monotonic()
                                self._session_cache[token_hash] = (cached_user, expires_at, now)
                        return dict(cached_user)
                else:
                    return dict(cached_user)
        with self._connect(read_only=True) as connection:
            row = connection.execute(
                """
                SELECT users.*, sessions.expires_at AS session_expires_at,
                       sessions.last_seen_at AS session_last_seen_at
                FROM sessions
                JOIN users ON users.id = sessions.user_id
                WHERE sessions.token_hash = ?
                  AND sessions.revoked_at IS NULL
                  AND sessions.expires_at > ?
                  AND users.status = 'active'
                """,
                (token_hash, now),
            ).fetchone()
        if not row:
            with self._cache_lock:
                if self._current_cache_signature() == signature:
                    if len(self._session_cache) >= _AUTH_CACHE_MAX_ENTRIES:
                        self._session_cache.clear()
                    self._cache_signature = signature
                    self._cache_loaded_at = time.monotonic()
                    self._session_cache[token_hash] = (None, 0, 0)
            return None
        public = self.public_user(row)
        expires_at = int(row["session_expires_at"] or 0)
        last_seen_at = int(row["session_last_seen_at"] or 0)
        cacheable = True
        if now - last_seen_at >= SESSION_LAST_SEEN_UPDATE_INTERVAL_SECONDS:
            stale_signature = False
            updated = 0
            with self._connect(invalidate_cache=False) as write_conn:
                write_conn.execute("BEGIN IMMEDIATE")
                if self._current_cache_signature() != signature:
                    stale_signature = True
                else:
                    cursor = write_conn.execute(
                        """
                        UPDATE sessions
                        SET last_seen_at = ?
                        WHERE token_hash = ?
                          AND revoked_at IS NULL
                          AND expires_at > ?
                          AND EXISTS (
                              SELECT 1 FROM users
                              WHERE users.id = sessions.user_id
                                AND users.status = 'active'
                          )
                        """,
                        (now, token_hash, now),
                    )
                    updated = cursor.rowcount
            if stale_signature:
                self._invalidate_caches()
                cacheable = False
            elif updated <= 0:
                self._invalidate_caches()
                return None
            else:
                last_seen_at = now
                signature = self._current_cache_signature()
        if cacheable:
            with self._cache_lock:
                if self._current_cache_signature() == signature:
                    if len(self._session_cache) >= _AUTH_CACHE_MAX_ENTRIES:
                        self._session_cache.clear()
                    self._cache_signature = signature
                    self._cache_loaded_at = time.monotonic()
                    self._session_cache[token_hash] = (public, expires_at, last_seen_at)
        return dict(public)

    def revoke_session(self, token: str) -> None:
        if not token:
            return
        with self._connect() as connection:
            connection.execute(
                "UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
                (int(time.time()), self._token_hash(token)),
            )

    def revoke_all_sessions(self) -> int:
        """Invalidate every browser identity belonging to this Workspace."""

        with self._connect() as connection:
            cursor = connection.execute(
                "UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL",
                (int(time.time()),),
            )
            return max(0, int(cursor.rowcount or 0))

    @staticmethod
    def _public_share(row: sqlite3.Row) -> Dict[str, Any]:
        return {
            "workspace_id": row["workspace_id"],
            "canvas_id": row["canvas_id"],
            "token_hash": row["token_hash"],
            "created_by": row["created_by"],
            "created_at": row["created_at"],
            "revoked_at": row["revoked_at"],
            "active": row["revoked_at"] is None,
        }

    def replace_canvas_share(
        self,
        workspace_id: str,
        canvas_id: str,
        actor_id: str,
    ) -> Dict[str, Any]:
        workspace_id = str(workspace_id or "").strip()
        canvas_id = str(canvas_id or "").strip()
        if not workspace_id or not canvas_id:
            raise ValueError("workspace_id and canvas_id must not be empty")
        token = secrets.token_urlsafe(32)
        token_hash = self._token_hash(token)
        now = int(time.time())
        with self._connect() as connection:
            had_active_share = bool(
                connection.execute(
                    """
                    SELECT 1 FROM canvas_shares
                    WHERE workspace_id = ? AND canvas_id = ?
                      AND revoked_at IS NULL
                    LIMIT 1
                    """,
                    (workspace_id, canvas_id),
                ).fetchone()
            )
            connection.execute(
                """
                UPDATE canvas_shares
                SET revoked_at = ?, revoked_by = ?
                WHERE workspace_id = ? AND canvas_id = ? AND revoked_at IS NULL
                """,
                (now, actor_id, workspace_id, canvas_id),
            )
            connection.execute(
                """
                INSERT INTO canvas_shares
                    (token_hash, workspace_id, canvas_id, created_by,
                     created_at, revoked_at, revoked_by)
                VALUES (?, ?, ?, ?, ?, NULL, NULL)
                """,
                (token_hash, workspace_id, canvas_id, actor_id, now),
            )
        self.audit(
            "share_regenerated" if had_active_share else "share_created",
            actor_id=actor_id,
            target_type="canvas",
            target_id=canvas_id,
            workspace_id=workspace_id,
        )
        return {
            "token": token,
            "token_hash": token_hash,
            "workspace_id": workspace_id,
            "canvas_id": canvas_id,
            "created_by": actor_id,
            "created_at": now,
            "active": True,
        }

    def resolve_canvas_share(
        self,
        token: str,
        workspace_id: str,
    ) -> Optional[Dict[str, Any]]:
        if not token or not workspace_id:
            return None
        with self._connect() as connection:
            row = connection.execute(
                """
                SELECT * FROM canvas_shares
                WHERE token_hash = ? AND workspace_id = ?
                  AND revoked_at IS NULL
                """,
                (self._token_hash(token), str(workspace_id)),
            ).fetchone()
        return self._public_share(row) if row else None

    def canvas_share_status(
        self,
        workspace_id: str,
        canvas_id: str,
    ) -> Dict[str, Any]:
        with self._connect() as connection:
            row = connection.execute(
                """
                SELECT * FROM canvas_shares
                WHERE workspace_id = ? AND canvas_id = ?
                ORDER BY created_at DESC, rowid DESC
                LIMIT 1
                """,
                (str(workspace_id), canvas_id),
            ).fetchone()
        if not row:
            return {
                "workspace_id": str(workspace_id),
                "canvas_id": canvas_id,
                "active": False,
            }
        return self._public_share(row)

    def revoke_canvas_share(
        self,
        workspace_id: str,
        canvas_id: str,
        actor_id: str,
    ) -> bool:
        now = int(time.time())
        with self._connect() as connection:
            cursor = connection.execute(
                """
                UPDATE canvas_shares
                SET revoked_at = ?, revoked_by = ?
                WHERE workspace_id = ? AND canvas_id = ? AND revoked_at IS NULL
                """,
                (now, actor_id, str(workspace_id), canvas_id),
            )
        changed = bool(cursor.rowcount)
        if changed:
            self.audit(
                "share_revoked",
                actor_id=actor_id,
                target_type="canvas",
                target_id=canvas_id,
                workspace_id=str(workspace_id),
            )
        return changed


def _set_session_cookie(response: Response, auth: AuthSystem, token: str) -> None:
    response.set_cookie(
        SESSION_COOKIE,
        token,
        httponly=True,
        secure=auth.secure_cookies,
        samesite="lax",
        max_age=auth.session_ttl_seconds,
        path="/",
    )


def _local_client(request: Request) -> bool:
    host = str(request.client.host if request.client else "").strip().lower()
    if host in {"localhost", "testclient"}:
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def install_auth_routes(
    app: FastAPI,
    auth: AuthSystem,
    *,
    before_delete: Optional[
        Callable[[Dict[str, Any], Dict[str, Any]], None]
    ] = None,
    initial_setup_configurator: Optional[
        Callable[[str], Dict[str, Any]]
    ] = None,
    initial_directory_picker: Optional[Callable[[], str]] = None,
    initial_directory_preparer: Optional[Callable[[str], str]] = None,
    initial_setup_status_provider: Optional[
        Callable[[], Dict[str, Any]]
    ] = None,
    initial_workspace_inspector: Optional[
        Callable[[str], Dict[str, Any]]
    ] = None,
    initial_workspace_opener: Optional[
        Callable[[str], Dict[str, Any]]
    ] = None,
    user_enricher: Optional[
        Callable[[Dict[str, Any]], Dict[str, Any]]
    ] = None,
    onboarding_enabled: bool = False,
    avatar_change_handler: Optional[
        Callable[[Dict[str, Any]], Any]
    ] = None,
) -> None:
    failed_logins: Dict[str, list[float]] = {}
    failed_password_changes: Dict[str, list[float]] = {}
    reset_request_attempts: Dict[str, list[float]] = {}

    def clear_failed_logins_for_username(username_value: str) -> None:
        suffix = f":{str(username_value or '').strip().lower()}"
        for key in [item for item in failed_logins if item.endswith(suffix)]:
            failed_logins.pop(key, None)

    def setup_error(status_code: int, reason: str, detail: str) -> JSONResponse:
        """Keep setup diagnostics compatible while exposing a stable UI code."""

        return JSONResponse(
            status_code=status_code,
            content={"detail": detail, "reason": reason},
        )

    def public_session_user(user: Dict[str, Any]) -> Dict[str, Any]:
        return user_enricher(user) if user_enricher is not None else user

    @app.get("/api/setup/status")
    async def initial_setup_status(request: Request):
        status = {"required": auth.needs_initial_setup()}
        if initial_setup_status_provider is not None:
            try:
                extra = initial_setup_status_provider()
                if isinstance(extra, dict):
                    status.update(extra)
            except (OSError, RuntimeError, ValueError):
                pass
        if not _local_client(request) or _cross_site_write(request, "POST"):
            status.pop("configured_workspace_directory", None)
            status.pop("workspace_error", None)
        return status

    @app.post("/api/setup")
    async def initial_setup(
        payload: InitialSetupRequest,
        request: Request,
        response: Response,
    ):
        if not _local_client(request):
            return setup_error(
                403,
                "local_client_required",
                "只能在运行 Reroll 的电脑上设置工作区",
            )
        if _cross_site_write(request, "POST"):
            return setup_error(403, "cross_site_rejected", "已拒绝跨站初始化请求")
        if not auth.needs_initial_setup():
            return setup_error(409, "setup_already_complete", "初始化已经完成")
        username = payload.username.strip()
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{2,31}", username):
            return setup_error(
                400,
                "invalid_username",
                "账号需为 3-32 位英文字母、数字或 _.-，且必须以字母或数字开头",
            )
        if len(payload.password) < 8:
            return setup_error(400, "password_too_short", "密码至少需要 8 个字符")
        if initial_setup_configurator is None:
            return setup_error(
                503,
                "workspace_setup_unavailable",
                "工作区目录初始化不可用",
            )
        def configure_and_create_admin():
            instance = getattr(auth, "instance_state", None)
            with instance.initial_setup_guard() if instance else nullcontext():
                if not auth.needs_initial_setup():
                    raise WorkspaceStorageError("初始化已经完成", code="setup_already_complete")
                workspace = initial_setup_configurator(payload.selected_workspace_directory())
                user = auth.create_initial_admin(
                    username=username,
                    password=payload.password,
                    display_name=payload.display_name,
                    start_onboarding=onboarding_enabled,
                )
                return workspace, user, auth.create_session(user["id"])

        try:
            workspace, user, token = await run_in_threadpool(configure_and_create_admin)
        except WorkspaceStorageError as exc:
            return setup_error(409, exc.code or "workspace_setup_failed", str(exc))
        except (OSError, RuntimeError, ValueError) as exc:
            return setup_error(409, "workspace_setup_failed", str(exc))
        _set_session_cookie(response, auth, token)
        return {"user": public_session_user(user), "workspace": workspace}

    @app.post("/api/setup/select-directory")
    async def select_initial_setup_directory(request: Request):
        if not _local_client(request):
            return setup_error(
                403,
                "local_client_required",
                "只能在运行 Reroll 的电脑上选择工作区目录",
            )
        if _cross_site_write(request, "POST"):
            return setup_error(403, "cross_site_rejected", "已拒绝跨站目录选择请求")
        if not auth.needs_initial_setup():
            return setup_error(409, "setup_already_complete", "初始化已经完成")
        if initial_directory_picker is None:
            return setup_error(
                501,
                "directory_picker_unavailable",
                "当前系统不支持目录选择器",
            )
        try:
            selected = str(initial_directory_picker() or "").strip()
        except (OSError, RuntimeError, ValueError) as exc:
            return setup_error(500, "directory_picker_failed", str(exc))
        if not selected:
            return setup_error(400, "directory_required", "未选择目录")
        return {"workspace_directory": selected}

    @app.post("/api/setup/prepare-directory")
    async def prepare_initial_directory(payload: WorkspaceSelectionRequest, request: Request):
        if not _local_client(request):
            return setup_error(403, "local_client_required", "只能在本机创建目录")
        if _cross_site_write(request, "POST"):
            return setup_error(403, "cross_site_rejected", "已拒绝跨站目录创建请求")
        if not auth.needs_initial_setup():
            return setup_error(409, "setup_already_complete", "初始化已经完成")
        if initial_directory_preparer is None:
            return setup_error(503, "workspace_setup_unavailable", "目录创建不可用")
        try:
            directory = initial_directory_preparer(payload.workspace_directory)
        except (OSError, RuntimeError, ValueError):
            return setup_error(409, "workspace_directory_unavailable", "无法创建目录，请检查位置和权限")
        return {"workspace_directory": directory}

    @app.post("/api/setup/inspect-workspace")
    async def inspect_initial_workspace(
        payload: WorkspaceSelectionRequest,
        request: Request,
    ):
        if not _local_client(request):
            return setup_error(
                403,
                "local_client_required",
                "只能在运行 Reroll 的电脑上检查工作区目录",
            )
        if _cross_site_write(request, "POST"):
            return setup_error(403, "cross_site_rejected", "已拒绝跨站工作区检查请求")
        if not auth.needs_initial_setup():
            return setup_error(409, "setup_already_complete", "初始化已经完成")
        if initial_workspace_inspector is None:
            return setup_error(
                503,
                "workspace_inspection_unavailable",
                "工作区目录检查不可用",
            )
        directory = payload.workspace_directory.strip()
        if not directory:
            return setup_error(400, "directory_required", "请选择工作区目录")
        try:
            result = await run_in_threadpool(initial_workspace_inspector, directory)
        except (OSError, RuntimeError, ValueError) as exc:
            return setup_error(409, "workspace_inspection_failed", str(exc))
        return result

    @app.post("/api/setup/open-workspace")
    async def open_initial_workspace(
        payload: WorkspaceSelectionRequest,
        request: Request,
    ):
        if not _local_client(request):
            return setup_error(
                403,
                "local_client_required",
                "只能在运行 Reroll 的电脑上打开工作区",
            )
        if _cross_site_write(request, "POST"):
            return setup_error(403, "cross_site_rejected", "已拒绝跨站工作区打开请求")
        if not auth.needs_initial_setup():
            return setup_error(409, "setup_already_complete", "初始化已经完成")
        if initial_workspace_opener is None:
            return setup_error(
                503,
                "workspace_open_unavailable",
                "打开已有工作区暂不可用",
            )
        directory = payload.workspace_directory.strip()
        if not directory:
            return setup_error(400, "directory_required", "请选择工作区目录")
        try:
            result = await run_in_threadpool(initial_workspace_opener, directory)
        except WorkspaceStorageError as exc:
            return setup_error(409, exc.code or "workspace_open_failed", str(exc))
        except (OSError, RuntimeError, ValueError) as exc:
            return setup_error(409, "workspace_open_failed", str(exc))
        return result

    @app.post("/api/auth/register", status_code=202)
    async def register(payload: RegisterRequest, request: Request):
        if _cross_site_write(request, "POST"):
            raise HTTPException(status_code=403, detail="已拒绝跨站注册请求")
        username = payload.username.strip()
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{2,31}", username):
            raise HTTPException(
                status_code=400,
                detail="账号需为 3-32 位英文字母、数字或 _.-，且必须以字母或数字开头",
            )
        if len(payload.password) < 8:
            raise HTTPException(status_code=400, detail="密码至少需要 8 个字符")
        try:
            application = auth.submit_registration(
                username=username,
                password=payload.password,
                display_name=payload.display_name,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"application": application}

    @app.get("/api/auth/registration")
    async def registration_status():
        return auth.registration_status()

    @app.post("/api/auth/password-reset-requests", status_code=202)
    async def request_password_reset(
        payload: PasswordResetRequestPayload, request: Request
    ):
        if _cross_site_write(request, "POST"):
            raise HTTPException(status_code=403, detail="已拒绝跨站密码重置申请")
        username = payload.username.strip()
        if not username:
            raise HTTPException(status_code=400, detail="请输入登录账号")
        if len(payload.new_password) < 8:
            raise HTTPException(status_code=400, detail="密码至少需要 8 个字符")
        now = time.monotonic()
        remote = request.client.host if request.client else "local"
        rate_key = f"{remote}:{username.lower()}"
        attempts = [
            stamp
            for stamp in reset_request_attempts.get(rate_key, [])
            if now - stamp < 300
        ]
        reset_request_attempts[rate_key] = attempts
        if len(attempts) >= 5:
            retry_after = max(1, int(300 - (now - attempts[0])))
            raise HTTPException(
                status_code=429,
                detail="密码重置申请过于频繁，请稍后再试",
                headers={"Retry-After": str(retry_after)},
            )
        attempts.append(now)
        try:
            reset_request = auth.submit_password_reset_request(
                username=username,
                new_password=payload.new_password,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"request": reset_request}

    @app.post("/api/auth/password")
    async def change_current_password(
        payload: ChangePasswordRequest, request: Request, response: Response
    ):
        if _cross_site_write(request, "POST"):
            raise HTTPException(status_code=403, detail="已拒绝跨站密码修改请求")
        user = getattr(request.state, "user", None) or auth.user_for_session(
            request.cookies.get(SESSION_COOKIE, "")
        )
        if not user:
            raise HTTPException(status_code=401, detail="未登录或登录已失效")
        if user.get("role") == "guest":
            raise HTTPException(status_code=403, detail="当前账号不支持修改密码")
        if len(payload.new_password) < 8:
            raise HTTPException(status_code=400, detail="密码至少需要 8 个字符")
        now = time.monotonic()
        remote = request.client.host if request.client else "local"
        rate_key = f"{remote}:{user['id']}"
        failures = [
            stamp
            for stamp in failed_password_changes.get(rate_key, [])
            if now - stamp < 300
        ]
        failed_password_changes[rate_key] = failures
        if len(failures) >= 5:
            retry_after = max(1, int(300 - (now - failures[0])))
            raise HTTPException(
                status_code=429,
                detail="密码验证失败次数过多，请稍后再试",
                headers={"Retry-After": str(retry_after)},
            )
        try:
            updated = auth.change_password(
                user["id"],
                payload.current_password,
                payload.new_password,
            )
        except PermissionError as exc:
            failures.append(now)
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        failed_password_changes.pop(rate_key, None)
        clear_failed_logins_for_username(updated["username"])
        token = auth.create_session(updated["id"])
        _set_session_cookie(response, auth, token)
        return {"ok": True, "user": public_session_user(updated)}

    @app.post("/api/auth/login")
    async def login(payload: LoginRequest, request: Request, response: Response):
        now = time.monotonic()
        remote = request.client.host if request.client else "local"
        rate_key = f"{remote}:{payload.username.strip().lower()}"
        failures = [stamp for stamp in failed_logins.get(rate_key, []) if now - stamp < 300]
        failed_logins[rate_key] = failures
        if len(failures) >= 5:
            retry_after = max(1, int(300 - (now - failures[0])))
            auth.audit(
                "login_failed",
                actor_id="anonymous",
                target_type="username",
                target_id=payload.username.strip().lower(),
                result="rate_limited",
                details={"remote": remote},
            )
            raise HTTPException(
                status_code=429,
                detail="登录失败次数过多，请稍后再试",
                headers={"Retry-After": str(retry_after)},
            )
        user = auth.authenticate(payload.username, payload.password)
        if not user:
            failures.append(now)
            auth.audit(
                "login_failed",
                actor_id="anonymous",
                target_type="username",
                target_id=payload.username.strip().lower(),
                result="denied",
                details={"remote": remote},
            )
            raise HTTPException(status_code=401, detail="用户名或密码错误")
        failed_logins.pop(rate_key, None)
        token = auth.create_session(user["id"])
        auth.audit(
            "login_succeeded",
            actor_id=user["id"],
            target_type="session",
            details={"remote": remote},
        )
        _set_session_cookie(response, auth, token)
        return {"user": public_session_user(user)}

    @app.post("/api/auth/logout")
    async def logout(request: Request, response: Response):
        session_token = request.cookies.get(SESSION_COOKIE, "")
        user = auth.user_for_session(session_token)
        auth.revoke_session(session_token)
        auth.audit(
            "logout",
            actor_id=(user or {}).get("id") or "anonymous",
            target_type="session",
        )
        response.delete_cookie(SESSION_COOKIE, path="/")
        return {"ok": True}

    @app.get("/api/auth/me")
    async def me(request: Request):
        user = auth.user_for_session(request.cookies.get(SESSION_COOKIE, ""))
        if not user:
            raise HTTPException(status_code=401, detail="未登录或登录已失效")
        return {"user": public_session_user(user)}

    @app.post("/api/auth/avatar/random")
    async def randomize_current_avatar(request: Request):
        if _cross_site_write(request, "POST"):
            raise HTTPException(status_code=403, detail="已拒绝跨站头像修改请求")
        user = getattr(request.state, "user", None) or auth.user_for_session(
            request.cookies.get(SESSION_COOKIE, "")
        )
        if not user:
            raise HTTPException(status_code=401, detail="未登录或登录已失效")
        try:
            updated = auth.randomize_avatar_asset(user["id"])
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        if avatar_change_handler is not None:
            result = avatar_change_handler(updated)
            if inspect.isawaitable(result):
                await result
        return {"user": public_session_user(updated)}

    def admin_from_request(request: Request) -> Dict[str, Any]:
        user = getattr(request.state, "user", None)
        if not user:
            raise HTTPException(status_code=401, detail="未登录或登录已失效")
        if user.get("role") != "admin":
            raise HTTPException(status_code=403, detail="仅管理员可以管理账号")
        return user

    @app.get("/api/admin/accounts")
    async def admin_accounts(request: Request):
        admin_from_request(request)
        return {
            "users": [public_session_user(user) for user in auth.list_users()],
            "applications": auth.list_applications(),
            "password_reset_requests": auth.list_password_reset_requests(),
            "registration": auth.registration_status(),
        }

    @app.post("/api/admin/password-reset-requests/{request_id}/approve")
    async def approve_password_reset_request(request_id: str, request: Request):
        actor = admin_from_request(request)
        try:
            outcome = auth.approve_password_reset_request(request_id, actor["id"])
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        clear_failed_logins_for_username(outcome["user"]["username"])
        return {
            "request": outcome["request"],
            "user": public_session_user(outcome["user"]),
        }

    @app.post("/api/admin/password-reset-requests/{request_id}/reject")
    async def reject_password_reset_request(request_id: str, request: Request):
        actor = admin_from_request(request)
        try:
            reset_request = auth.reject_password_reset_request(request_id, actor["id"])
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"request": reset_request}

    @app.post("/api/admin/account-applications/{application_id}/approve")
    async def approve_account_application(application_id: str, request: Request):
        actor = admin_from_request(request)
        try:
            user = auth.approve_application(application_id, actor["id"])
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"user": user}

    @app.post("/api/admin/account-applications/{application_id}/reject")
    async def reject_account_application(application_id: str, request: Request):
        actor = admin_from_request(request)
        try:
            application = auth.reject_application(application_id, actor["id"])
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"application": application}

    @app.post("/api/admin/accounts/{user_id}/reset-password")
    async def reset_account_password(user_id: str, request: Request):
        actor = admin_from_request(request)
        alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
        temporary_password = "".join(secrets.choice(alphabet) for _ in range(18))
        try:
            user = auth.reset_password(
                user_id, temporary_password, actor_id=actor["id"]
            )
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        clear_failed_logins_for_username(user["username"])
        return {"user": user, "temporary_password": temporary_password}

    @app.delete("/api/admin/accounts/{user_id}")
    async def delete_account(user_id: str, request: Request):
        actor = admin_from_request(request)
        if user_id == actor["id"]:
            raise HTTPException(
                status_code=409, detail="不能删除当前登录的管理员账号"
            )
        target = auth.get_user(user_id)
        if not target:
            raise HTTPException(status_code=404, detail="账号不存在")
        try:
            if before_delete:
                before_delete(target, actor)
            auth.delete_user(user_id, actor_id=actor["id"])
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"ok": True}


def current_user() -> Optional[Dict[str, Any]]:
    user = _CURRENT_USER.get()
    return dict(user) if user else None


@contextmanager
def background_actor(user: Dict[str, Any]):
    """Scope a freshly resolved account to a device-owned background command."""
    if not user or user.get("status", "active") != "active" or user.get("role") not in {"admin", "designer"}:
        raise HTTPException(status_code=403, detail={"code": "local_generation_permission_lost"})
    token = _CURRENT_USER.set(dict(user))
    try:
        yield
    finally:
        _CURRENT_USER.reset(token)


def require_current_user(*roles: str) -> Dict[str, Any]:
    user = current_user()
    if not user:
        raise HTTPException(status_code=401, detail="未登录或登录已失效")
    if roles and user.get("role") not in set(roles):
        raise HTTPException(status_code=403, detail="当前账号无权执行此操作")
    return user


def _is_public_path(path: str, method: str) -> bool:
    if method == "OPTIONS":
        return True
    if path in PUBLIC_EXACT_PATHS:
        return True
    return any(path.startswith(prefix) for prefix in PUBLIC_PREFIXES)


def _is_admin_only(path: str, method: str) -> bool:
    if path in ADMIN_ONLY_HTML:
        return True
    if any(path.startswith(prefix) for prefix in ADMIN_ONLY_PREFIXES):
        return True
    return False


def _cross_site_write(request: Request, method: str) -> bool:
    if method not in {"POST", "PUT", "PATCH", "DELETE"}:
        return False
    if request.headers.get("sec-fetch-site", "").strip().lower() == "cross-site":
        return True
    origin = request.headers.get("origin", "").strip().rstrip("/")
    if not origin:
        # Native/local clients may omit Origin; browsers include it on cross-site
        # credentialed writes, additionally covered by Sec-Fetch-Site above.
        return False
    same_origin = f"{request.url.scheme}://{request.url.netloc}".rstrip("/")
    configured = {
        item.strip().rstrip("/")
        for item in os.getenv("INFINITE_CANVAS_ALLOWED_ORIGINS", "").split(",")
        if item.strip()
    }
    return origin != same_origin and origin not in configured


def install_access_control(
    app: FastAPI,
    auth: AuthSystem,
    *,
    user_enricher: Optional[
        Callable[[Dict[str, Any]], Dict[str, Any]]
    ] = None,
) -> None:
    """Install default-deny session and coarse role enforcement.

    Resource-level canvas/share checks remain in their route handlers. This
    middleware establishes the outer boundary for every existing legacy route.
    """
    from .agent_installer import PUBLIC_DOWNLOADS

    @app.middleware("http")
    async def account_access_control(request: Request, call_next):
        path = request.url.path
        method = request.method.upper()
        if (method == "OPTIONS" or method == "GET" and path in PUBLIC_DOWNLOADS
                or any(path.startswith(prefix) for prefix in PUBLIC_PREFIXES)):
            return await call_next(request)
        if auth.needs_initial_setup():
            setup_path = path in {
                "/setup",
                "/api/setup",
                "/api/setup/status",
                "/api/setup/select-directory",
                "/api/setup/prepare-directory",
                "/api/setup/inspect-workspace",
                "/api/setup/open-workspace",
            }
            static_path = any(path.startswith(prefix) for prefix in PUBLIC_PREFIXES)
            if not setup_path and not static_path and method != "OPTIONS":
                if path.startswith("/api/") or method not in {"GET", "HEAD"}:
                    return JSONResponse(
                        status_code=428,
                        content={"detail": "请先完成首次运行设置"},
                    )
                return RedirectResponse(url="/setup", status_code=303)
        bootstrap_write = method == 'POST' and path == '/api/agent/bootstrap/redeem'
        if bootstrap_write or path.startswith('/api/agent/v1/'):
            agent_identity = getattr(request.app.state, 'agent_identity', None)
            identity = agent_identity() if agent_identity else {}
            for field, header in (('service_id', 'x-reroll-service'), ('workspace_id', 'x-reroll-workspace')):
                expected = request.headers.get(header)
                if (bootstrap_write and not expected) or (expected is not None and expected != identity.get(field)):
                    return JSONResponse(status_code=409, content={'code': 'target_changed'},
                                        headers={'Cache-Control': 'no-store'})
        if bootstrap_write:
            if _cross_site_write(request, method):
                return JSONResponse(status_code=403, content={'code': 'forbidden'})
            return await call_next(request)
        if _is_public_path(path, method):
            return await call_next(request)

        if path.startswith("/api/agent/v1/"):
            try:
                authorization = request.headers.get("authorization", "")
                bearer = authorization[7:] if authorization.startswith("Bearer ") else ""
                user, agent_token = auth.authenticate_agent(
                    bearer, request.client.host if request.client else "", workspace_id=identity.get('workspace_id', ''),
                )
                if user_enricher is not None:
                    user = user_enricher(user)
                request.state.user = user
                request.state.agent_token = agent_token
                context_token = _CURRENT_USER.set(user)
                try:
                    return await call_next(request)
                finally:
                    _CURRENT_USER.reset(context_token)
            except PermissionError as error:
                code = str(error)
                return JSONResponse(status_code=401 if code == "unauthorized" else 403,
                                    content={"code": code, "message": code.replace("_", " "), "details": {}})
        # Bearer credentials never establish a browser session, even with cookies.
        if request.headers.get("authorization", "").startswith("Bearer "):
            return JSONResponse(status_code=401, content={"detail": "unauthorized"})
        user = auth.user_for_session(request.cookies.get(SESSION_COOKIE, ""))
        if not user:
            if path.startswith("/api/") or method not in {"GET", "HEAD"}:
                return JSONResponse(
                    status_code=401, content={"detail": "未登录或登录已失效"}
                )
            return RedirectResponse(url="/login", status_code=303)

        if user_enricher is not None:
            user = user_enricher(user)

        request.state.user = user
        token = _CURRENT_USER.set(user)
        try:
            if _cross_site_write(request, method):
                return JSONResponse(
                    status_code=403, content={"detail": "已拒绝跨站写入请求"}
                )
            if user.get("role") == "guest":
                if path.startswith("/api/"):
                    return JSONResponse(
                        status_code=403, content={"detail": "当前账号无权访问工作台资源"}
                    )
                return RedirectResponse(url="/login?reason=no-access", status_code=303)
            if path in {"/", "/static/index.html", "/static/canvas-list.html"} and user.get("role") == "admin" and auth.onboarding_status()["pending"]:
                return RedirectResponse(url="/setup", status_code=303)
            if _is_admin_only(path, method) and user.get("role") != "admin":
                if path.startswith("/api/"):
                    return JSONResponse(
                        status_code=403, content={"detail": "仅管理员可以访问此设置"}
                    )
                return RedirectResponse(url="/", status_code=303)
            return await call_next(request)
        finally:
            _CURRENT_USER.reset(token)

def auth_from_environment(
    instance_state: InstanceState | Path | str,
    *,
    workspace_directory: Path | str | None = None,
    workspace_id: str = "",
    onboarding_scope: str = "default",
) -> AuthSystem:
    """Build the global AuthSystem from the single Instance State seam."""

    secure = str(os.getenv("AUTH_COOKIE_SECURE", "")).strip().lower() in {
        "1",
        "true",
        "yes",
        "on",
    }
    state = (
        instance_state
        if isinstance(instance_state, InstanceState)
        else InstanceState(instance_state)
    )
    preparation = state.prepare_auth_database(
        workspace_directory=workspace_directory,
        workspace_id=workspace_id,
    )
    registration_enabled = str(
        os.getenv("AUTH_ALLOW_REGISTRATION", "1")
    ).strip().lower() not in {"0", "false", "no", "off"}
    try:
        max_accounts = int(os.getenv("AUTH_MAX_ACCOUNTS", "40"))
    except ValueError:
        max_accounts = 40
    auth = AuthSystem(
        preparation.database_path,
        secure_cookies=secure,
        max_accounts=max_accounts,
        registration_enabled=registration_enabled,
        secure_directory=True,
        legacy_workspace_id=workspace_id,
        onboarding_scope=onboarding_scope,
    )
    auth.instance_state = state
    auth.migration_status = preparation.migration_status
    auth.recovery_artifact = preparation.recovery_artifact
    return auth


__all__ = [
    "AuthSystem",
    "SESSION_COOKIE",
    "VALID_ROLES",
    "auth_from_environment",
    "current_user",
    "hash_password",
    "install_access_control",
    "install_auth_routes",
    "require_current_user",
    "verify_password",
]

"""Device-local Antigravity sessions. Only the official CLI handles Google sign-in."""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import time
import uuid
from collections import Counter
from datetime import datetime
from pathlib import Path

from fastapi import HTTPException

from .auth_system import current_user
from .cli_runtime import start_cli

LOCAL = "local"
_PROFILE = re.compile("[0-9a-f]{32}")
_EMAIL = re.compile(r"(?i)\bsigned in as\s+([^\s@<>]+@[^\s@<>]+\.[a-z]{2,})\b")
_NOT_SIGNED_IN = re.compile(r"(?i)\bnot (?:signed|logged) in\b")
_RESET = re.compile(r'(?i)\breset_?time["\s:=]+(\d{4}-\d\d-\d\dT[0-9:.]+(?:Z|[+-]\d\d:\d\d))')
_QUOTA = re.compile(
    r"\b(?:QUOTA_EXHAUSTED|insufficient[_ ]quota|(?:usage |generation |model |daily |weekly )?"
    r"quota (?:has been |is )?(?:exhausted|exceeded|depleted)|"
    r"(?:exhausted|exceeded|reached) (?:your |the )?(?:[\w-]+ ){0,4}quota)\b"
    r"|(?:额度|配额)(?:已)?(?:耗尽|用尽|用完|超出)", re.I,
)


class AgyQuotaExhausted(HTTPException):
    """Only a confirmed rejection may be re-submitted to another account."""

    def __init__(self, reason: str = ""):
        match = _RESET.search(reason)
        reset = 0
        if match:
            try:
                reset = datetime.fromisoformat(match[1].replace("Z", "+00:00")).timestamp()
            except (ValueError, OverflowError):
                pass
        self.reset = reset
        suffix = f" · resetTime={match[1]}" if reset else ""
        super().__init__(429, f"Antigravity CLI 额度已用尽（RESOURCE_EXHAUSTED · insufficient quota）{suffix}")


def quota_rejection(payload, text="", *, failed=False):
    """Never match instructions, echoed prompts or normal assistant output."""
    data = payload if isinstance(payload, dict) else {}
    status = str(data.get("status") or "").upper()
    if status in {"OK", "SUCCESS", "SUCCEEDED"}:
        return None
    if not failed and status not in {"ERROR", "FAILED", "FAILURE"} and not data.get("error"):
        return None
    message = " ".join(str(item or "") for item in (data.get("error"), data.get("result"), text))
    if re.search(r"\b(?:400|401|403|422|503|INVALID_ARGUMENT|PERMISSION_DENIED|UNAUTHENTICATED|"
                 r"UNAVAILABLE|rate[_ ]limit(?:ed)?|timeout|timed out|suspended|disabled)\b", message, re.I):
        return None
    if _QUOTA.search(message) or ("RESOURCE_EXHAUSTED" in message and _RESET.search(message)):
        return AgyQuotaExhausted(message)
    return None


def _mac_session_storage(home: Path) -> str:
    """Inspect agy's selected storage using metadata only. Never change sessions."""
    directory = home / ".gemini" / "antigravity-cli"
    try:
        for path in (home.parent, home, directory.parent, directory):
            info = path.lstat()
            if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
                    or info.st_mode & (0o077 if path == home else 0o022)):
                raise _error("agy_invalid_profile")
        # agy selects the unified file only when its session marker exists.
        # A keyring write can fall back to that file without switching sessions.
        legacy = "antigravity-oauth-token"
        unified = legacy + "-unified"
        marker = unified + "-session"
        found = set()
        for name in (legacy, unified, marker):
            try:
                info = (directory / name).lstat()
            except FileNotFoundError:
                continue
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1
                    or info.st_mode & 0o022):
                raise _error("agy_invalid_profile")
            if name != marker and (stat.S_IMODE(info.st_mode) != 0o600 or not info.st_size):
                raise _error("agy_invalid_profile")
            found.add(name)
        if (unified if marker in found else legacy) in found:
            return "file"
        if unified in found:
            return "unpaired_backup"
        return "native"
    except FileNotFoundError:
        return "native"
    except OSError:
        raise _error("agy_invalid_profile") from None


def profile_environment(home: Path):
    # No global HOME changes. Never let a managed subscription inherit API/ADC routing.
    env = {k: v for k, v in os.environ.items()
           if not k.upper().startswith(("AGY_", "GEMINI_", "ANTIGRAVITY_", "GOOGLE_", "CLOUDSDK_"))}
    env.update(HOME=str(home), USERPROFILE=str(home), XDG_CONFIG_HOME=str(home / ".config"),
               XDG_DATA_HOME=str(home / ".local/share"), XDG_CACHE_HOME=str(home / ".cache"))
    if os.name == "nt":
        env.update(APPDATA=str(home / "AppData/Roaming"), LOCALAPPDATA=str(home / "AppData/Local"))
    elif sys.platform == "darwin" and _mac_session_storage(home) == "file":
        env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] = "true"
    return env


def _identity(email):
    return hashlib.sha256(email.casefold().encode()).hexdigest()


def _enabled_accounts(config):
    # Account order is the saved preference, even while a login is switched off.
    return [row for row in config["accounts"] if row.get("enabled", True)]


def _error(code, status=409):
    return HTTPException(status, detail={"code": code})


class AgyAccounts:
    def __init__(self, root: Path, executable):
        self.root = root
        self.settings = root / "accounts.json"
        self.executable = executable
        self._pending = None
        self._pending_owner = ""
        self._error = ""
        self._active = Counter()
        self._cooldowns = {}
        self._lock = asyncio.Lock()

    def _home(self, key):
        if key == LOCAL:
            return None
        if not _PROFILE.fullmatch(key) or (self.root / key).is_symlink():
            raise _error("agy_invalid_profile")
        return self.root / key

    def _load(self, owner):
        if self.root.is_symlink() or self.settings.is_symlink():
            raise _error("agy_invalid_profile")
        if not self.settings.exists():
            return None
        try:
            data = json.loads(self.settings.read_text(encoding="utf-8"))
            if (not isinstance(data, dict) or not data.get("owner") or not isinstance(data.get("auto"), bool)
                    or not isinstance(data.get("accounts"), list) or not data["accounts"]):
                raise ValueError
            if data["owner"] != owner:
                raise _error("agy_owner_only", 403)
            keys, subjects = set(), set()
            for row in data["accounts"]:
                if (not isinstance(row, dict) or not isinstance(row.get("enabled", True), bool)
                        or not re.fullmatch("[0-9a-f]{64}", row["subject"]) or row["id"] in keys
                        or row["subject"] in subjects):
                    raise ValueError
                self._home(row["id"])
                keys.add(row["id"])
                subjects.add(row["subject"])
            return data
        except (OSError, ValueError, KeyError, TypeError) as exc:
            raise _error("agy_invalid_profile") from exc

    def _ensure_root(self):
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.root.is_symlink():
            raise _error("agy_invalid_profile")

    def _save(self, config):
        # No settings means the ordinary local login may be used. Preserve an explicit opt-out.
        if all(row["id"] == LOCAL and row.get("enabled", True) for row in config["accounts"]):
            self.settings.unlink(missing_ok=True)
            return
        self._ensure_root()
        temporary = self.root / f".{uuid.uuid4().hex}.tmp"
        try:
            with temporary.open("x", encoding="utf-8") as stream:
                if os.name != "nt":
                    temporary.chmod(0o600)
                json.dump(config, stream)
            os.replace(temporary, self.settings)
        finally:
            temporary.unlink(missing_ok=True)

    async def _command(self, home, *, login=False):
        exe = self.executable()
        if not exe:
            raise _error("agy_not_installed")
        if home is not None and not home.is_dir():
            raise _error("agy_invalid_profile")
        try:
            proc = await start_cli(
                exe, "login", *([] if login else ["--status"]),
                env=profile_environment(home) if home else None, cwd=home or Path.home(),
                stdin=asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL if login else asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL if login else asyncio.subprocess.PIPE,
            )
            try:
                out, err = await asyncio.wait_for(proc.communicate(), timeout=300 if login else 10)
            except (asyncio.CancelledError, asyncio.TimeoutError):
                if proc.returncode is None:
                    proc.kill()
                await proc.wait()
                raise
        except (OSError, asyncio.TimeoutError) as exc:
            raise _error("agy_login_failed" if login else "agy_status_failed") from exc
        if login:
            if proc.returncode:
                raise _error("agy_login_failed")
            return
        message = (out + err).decode("utf-8", errors="replace")
        match = _EMAIL.search(message)
        if proc.returncode == 0 and match:
            return match[1]
        if proc.returncode == 1 and _NOT_SIGNED_IN.search(message):
            return ""
        raise _error("agy_status_failed")

    async def _finish_login(self, key, config, original_email):
        home = self._home(key)
        saved = False
        try:
            await self._command(home, login=True)
            email = await self._command(home)
            if not email:
                raise _error("agy_login_failed")
            if any(row["subject"] == _identity(email) for row in config["accounts"]):
                raise _error("agy_duplicate")
            # A CLI build using the shared keyring must never masquerade as an independent session.
            if await self._command(None) != original_email:
                raise _error("agy_shared_login")
            config["accounts"].append({"id": key, "subject": _identity(email)})
            self._save(config)
            saved = True
        except HTTPException as exc:
            self._error = exc.detail["code"]
        except OSError:
            self._error = "agy_login_failed"
        finally:
            if not saved:
                shutil.rmtree(home, ignore_errors=True)

    async def cancel_login(self):
        if self._pending and not self._pending.done():
            self._pending.cancel()
            await asyncio.gather(self._pending, return_exceptions=True)

    async def _add(self, owner, config):
        self._ensure_root()
        key = uuid.uuid4().hex
        home = self._home(key)
        home.mkdir(mode=0o700)
        try:
            (home / "work").mkdir(mode=0o700)
            local = await self._command(None)
            if await self._command(home):
                raise _error("agy_shared_login")
            if not config:
                accounts = [{"id": LOCAL, "subject": _identity(local)}] if local else []
                config = {"owner": owner, "accounts": accounts, "auto": True}
            self._pending_owner = owner
            self._error = ""
            self._pending = asyncio.create_task(self._finish_login(key, config, local))
        except BaseException:
            shutil.rmtree(home, ignore_errors=True)
            raise

    async def _describe(self, row, *, listing=False):
        key = row["id"]
        # Even `login --status` can contact Keychain. Recheck identity on enable.
        if listing and sys.platform == "darwin" and not row.get("enabled", True):
            return {"id": key, "state": "disabled", "enabled": False, "email": "",
                    "until": {}, "busy": bool(self._active[key])}
        notice = False
        try:
            home = self._home(key)
            if listing and home and sys.platform == "darwin":
                notice = _mac_session_storage(home) == "unpaired_backup"
            email = await self._command(home)
            matches = email and (not row.get("subject") or _identity(email) == row["subject"])
            state = "ready" if matches else ("changed" if email else "signed_out")
        except HTTPException as exc:
            email = ""
            state = "not_installed" if exc.detail == {"code": "agy_not_installed"} else "unavailable"
        blocked = {}
        for (subject, kind, _), expiry in self._cooldowns.items():
            if subject == row.get("subject") and expiry > time.time():
                blocked[kind] = min(blocked.get(kind, expiry), expiry)
        return {"id": key, "email": email if state == "ready" else "", "state": state,
                "enabled": row.get("enabled", True),
                "until": blocked, "busy": bool(self._active[key]),
                **({"keychain_notice": True} if notice and state == "ready" else {})}

    async def manage(self, owner, action="list", account="", enabled=None):
        async with self._lock:
            config = self._load(owner)
            pending = self._pending and not self._pending.done()
            if pending and self._pending_owner != owner:
                raise _error("agy_owner_only", 403)
            if action == "cancel":
                await self.cancel_login()
                self._error = ""
            elif action != "list":
                if pending:
                    raise _error("agy_busy")
                self._error = ""
                if action == "enable" and not config and account == LOCAL and isinstance(enabled, bool):
                    local = await self._command(None)
                    if not local:
                        raise _error("agy_status_failed")
                    config = {"owner": owner, "auto": True,
                              "accounts": [{"id": LOCAL, "subject": _identity(local)}]}
                if action == "add":
                    await self._add(owner, config)
                elif not config:
                    raise _error("agy_invalid_profile")
                elif action == "auto" and isinstance(enabled, bool):
                    config["auto"] = enabled
                    self._save(config)
                else:
                    rows = config["accounts"]
                    row = next((r for r in rows if r["id"] == account), None)
                    if not row:
                        raise _error("agy_invalid_profile")
                    if action == "enable" and isinstance(enabled, bool):
                        if enabled and (await self._describe(row))["state"] != "ready":
                            raise _error("agy_status_failed")
                        row["enabled"] = enabled
                        self._save(config)
                    elif action == "primary":
                        if not row.get("enabled", True):
                            raise _error("agy_disabled")
                        if (await self._describe(row))["state"] != "ready":
                            raise _error("agy_status_failed")
                        rows.remove(row)
                        rows.insert(0, row)
                        self._save(config)
                    elif action == "remove" and account != LOCAL:
                        if self._active[account]:
                            raise _error("agy_busy")
                        home = self._home(account)
                        # Detach the directory before yielding so no new job can use it.
                        if home.exists():
                            detached = home.with_name(f".removing-{account}")
                            try:
                                home.rename(detached)
                                await asyncio.to_thread(shutil.rmtree, detached)
                            except OSError as exc:
                                if detached.exists() and not home.exists():
                                    detached.rename(home)
                                raise _error("agy_remove_failed") from exc
                        rows.remove(row)
                        self._save(config)
                        self._cooldowns = {k: v for k, v in self._cooldowns.items() if k[0] != row["subject"]}
                    else:
                        raise _error("agy_invalid_profile")
            rows = config["accounts"] if config and config["accounts"] else [{"id": LOCAL}]
            checking_login = bool(self._pending and not self._pending.done())
            states = await asyncio.gather(*(self._describe(row, listing=True) for row in rows))
            return {"accounts": states, "auto": bool(config and config.get("auto")),
                    "pending": checking_login,
                    "error": self._error if self._pending_owner == owner else ""}

    async def sign_in_state(self):
        try:
            config = self._load((current_user() or {}).get("id"))
        except HTTPException:
            return "unavailable"
        rows = _enabled_accounts(config) if config else [{"id": LOCAL}]
        if not rows:
            return "disabled"
        return (await self._describe(rows[0]))["state"]

    def _candidates(self, owner):
        config = self._load(owner)
        if not config:
            # A managed request must not fall back to an unverified local login.
            raise _error("agy_invalid_profile")
        rows = _enabled_accounts(config)
        if not rows:
            raise HTTPException(409, "Antigravity CLI 账号已全部停用，请在模型供应商中启用一个账号。")
        return rows if config["auto"] else rows[:1]

    async def run(self, kind, model, send):
        if not self.settings.exists():
            return await send(None)
        actor = current_user() or {}
        if actor.get("role") != "admin":
            raise _error("agy_owner_only", 403)
        owner = actor.get("id")
        rows = self._candidates(owner)
        failure = None
        for row in rows:
            key = row["id"]
            bucket = (row["subject"], kind, model or "auto")
            if self._cooldowns.get(bucket, 0) > time.time():
                continue
            if failure and row not in self._candidates(owner):
                continue
            home = self._home(key)
            self._active[key] += 1
            try:
                checked = await self._describe(row)
                # The user can disable an account while agy checks its identity.
                if row not in self._candidates(owner):
                    if row == rows[0]:
                        raise _error("agy_disabled")
                    continue
                if checked["state"] != "ready":
                    if row == rows[0]:
                        raise _error("agy_status_failed")
                    continue
                try:
                    return await send(home)
                except AgyQuotaExhausted as exc:
                    failure = exc
                    now = time.time()
                    self._cooldowns[bucket] = exc.reset if exc.reset > now else now + 600
            finally:
                self._active[key] -= 1
        raise failure or AgyQuotaExhausted()

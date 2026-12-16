"""Per-provider multi-API-key storage helpers and runtime key-pool scheduling."""

from __future__ import annotations

import base64
import contextvars
import hashlib
import json
import re
import threading
import time
from collections.abc import Awaitable, Callable, Iterable, Sequence
from typing import Any, TypeVar

import httpx

T = TypeVar("T")

KEY_STRATEGIES = frozenset({"round_robin", "failover"})
DEFAULT_KEY_STRATEGY = "round_robin"

_ACTIVE_PROVIDER_KEY: contextvars.ContextVar[tuple[str, str, str] | None] = (
    contextvars.ContextVar("reroll_active_provider_key", default=None)
)

_RETRYABLE_UPSTREAM_STATUS_CODES = frozenset({500, 502, 503, 504, 520, 522, 524})
_CREDENTIAL_OR_QUOTA_STATUS_CODES = frozenset({401, 402, 403})


def normalize_key_strategy(value: Any) -> str:
    text = str(value or "").strip().lower()
    if text in KEY_STRATEGIES:
        return text
    return DEFAULT_KEY_STRATEGY


def deduplicate_api_keys(keys: Iterable[Any]) -> list[str]:
    result: list[str] = []
    seen: set[str] = set()
    for raw in keys:
        text = str(raw or "").strip()
        if not text or text in seen:
            continue
        seen.add(text)
        result.append(text)
    return result


def key_fingerprint(api_key: str) -> str:
    text = str(api_key or "").strip()
    if not text:
        return ""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def mask_api_key(value: str) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    tail = text[-4:] if len(text) > 4 else text
    return f"••••••••{tail}"


def public_key_entries(keys: Sequence[str]) -> list[dict[str, Any]]:
    cleaned = deduplicate_api_keys(keys)
    return [
        {
            "id": key_fingerprint(item),
            "preview": mask_api_key(item),
            "primary": index == 0,
        }
        for index, item in enumerate(cleaned)
    ]


def encode_extra_api_keys(keys: Sequence[str]) -> str:
    cleaned = deduplicate_api_keys(keys)
    if not cleaned:
        return ""
    payload = json.dumps(cleaned, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return "b64:" + base64.urlsafe_b64encode(payload).decode("ascii")


def decode_extra_api_keys(raw: Any) -> list[str]:
    text = str(raw or "").strip()
    if not text:
        return []
    if text.startswith("b64:"):
        encoded = text[4:].strip()
        if not encoded:
            return []
        try:
            padded = encoded + "=" * (-len(encoded) % 4)
            decoded = base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
            parsed = json.loads(decoded)
            if isinstance(parsed, list):
                return deduplicate_api_keys(parsed)
        except Exception:
            return []
        return []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return deduplicate_api_keys(parsed)
        except Exception:
            pass
    parts = [part.strip() for part in re.split(r"[\r\n,]+", text) if part.strip()]
    return deduplicate_api_keys(parts)


def active_provider_key(provider_id: str) -> str | None:
    bound = _ACTIVE_PROVIDER_KEY.get()
    if not bound:
        return None
    target = str(provider_id or "").strip().lower()
    if bound[0] == target and bound[1]:
        return bound[1]
    return None


def active_provider_key_fingerprint(provider_id: str) -> str | None:
    bound = _ACTIVE_PROVIDER_KEY.get()
    if not bound:
        return None
    target = str(provider_id or "").strip().lower()
    if bound[0] == target and bound[2]:
        return bound[2]
    return None


def extract_error_status_code(exc: BaseException) -> int | None:
    status = getattr(exc, "status_code", None)
    if isinstance(status, int):
        return status
    response = getattr(exc, "response", None)
    if response is not None:
        resp_status = getattr(response, "status_code", None)
        if isinstance(resp_status, int):
            return resp_status
    return None


def extract_retry_after_seconds(exc: BaseException) -> float | None:
    response = getattr(exc, "response", None)
    headers = getattr(response, "headers", None) if response is not None else None
    if headers is None:
        headers = getattr(exc, "headers", None)
    if not headers:
        return None
    raw = headers.get("retry-after") or headers.get("Retry-After")
    if not raw:
        return None
    try:
        seconds = float(str(raw).strip())
    except (TypeError, ValueError):
        return None
    if seconds <= 0:
        return None
    return max(5.0, min(300.0, seconds))


def classify_key_failure(exc: BaseException) -> tuple[str | None, float]:
    status = extract_error_status_code(exc)
    if status == 429:
        retry_after = extract_retry_after_seconds(exc)
        return "rate_limited", retry_after if retry_after is not None else 60.0
    if status in _CREDENTIAL_OR_QUOTA_STATUS_CODES:
        return "credential_or_quota", 300.0
    if status in _RETRYABLE_UPSTREAM_STATUS_CODES:
        return "upstream_unavailable", 15.0
    if isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout)):
        return "transport", 15.0
    return None, 0.0


def is_fallback_worthy_failure(exc: BaseException) -> bool:
    """Return True when a submission failure warrants trying another key or provider."""
    # A rejected request may echo the prompt. Words such as "credit" in it
    # must not turn a validation error into a second provider submission.
    if extract_error_status_code(exc) in {400, 422}:
        return False
    reason, _ = classify_key_failure(exc)
    if reason is not None:
        return True
    if isinstance(exc, httpx.TransportError):
        # Connect failures were handled above. After a write or read failure
        # the provider may already be processing a paid submission.
        return isinstance(exc, httpx.PoolTimeout)
    detail = getattr(exc, "detail", "")
    text = str(detail or exc).lower()
    if any(
        marker in text
        for marker in (
            "rate limit",
            "too many requests",
            "quota",
            "insufficient",
            "balance",
            "credit",
            "unauthorized",
            "invalid api key",
            "overloaded",
            "temporarily unavailable",
        )
    ):
        return True
    return False


class ProviderKeyPool:
    """Thread-safe key selection, round-robin cursor, and cooldown tracking."""

    def __init__(self, clock: Callable[[], float] | None = None) -> None:
        self._lock = threading.RLock()
        self._clock = clock or time.monotonic
        self._cursors: dict[str, int] = {}
        self._cooldowns: dict[tuple[str, str], tuple[float, str]] = {}

    def reset(self) -> None:
        with self._lock:
            self._cursors.clear()
            self._cooldowns.clear()

    def mark_success(self, provider_id: str, fingerprint: str) -> None:
        pid = str(provider_id or "").strip().lower()
        fp = str(fingerprint or "").strip()
        if not pid or not fp:
            return
        with self._lock:
            self._cooldowns.pop((pid, fp), None)

    def mark_failure(
        self,
        provider_id: str,
        fingerprint: str,
        *,
        cooldown_seconds: float,
        reason: str = "",
        now: float | None = None,
    ) -> None:
        pid = str(provider_id or "").strip().lower()
        fp = str(fingerprint or "").strip()
        if not pid or not fp or cooldown_seconds <= 0:
            return
        current = self._clock() if now is None else float(now)
        until = current + float(cooldown_seconds)
        with self._lock:
            existing = self._cooldowns.get((pid, fp))
            if existing is None or until > existing[0]:
                self._cooldowns[(pid, fp)] = (until, str(reason or ""))

    def cooldown_remaining(
        self,
        provider_id: str,
        fingerprint: str,
        *,
        now: float | None = None,
    ) -> float:
        pid = str(provider_id or "").strip().lower()
        fp = str(fingerprint or "").strip()
        current = self._clock() if now is None else float(now)
        with self._lock:
            entry = self._cooldowns.get((pid, fp))
            if entry is None:
                return 0.0
            remaining = entry[0] - current
            if remaining <= 0:
                self._cooldowns.pop((pid, fp), None)
                return 0.0
            return remaining

    def ordered_candidates(
        self,
        provider_id: str,
        keys: Sequence[str],
        *,
        strategy: str = DEFAULT_KEY_STRATEGY,
        preferred_fingerprint: str = "",
        now: float | None = None,
    ) -> list[tuple[str, str]]:
        pid = str(provider_id or "").strip().lower()
        cleaned = deduplicate_api_keys(keys)
        if not cleaned:
            return []
        entries = [(item, key_fingerprint(item)) for item in cleaned]
        preferred = str(preferred_fingerprint or "").strip()
        if preferred:
            matched = [pair for pair in entries if pair[1] == preferred]
            if matched:
                rest = [pair for pair in entries if pair[1] != preferred]
                return matched + rest

        mode = normalize_key_strategy(strategy)
        current = self._clock() if now is None else float(now)
        with self._lock:
            healthy: list[tuple[str, str]] = []
            cooled: list[tuple[float, tuple[str, str]]] = []
            for pair in entries:
                entry = self._cooldowns.get((pid, pair[1]))
                if entry is not None and entry[0] > current:
                    cooled.append((entry[0], pair))
                else:
                    if entry is not None:
                        self._cooldowns.pop((pid, pair[1]), None)
                    healthy.append(pair)

            if healthy and mode == "round_robin":
                cursor = self._cursors.get(pid, 0) % len(healthy)
                self._cursors[pid] = (cursor + 1) % len(healthy)
                healthy = healthy[cursor:] + healthy[:cursor]

            cooled.sort(key=lambda item: item[0])
            return healthy + [pair for _, pair in cooled]

    async def execute(
        self,
        provider_id: str,
        keys: Sequence[str],
        operation: Callable[[str, str], Awaitable[T]],
        *,
        strategy: str = DEFAULT_KEY_STRATEGY,
        preferred_fingerprint: str = "",
        on_key_selected: Callable[[str], None] | None = None,
        is_remote_submitted: Callable[[], bool] | None = None,
    ) -> T:
        pid = str(provider_id or "").strip().lower()
        candidates = self.ordered_candidates(
            pid,
            keys,
            strategy=strategy,
            preferred_fingerprint=preferred_fingerprint,
        )
        if not candidates:
            return await operation("", "")

        last_exc: BaseException | None = None
        for index, (api_key, fp) in enumerate(candidates):
            token = _ACTIVE_PROVIDER_KEY.set((pid, api_key, fp))
            try:
                if callable(on_key_selected):
                    on_key_selected(fp)
                result = await operation(api_key, fp)
                self.mark_success(pid, fp)
                return result
            except BaseException as exc:
                last_exc = exc
                if callable(is_remote_submitted) and is_remote_submitted():
                    raise
                reason, cooldown = classify_key_failure(exc)
                if reason is not None:
                    self.mark_failure(pid, fp, cooldown_seconds=cooldown, reason=reason)
                    if index + 1 < len(candidates):
                        continue
                raise
            finally:
                _ACTIVE_PROVIDER_KEY.reset(token)

        assert last_exc is not None
        raise last_exc


PROVIDER_KEY_POOL = ProviderKeyPool()

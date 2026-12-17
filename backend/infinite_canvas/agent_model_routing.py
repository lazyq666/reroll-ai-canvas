"""Logical model routing and capability-aware provider selection for CLI/MCP runs."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any


AUTO_PROVIDER_VALUES = frozenset({"", "auto"})

_DEFAULT_ROUTING_PATH = (
    Path(__file__).resolve().parents[2] / "resources" / "model-routing.json"
)


def is_auto_provider(provider_id: Any) -> bool:
    if provider_id is None:
        return True
    if not isinstance(provider_id, str):
        return False
    return provider_id.strip().lower() in AUTO_PROVIDER_VALUES


def normalize_model_key(model_id: Any) -> str:
    text = str(model_id or "").strip()
    if not text:
        return ""
    return text.rsplit("/", 1)[-1].lower().replace("_", "-")


class LogicalModelRouter:
    """Resolve logical model names to prioritized concrete (provider_id, model) candidates."""

    def __init__(self, routing_path: str | Path | None = None) -> None:
        self._path = Path(routing_path) if routing_path is not None else _DEFAULT_ROUTING_PATH
        self._cache_key: tuple[str, int, int] | None = None
        self._cache_groups: list[dict[str, Any]] = []

    def _groups(self) -> list[dict[str, Any]]:
        try:
            stat = self._path.stat()
        except OSError:
            self._cache_key = None
            self._cache_groups = []
            return []
        cache_key = (str(self._path), stat.st_mtime_ns, stat.st_size)
        if self._cache_key == cache_key:
            return self._cache_groups
        try:
            payload = json.loads(self._path.read_text(encoding="utf-8"))
        except (OSError, ValueError, TypeError):
            return []
        items = payload.get("logical_models") if isinstance(payload, Mapping) else None
        groups = [dict(item) for item in items if isinstance(item, Mapping)] if isinstance(items, list) else []
        self._cache_key = cache_key
        self._cache_groups = groups
        return groups

    def match_group(self, requested_model: str, kind: str, *, protocol: str = "") -> dict[str, Any] | None:
        target = normalize_model_key(requested_model)
        raw_lower = str(requested_model or "").strip().lower()
        if not target:
            return None
        for group in self._groups():
            if group.get("kind") and str(group["kind"]).strip().lower() != kind:
                continue
            group_id = str(group.get("id") or "").strip()
            aliases = [str(alias).strip() for alias in (group.get("aliases") or ()) if str(alias).strip()]
            names = [group_id, *aliases]
            if (raw_lower in group.get("protocol_aliases", {}).get(protocol, ())
                    or any(name.lower() == raw_lower or normalize_model_key(name) == target for name in names if name)):
                return group
        return None

    def resolve_candidates(
        self,
        requested_model: str,
        kind: str,
        available_models: Sequence[Mapping[str, Any]],
        *,
        provider_order: Sequence[str] = (),
        provider_ready: Callable[[str], bool] | None = None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        requested = str(requested_model or "").strip()
        if not requested:
            return [], []
        requested_lower = requested.lower()
        requested_norm = normalize_model_key(requested)
        group = self.match_group(requested, kind)
        logical_id = str(group.get("id") or requested) if group else requested
        group_aliases: set[str] = set()
        group_providers: list[str] = []
        if group:
            group_aliases = {normalize_model_key(name) for name in (logical_id, *(group.get("aliases") or ()))}
            group_providers = [
                str(pid).strip().lower()
                for pid in (group.get("providers") or ())
                if str(pid or "").strip()
            ]

        provider_rank_from_group = {pid: index for index, pid in enumerate(group_providers)}
        provider_rank_from_settings = {
            str(pid).strip().lower(): index
            for index, pid in enumerate(provider_order)
            if str(pid or "").strip()
        }

        per_provider: dict[str, tuple[tuple[int, int], dict[str, Any]]] = {}
        for avail_index, row in enumerate(available_models):
            if str(row.get("kind") or "").strip().lower() != kind:
                continue
            pid = str(row.get("provider_id") or "").strip().lower()
            model = str(row.get("model") or "").strip()
            if not pid or not model:
                continue
            model_lower = model.lower()
            model_norm = normalize_model_key(model)
            protocol = str(row.get("protocol") or pid).strip().lower()
            match_rank: int | None = None
            if model == requested:
                match_rank = 0
            elif model_lower == requested_lower:
                match_rank = 1
            elif model_norm == requested_norm:
                match_rank = 2
            elif group and (model_norm in group_aliases or model_lower in group.get("protocol_aliases", {}).get(protocol, ())):
                match_rank = 3
            if match_rank is None:
                continue
            candidate = {
                "provider_id": pid,
                "model": model,
                "logical_model": logical_id,
                "kind": kind,
                "_avail_index": avail_index,
            }
            score = (match_rank, avail_index)
            existing = per_provider.get(pid)
            if existing is None or score < existing[0]:
                per_provider[pid] = (score, candidate)

        def sort_key(item: dict[str, Any]) -> tuple[int, int, int]:
            pid = item["provider_id"]
            if pid in provider_rank_from_group:
                return (0, provider_rank_from_group[pid], item["_avail_index"])
            if pid in provider_rank_from_settings:
                return (1, provider_rank_from_settings[pid], item["_avail_index"])
            return (2, item["_avail_index"], 0)

        ordered = sorted((entry[1] for entry in per_provider.values()), key=sort_key)
        ready_candidates: list[dict[str, Any]] = []
        skipped: list[dict[str, Any]] = []
        for item in ordered:
            clean = {k: v for k, v in item.items() if not k.startswith("_")}
            if provider_ready is not None and not provider_ready(clean["provider_id"]):
                skipped.append(
                    {
                        "provider_id": clean["provider_id"],
                        "model": clean["model"],
                        "reason": "provider_not_configured",
                    }
                )
                continue
            ready_candidates.append(clean)
        return ready_candidates, skipped


DEFAULT_LOGICAL_MODEL_ROUTER = LogicalModelRouter()

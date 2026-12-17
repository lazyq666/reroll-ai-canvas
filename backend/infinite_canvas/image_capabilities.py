"""Image model capability contracts used by Smart Canvas.

The registry deliberately separates a confirmed project-owned capability from
runtime discovery and the conservative product fallback.  Provider adapters
must not infer capabilities from model names.
"""

from __future__ import annotations

import copy
import json
import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from threading import RLock
from typing import Any, Iterable, Mapping, Sequence

from .agent_model_routing import DEFAULT_LOGICAL_MODEL_ROUTER, normalize_model_key


COMMON_ASPECT_RATIOS = (
    "1:1",
    "2:3",
    "3:2",
    "3:4",
    "4:3",
    "9:16",
    "16:9",
)
EXTENDED_ASPECT_RATIOS = (*COMMON_ASPECT_RATIOS, "21:9", "9:21")
FALLBACK_RESOLUTION_TIERS = ("1K", "2K", "4K")
ASPECT_RATIO_TOLERANCE = 0.01
AUTOMATIC_ASPECT_RATIO_TOLERANCE = 0.07
# Some providers align image dimensions to a latent/image grid.  Keep the
# strict geometric validation at 1%, while allowing a tiny additional
# margin for outputs that the existing cover materializer can turn into the
# promised ratio with a negligible edge crop. Nano Banana 2 returns 33:14 for
# a requested 21:9 (1.0204%).
MATERIALIZABLE_ASPECT_RATIO_TOLERANCE = 0.011


# Legacy Canvas geometry is a transport hint, independent from the catalog's
# native tier identity. A parity regression reads every preset from the actual
# Canvas source so these compatibility values cannot silently drift.
_IMAGE_REQUEST_PRESETS = {
    "1:1": {"1K": "1024x1024", "2K": "2048x2048", "4K": "4096x4096"},
    "2:3": {"1K": "1024x1536", "2K": "1360x2048", "4K": "2352x3520"},
    "3:2": {"1K": "1536x1024", "2K": "2048x1360", "4K": "3520x2352"},
    "3:4": {"1K": "1008x1344", "2K": "1536x2048", "4K": "2448x3264"},
    "4:3": {"1K": "1344x1008", "2K": "2048x1536", "4K": "3264x2448"},
    "9:16": {"1K": "720x1280", "2K": "1152x2048", "4K": "2160x3840"},
    "16:9": {"1K": "1280x720", "2K": "2048x1152", "4K": "3840x2160"},
    "21:9": {"1K": "1280x544", "2K": "2048x880", "4K": "3840x1648"},
    "9:21": {"1K": "544x1280", "2K": "880x2048", "4K": "1648x3840"},
}


def image_request_size(ratio: str | None, resolution: str | None) -> str:
    """Encode flat settings for legacy pixel transports without limiting tiers.

    Native adapters receive the catalog's ratio and tier separately; neither
    their spelling nor their applicability is inferred from these pixels.
    Named native tiers therefore need no synthetic pixel promise here.
    """
    if not ratio:
        return resolution or "auto"
    if not resolution:
        return ratio
    tier = str(resolution).upper()
    preset = _IMAGE_REQUEST_PRESETS.get(ratio, {}).get(tier)
    if preset:
        return preset
    numeric = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)K", tier)
    if not numeric:
        return ratio
    long_side = float(numeric[1]) * 1024
    aspect = aspect_ratio_value(ratio)
    width_hint = long_side if aspect >= 1 else long_side * aspect
    height_hint = long_side / aspect if aspect >= 1 else long_side
    width = max(16, round(width_hint / 16) * 16)
    height = max(16, round(height_hint / 16) * 16)
    return f"{width}x{height}"


def _clean_text(value: Any) -> str:
    return str(value or "").strip()


def _ordered_unique(values: Iterable[Any]) -> tuple[str, ...]:
    result: list[str] = []
    for value in values:
        text = _clean_text(value)
        if text and text not in result:
            result.append(text)
    return tuple(result)


def aspect_ratio_value(value: str) -> float:
    """Return the numeric value for a positive ``W:H`` ratio."""
    parts = _clean_text(value).split(":")
    if len(parts) != 2:
        raise ValueError(f"invalid aspect ratio: {value}")
    width, height = (float(part) for part in parts)
    if not math.isfinite(width) or not math.isfinite(height):
        raise ValueError(f"invalid aspect ratio: {value}")
    if width <= 0 or height <= 0:
        raise ValueError(f"invalid aspect ratio: {value}")
    return width / height


def relative_aspect_error(actual: float, target: float) -> float:
    if not math.isfinite(actual) or not math.isfinite(target) or target <= 0:
        raise ValueError("aspect ratios must be positive finite values")
    return abs(actual - target) / target


def normalize_image_aspect(
    width: int | float,
    height: int | float,
    supported: Sequence[str],
    *,
    tolerance: float = ASPECT_RATIO_TOLERANCE,
) -> tuple[str | None, float | None]:
    """Match real dimensions to the closest supported standard ratio."""
    width_value = float(width)
    height_value = float(height)
    if width_value <= 0 or height_value <= 0:
        return None, None
    actual = width_value / height_value
    matches: list[tuple[float, str]] = []
    for ratio in _ordered_unique(supported):
        try:
            error = relative_aspect_error(actual, aspect_ratio_value(ratio))
        except ValueError:
            continue
        matches.append((error, ratio))
    if not matches:
        return None, None
    error, ratio = min(matches, key=lambda item: (item[0], item[1]))
    if error > float(tolerance) + 1e-12:
        return None, error
    return ratio, error


@dataclass(frozen=True)
class ImageModelCapability:
    provider_id: str
    model_id: str
    aspect_ratios: tuple[str, ...]
    resolution_tiers: tuple[str, ...]
    default_resolution_tier: str | None
    source: str
    confirmed_at: str | None = None
    known: bool = True
    supports_transparent_png: bool = False
    supports_custom_resolution: bool = False
    operations: tuple[str, ...] = ("image.generate",)
    image_input_maximum: int = 20
    output_count_maximum: int = 4
    operation_contracts: Mapping[str, Mapping[str, Any]] = field(
        default_factory=dict
    )
    request_profile: str = ""
    canonical_model_id: str = ""
    layer_decomposition_mode: str = ""
    supports_binary_mask: bool = False
    single_output_tiers: tuple[str, ...] = ()
    generation_parameters: Mapping[str, Mapping[str, Any]] = field(default_factory=dict)

    @property
    def show_resolution_control(self) -> bool:
        # Unknown models still need usable compatibility choices so they can
        # be tested before their provider capability has been confirmed.
        return len(self.resolution_tiers) > 1

    def public(self) -> dict[str, Any]:
        return {
            "provider_id": self.provider_id,
            "model_id": self.model_id,
            "aspect_ratios": list(self.aspect_ratios),
            "resolution_tiers": list(self.resolution_tiers),
            "default_resolution_tier": self.default_resolution_tier,
            "source": self.source,
            "confirmed_at": self.confirmed_at,
            "known": self.known,
            "show_resolution_control": self.show_resolution_control,
            "supports_transparent_png": self.supports_transparent_png,
            "supports_custom_resolution": self.supports_custom_resolution,
            "operations": list(self.operations),
            "image_input_maximum": self.image_input_maximum,
            "output_count_maximum": self.output_count_maximum,
            **({"layer_decomposition_mode": self.layer_decomposition_mode} if self.layer_decomposition_mode else {}),
            **({"supports_binary_mask": True} if self.supports_binary_mask else {}),
            **({"generation_parameter_names": list(self.generation_parameters)} if self.generation_parameters else {}),
        }


def _capability_from_mapping(
    provider_id: str,
    model_id: str,
    value: Mapping[str, Any],
    *,
    source: str,
    known: bool = True,
) -> ImageModelCapability:
    ratios = _ordered_unique(value.get("aspect_ratios") or ())
    valid_ratios: list[str] = []
    for ratio in ratios:
        try:
            aspect_ratio_value(ratio)
        except ValueError:
            continue
        valid_ratios.append(ratio)
    tiers = _ordered_unique(
        _clean_text(item).upper()
        for item in (value.get("resolution_tiers") or ())
    )
    default = _clean_text(value.get("default_resolution_tier")).upper() or None
    if default and tiers and default not in tiers:
        default = None
    return ImageModelCapability(
        provider_id=_clean_text(provider_id),
        model_id=_clean_text(model_id),
        aspect_ratios=tuple(valid_ratios),
        resolution_tiers=tiers,
        default_resolution_tier=default,
        source=source,
        confirmed_at=_clean_text(value.get("confirmed_at")) or None,
        known=known,
        supports_transparent_png=value.get("supports_transparent_png") is True,
        supports_custom_resolution=value.get("supports_custom_resolution") is True,
        operations=_ordered_unique(value.get("operations") or ("image.generate",)),
        image_input_maximum=max(0, int(value.get("image_input_maximum") or 20)),
        output_count_maximum=max(1, int(value.get("output_count_maximum") or 4)),
        operation_contracts=copy.deepcopy(
            dict(value.get("operation_contracts") or {})
        ),
        request_profile=_clean_text(value.get("request_profile")) if source == "maintained" else "",
        canonical_model_id=_clean_text(value.get("model_id")) if source == "maintained" else "",
        layer_decomposition_mode=_clean_text(value.get("layer_decomposition_mode")) if source == "maintained" else "",
        supports_binary_mask=source == "maintained" and value.get("supports_binary_mask") is True,
        single_output_tiers=_ordered_unique(value.get("single_output_tiers") or ()) if source == "maintained" else (),
        generation_parameters=copy.deepcopy(dict(value.get("generation_parameters") or {})) if source == "maintained" else {},
    )


class ImageCapabilityRegistry:
    """Resolve exact model capabilities in documented priority order."""

    def __init__(self, maintained_path: str | Path | None = None) -> None:
        self._maintained_path = (
            Path(maintained_path) if maintained_path is not None else None
        )
        self._lock = RLock()
        self._maintained_payload: Mapping[str, Any] | None = None
        self._cache_key: tuple[Any, ...] | None = None
        self._cache_value: tuple[dict[tuple[str, str], Mapping[str, Any]], dict[str, list[Mapping[str, Any]]]] | None = None

    @property
    def source_path(self) -> Path | None:
        return self._maintained_path

    def replace_payload(self, payload: Mapping[str, Any]) -> None:
        """Publish a validated catalog snapshot for subsequent resolutions."""
        with self._lock:
            self._maintained_payload = copy.deepcopy(dict(payload))
            self._cache_key = None
            self._cache_value = None

    def _maintained(self) -> tuple[dict[tuple[str, str], Mapping[str, Any]], dict[str, list[Mapping[str, Any]]]]:
        path = self._maintained_path
        with self._lock:
            if self._maintained_payload is not None:
                if self._cache_key == ("memory",) and self._cache_value is not None:
                    return self._cache_value
                payload = self._maintained_payload
                cache_key: tuple[Any, ...] = ("memory",)
            else:
                if path is None:
                    return {}, {}
                try:
                    stat = path.stat()
                except OSError:
                    self._cache_key = None
                    self._cache_value = None
                    return {}, {}
                cache_key = (str(path), stat.st_mtime_ns, stat.st_size)
                if self._cache_key == cache_key and self._cache_value is not None:
                    return self._cache_value
                try:
                    payload = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, TypeError, ValueError):
                    return {}, {}
            items = payload.get("capabilities") if isinstance(payload, dict) else []
            exact: dict[tuple[str, str], Mapping[str, Any]] = {}
            wildcards: dict[str, list[Mapping[str, Any]]] = {}
            for item in items if isinstance(items, list) else []:
                if not isinstance(item, Mapping):
                    continue
                provider_id = _clean_text(item.get("provider_id"))
                model_id = _clean_text(item.get("model_id"))
                if not provider_id or not model_id:
                    continue
                if provider_id == "*":
                    keys = _ordered_unique((model_id, *(item.get("aliases") or ())))
                    for alias in keys:
                        norm = normalize_model_key(alias)
                        wildcards.setdefault(norm, []).append(item)
                else:
                    exact[(provider_id, model_id)] = item
            result = (exact, wildcards)
            self._cache_key = cache_key
            self._cache_value = result
            return result

    def resolve(
        self,
        provider_id: str,
        model_id: str,
        *,
        discovered: Mapping[str, Any] | None = None,
        provider_default_resolution: str | None = None,
        protocol: str = "",
        image_request_mode: str = "",
    ) -> ImageModelCapability:
        provider_id = _clean_text(provider_id)
        model_id = _clean_text(model_id)
        protocol_lower = _clean_text(protocol).lower()
        exact_catalog, wildcard_catalog = self._maintained()
        maintained = exact_catalog.get((provider_id, model_id))
        if maintained is None:
            route = protocol_lower or provider_id.lower()
            group = DEFAULT_LOGICAL_MODEL_ROUTER.match_group(model_id, "image", protocol=route)
            alias = normalize_model_key(model_id)
            canonical = normalize_model_key(group["id"]) if group else alias
            for shared in wildcard_catalog.get(alias) or wildcard_catalog.get(canonical, ()):
                allowed_protocols = {
                    _clean_text(p).lower() for p in (shared.get("protocols") or ()) if _clean_text(p)
                }
                require_protocol = shared.get("require_protocol") is True
                if require_protocol:
                    protocol_ok = route in allowed_protocols
                else:
                    protocol_ok = not protocol_lower or protocol_lower in allowed_protocols
                if not protocol_ok:
                    continue
                if protocol_lower != "gemini" and image_request_mode in {"openai-responses", "openai-video-proxy"} and shared.get("request_profile") == "nano_banana_3":
                    continue
                maintained = shared
                # A channel alias shares the layer contract only. Its normal image
                # limits, mask support and request format stay with the channel.
                if group and model_id.lower() in group.get("protocol_aliases", {}).get(route, ()):
                    operation = "image.layer_decomposition"
                    source = next((item for item in wildcard_catalog.get(canonical, ())
                                   if operation in item.get("operation_contracts", {})), None)
                    if source:
                        maintained = {**shared, "layer_decomposition_mode": source["layer_decomposition_mode"],
                                      "operation_contracts": {operation: source["operation_contracts"][operation]}}
                break
        if maintained is not None:
            return _capability_from_mapping(
                provider_id,
                model_id,
                maintained,
                source="maintained",
            )
        if isinstance(discovered, Mapping) and (
            discovered.get("aspect_ratios")
            or discovered.get("resolution_tiers")
        ):
            return _capability_from_mapping(
                provider_id,
                model_id,
                discovered,
                source="discovered",
            )
        default = _clean_text(provider_default_resolution).upper() or None
        fallback_tiers = _ordered_unique(
            (default, *FALLBACK_RESOLUTION_TIERS) if default else FALLBACK_RESOLUTION_TIERS
        )
        return ImageModelCapability(
            provider_id=provider_id,
            model_id=model_id,
            aspect_ratios=COMMON_ASPECT_RATIOS,
            resolution_tiers=fallback_tiers,
            default_resolution_tier=default,
            source="fallback",
            confirmed_at=None,
            known=False,
            supports_transparent_png=False,
            operations=(),
            image_input_maximum=20,
            output_count_maximum=4,
            operation_contracts={},
        )


def intersect_capabilities(
    capabilities: Sequence[ImageModelCapability],
) -> dict[str, Any]:
    """Return ordered shared options for a multi-model generation run."""
    if not capabilities:
        return {
            "aspect_ratios": [],
            "resolution_tiers": [],
            "default_resolution_tier": None,
            "known": False,
            "blocked": True,
            "supports_transparent_png": False,
        }
    first = capabilities[0]
    ratio_sets = [set(item.aspect_ratios) for item in capabilities[1:]]
    ratios = [
        ratio
        for ratio in first.aspect_ratios
        if all(ratio in values for values in ratio_sets)
    ]
    all_tiers_confirmed = all(
        item.known and item.resolution_tiers for item in capabilities
    )
    tier_sets = [set(item.resolution_tiers) for item in capabilities[1:]]
    tiers = (
        [
            tier
            for tier in first.resolution_tiers
            if all(tier in values for values in tier_sets)
        ]
        if all(item.resolution_tiers for item in capabilities)
        else []
    )
    defaults = [item.default_resolution_tier for item in capabilities]
    default = defaults[0] if defaults and all(item == defaults[0] for item in defaults) else None
    if default not in tiers:
        default = tiers[0] if len(tiers) == 1 else None
    return {
        "aspect_ratios": ratios,
        "resolution_tiers": tiers,
        "default_resolution_tier": default,
        "known": all(item.known for item in capabilities),
        "blocked": not ratios or (all_tiers_confirmed and not tiers),
        "supports_transparent_png": all(
            item.supports_transparent_png for item in capabilities
        ),
    }


def reconcile_capability_selection(
    capability: ImageModelCapability,
    *,
    aspect_ratio: str | None,
    resolution_tier: str | None,
) -> dict[str, Any]:
    """Clear unsupported selections without silently choosing a near match."""
    aspect = _clean_text(aspect_ratio) or None
    resolution = _clean_text(resolution_tier).upper() or None
    invalid: list[str] = []
    if aspect not in capability.aspect_ratios:
        if aspect is not None:
            invalid.append("aspect_ratio")
        aspect = None
    if capability.resolution_tiers:
        if len(capability.resolution_tiers) == 1:
            only_tier = capability.resolution_tiers[0]
            if resolution not in {None, only_tier}:
                invalid.append("resolution_tier")
            resolution = only_tier
        elif resolution not in capability.resolution_tiers:
            if resolution is not None:
                invalid.append("resolution_tier")
            resolution = None
    else:
        resolution = capability.default_resolution_tier
    return {
        "aspect_ratio": aspect,
        "resolution_tier": resolution,
        "invalidated": invalid,
        "requires_selection": aspect is None,
    }

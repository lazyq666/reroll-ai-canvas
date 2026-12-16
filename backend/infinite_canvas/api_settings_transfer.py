"""Encrypted transfer packages for non-CLI generation providers."""

from __future__ import annotations

import base64
import copy
import json
import os
import re
import uuid
from dataclasses import dataclass
from contextlib import nullcontext
from typing import (
    Any,
    Callable,
    Dict,
    Iterable,
    List,
    MutableMapping,
    Optional,
    Sequence,
)

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.scrypt import Scrypt

from .generation_settings import _split_provider


PACKAGE_FORMAT = "infinite-canvas-api-settings"
PACKAGE_VERSION = 1
PACKAGE_AAD = b"infinite-canvas-api-settings:v1"
MAX_PACKAGE_BYTES = 16 * 1024 * 1024
CLI_PROTOCOLS = frozenset({"jimeng", "codex", "gemini-cli"})
SCRYPT_N = 1 << 15
SCRYPT_R = 8
SCRYPT_P = 1


class ApiSettingsTransferError(ValueError):
    """Raised when an encrypted settings package cannot be used safely."""


@dataclass(frozen=True)
class _FileSnapshot:
    content: Optional[bytes]
    mode: Optional[int]


@dataclass(frozen=True)
class _ApiSettingsStorageAdapter:
    """Internal seam between the transfer module and local settings storage."""

    mutation_lock: Any
    load_providers: Callable[[], List[Dict[str, Any]]]
    available_models: Callable[
        [List[Dict[str, Any]]], Dict[str, List[Dict[str, Any]]]
    ]
    provider_api_key: Callable[[str], str]
    volcengine_access_key: Callable[[], str]
    volcengine_secret_key: Callable[[], str]
    current_app_version: Callable[[], str]
    now_ms: Callable[[], int]
    provider_api_keys: Optional[Callable[[str], List[str]]] = None
    normalize_provider: Optional[
        Callable[[Dict[str, Any]], Dict[str, Any]]
    ] = None
    save_providers: Optional[
        Callable[[List[Dict[str, Any]]], None]
    ] = None
    load_model_order: Optional[
        Callable[[], Dict[str, List[str]]]
    ] = None
    save_model_order: Optional[
        Callable[[Dict[str, List[str]]], Any]
    ] = None
    update_env_values: Optional[Callable[[Dict[str, str]], None]] = None
    reload_env_globals: Optional[Callable[[], None]] = None
    public_providers: Optional[Callable[[], List[Dict[str, Any]]]] = None
    transaction_paths: Optional[Callable[[], Sequence[str]]] = None
    environment: Optional[MutableMapping[str, str]] = None
    export_capabilities: Optional[Callable[[List[Dict[str, Any]]], list]] = None
    validate_capabilities: Optional[Callable[[object, List[Dict[str, Any]]], list]] = None
    import_capabilities: Optional[Callable[[list], None]] = None
    refresh_capabilities: Optional[Callable[[], None]] = None
    save_model_settings: Optional[Callable[[dict], None]] = None
    capability_lock: Any = None


class ApiSettingsPackage:
    """Deep interface for the two complete settings-package actions."""

    def __init__(self, adapter: _ApiSettingsStorageAdapter):
        self._adapter = adapter

    def export_encrypted(self, password: str, *, complete: bool = False) -> bytes:
        _password_bytes(password)
        return _export_package(self._adapter, password, complete=complete)

    def import_encrypted(
        self,
        package: bytes,
        password: str,
    ) -> Dict[str, Any]:
        return _import_package(
            self._adapter,
            package,
            password,
        )

    def preview_encrypted(self, package: bytes, password: str) -> Dict[str, Any]:
        payload = _decrypt_payload(package, password)
        adapter = self._adapter
        with adapter.mutation_lock, (adapter.capability_lock or nullcontext()):
            imported = _normalize_imported_settings(adapter, payload)
            current = adapter.load_providers()
            if payload["version"] == 2:
                _validate_complete_order(adapter, payload, imported)
                _required_adapter_dependency(adapter.validate_capabilities, "validate_capabilities")(
                    payload.get("capabilities"), imported
                )
                _merge_complete_providers(current, imported)
            else:
                imported = _without_local_cli_collisions(current, imported)
            if not imported:
                raise ApiSettingsTransferError("api.emptyBackup")
            _imported_env_updates(_exportable_providers(imported), payload.get("secrets"))
            current_ids = {p["id"] for p in current}
            return {"version": payload["version"], "providers": [p["name"] for p in imported],
                    "added": sum(p["id"] not in current_ids for p in imported),
                    "updated": sum(p["id"] in current_ids for p in imported),
                    "models": sum(len(p.get(field, [])) for p in imported
                                  for field in ("image_models", "video_models", "chat_models"))}


def _exportable_provider(provider: Dict[str, Any]) -> bool:
    protocol = str((provider or {}).get("protocol") or "").strip().lower()
    provider_id = str((provider or {}).get("id") or "").strip().lower()
    return bool(provider_id) and protocol not in CLI_PROTOCOLS


def _exportable_providers(
    providers: Iterable[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    return [
        dict(provider)
        for provider in providers or []
        if isinstance(provider, dict) and _exportable_provider(provider)
    ]


def _model_order_for_export(
    adapter: _ApiSettingsStorageAdapter,
    providers: List[Dict[str, Any]],
) -> Dict[str, List[Dict[str, str]]]:
    provider_ids = {
        str(provider.get("id") or "")
        for provider in providers
        if provider.get("id")
    }
    inventory = adapter.available_models(providers)
    result = {}
    for kind, entries in inventory.items():
        result[kind] = [
            {
                "provider_id": entry["provider_id"],
                "model": entry["model"],
            }
            for entry in entries
            if entry.get("provider_id") in provider_ids
        ]
    return result


def _secrets_for_export(
    adapter: _ApiSettingsStorageAdapter,
    providers: List[Dict[str, Any]],
) -> Dict[str, Dict[str, str]]:
    secrets = {}
    for provider in providers:
        provider_id = str(provider.get("id") or "").strip().lower()
        if not provider_id:
            continue
        item = {}
        api_keys = (
            list(adapter.provider_api_keys(provider_id) or [])
            if callable(adapter.provider_api_keys)
            else []
        )
        api_key = api_keys[0] if api_keys else adapter.provider_api_key(provider_id)
        if api_key:
            item["api_key"] = api_key
        if len(api_keys) > 1:
            item["api_keys"] = api_keys
        if provider_id == "volcengine":
            access_key = adapter.volcengine_access_key()
            secret_key = adapter.volcengine_secret_key()
            if access_key:
                item["access_key_id"] = access_key
            if secret_key:
                item["secret_access_key"] = secret_key
        if item:
            secrets[provider_id] = item
    return secrets


def _export_package(
    adapter: _ApiSettingsStorageAdapter,
    password: str,
    *, complete: bool = False,
) -> bytes:
    """Collect and encrypt one complete, internally consistent settings package."""

    with adapter.mutation_lock, (adapter.capability_lock or nullcontext()):
        all_providers = adapter.load_providers()
        providers = (_complete_providers(all_providers) if complete
                     else _exportable_providers(all_providers))
        if not providers:
            raise ApiSettingsTransferError("api.noProvidersToExport")
        provider_ids = {provider["id"] for provider in providers}
        payload = {
            "schema": "infinite-canvas.api-settings",
            "version": 2 if complete else 1,
            "app_version": adapter.current_app_version(),
            "exported_at": adapter.now_ms(),
            "providers": providers,
            "model_order": _model_order_for_export(adapter, providers),
            "secrets": _secrets_for_export(adapter, _exportable_providers(providers)),
        }
        if complete:
            inventory = _complete_inventory(adapter, providers)
            payload["model_order"] = {
                kind: [{"provider_id": e["provider_id"], "model": e["model"],
                        "visible": e.get("visible", True)} for e in entries]
                for kind, entries in inventory.items()
            }
            payload["capabilities"] = _required_adapter_dependency(
                adapter.export_capabilities, "export_capabilities"
            )(providers)
    return _encrypt_payload(payload, password)


def _required_adapter_dependency(
    value: Optional[Callable[..., Any]],
    name: str,
) -> Callable[..., Any]:
    if value is None:
        raise RuntimeError(f"API settings adapter is missing {name}")
    return value


def _complete_providers(providers):
    # CLI model choices travel; CLI connections, executable paths and sessions do not.
    result = [copy.deepcopy(p) if _exportable_provider(p) else _split_provider(p)[0]
              for p in providers]
    for provider in result:
        provider.setdefault("model_names", {})
        for field in ("image_models", "video_models", "chat_models"):
            provider.setdefault(field, [])
    return result


def _complete_inventory(adapter, providers):
    # Disabled providers still belong in a backup.
    return adapter.available_models([{**p, "enabled": True} for p in providers])


def _merge_complete_providers(current, imported):
    current_by_id = {p["id"]: p for p in current}
    for provider in imported:
        previous = current_by_id.get(provider["id"])
        if previous and previous.get("protocol") != provider.get("protocol"):
            raise ApiSettingsTransferError("api.backupProtocolConflict")
    imported_by_id = {p["id"]: p for p in imported}
    merged = []
    for previous in current:
        incoming = imported_by_id.get(previous["id"])
        if incoming is None:
            merged.append(previous)
        elif not _exportable_provider(incoming):
            merged.append({**previous, **incoming})
        else:
            merged.append(incoming)
    merged.extend(p for p in imported if p["id"] not in current_by_id)
    primary = next((p["id"] for p in reversed(imported) if p.get("primary")), None)
    if primary:
        for provider in merged:
            provider["primary"] = provider["id"] == primary
    return merged


def _inventory_model_ids(entries):
    """Use the available-model authority for canonical and legacy identities."""
    return {(entry["provider_id"], model): entry["id"]
            for entry in entries for model in {entry["model"], *entry.get("aliases", [])}}


def _validate_complete_order(adapter, payload, imported):
    fields = {"image": "image_models", "video": "video_models", "text": "chat_models"}
    order = payload.get("model_order")
    if not isinstance(order, dict) or set(order) != set(fields):
        raise ApiSettingsTransferError("api.invalidBackup")
    inventory = _complete_inventory(adapter, imported)
    for kind in fields:
        lookup = _inventory_model_ids(inventory[kind])
        expected = {entry["id"] for entry in inventory[kind]}
        entries = order[kind]
        seen, seen_models = set(), set()
        if not isinstance(entries, list):
            raise ApiSettingsTransferError("api.invalidBackup")
        for entry in entries:
            if not isinstance(entry, dict) or type(entry.get("visible")) is not bool:
                raise ApiSettingsTransferError("api.invalidBackup")
            key = (entry.get("provider_id"), entry.get("model"))
            if not all(isinstance(value, str) for value in key) or key not in lookup or key in seen:
                raise ApiSettingsTransferError("api.invalidBackup")
            seen.add(key)
            seen_models.add(lookup[key])
        # Older packages listed every raw alias. New exports list each logical
        # model once; both must cover exactly the configured logical inventory.
        if seen_models != expected:
            raise ApiSettingsTransferError("api.invalidBackup")


def _restore_complete_order(adapter, payload, imported, merged):
    imported_ids = {p["id"] for p in imported}
    inventory = _complete_inventory(adapter, merged)
    settings = {"hidden": {}}
    for kind, entries in inventory.items():
        lookup = _inventory_model_ids(entries)
        incoming = payload["model_order"][kind]
        settings[kind] = list(dict.fromkeys(lookup[(e["provider_id"], e["model"])] for e in incoming))
        # Match the model-list merge rule: a legacy hidden alias keeps the
        # logical model hidden, regardless of another alias's visible setting.
        settings["hidden"][kind] = list(dict.fromkeys(lookup[(e["provider_id"], e["model"])]
                                    for e in incoming if not e["visible"]))
        for entry in entries:
            if entry["provider_id"] not in imported_ids:
                settings[kind].append(entry["id"])
                if entry.get("visible") is False:
                    settings["hidden"][kind].append(entry["id"])
    _required_adapter_dependency(adapter.save_model_settings, "save_model_settings")(settings)


def _normalize_imported_settings(
    adapter: _ApiSettingsStorageAdapter,
    payload: Dict[str, Any],
) -> List[Dict[str, Any]]:
    try:
        supported_version = type(payload.get("version")) is int and payload["version"] in (1, 2)
    except (AttributeError, TypeError, ValueError):
        supported_version = False
    if (
        not isinstance(payload, dict)
        or payload.get("schema") != "infinite-canvas.api-settings"
        or not supported_version
    ):
        raise ApiSettingsTransferError("不支持的 API 设置内容版本")
    raw_providers = payload.get("providers") or []
    if not isinstance(raw_providers, list) or len(raw_providers) > 100:
        raise ApiSettingsTransferError("API 平台列表格式不正确")
    normalize_provider = _required_adapter_dependency(
        adapter.normalize_provider,
        "normalize_provider",
    )
    providers = []
    seen = set()
    complete = payload.get("version") == 2
    if complete and not isinstance(payload.get("secrets"), dict):
        raise ApiSettingsTransferError("api.invalidBackup")
    for raw in raw_providers:
        if complete and not isinstance(raw, dict):
            raise ApiSettingsTransferError("api.invalidBackup")
        if not isinstance(raw, dict) or (not complete and not _exportable_provider(raw)):
            continue
        if complete:
            for field in ("image_models", "video_models", "chat_models"):
                values = raw.get(field)
                if (not isinstance(values, list) or not all(isinstance(v, str) and v.strip() for v in values)
                        or len(values) != len(set(values))):
                    raise ApiSettingsTransferError("api.invalidBackup")
            names = raw.get("model_names")
            if not isinstance(names, dict) or not all(isinstance(v, str) and v.strip() for v in names.values()):
                raise ApiSettingsTransferError("api.invalidBackup")
        provider = normalize_provider(raw)
        if not complete and not _exportable_provider(provider):
            continue
        if provider["id"] in seen:
            raise ApiSettingsTransferError(
                f"API 设置包内平台 ID 重复：{provider['id']}"
            )
        seen.add(provider["id"])
        providers.append(provider)
    if complete:
        providers = _complete_providers(providers)
    if not providers:
        raise ApiSettingsTransferError(
            "api.emptyBackup" if complete else "API 设置包中没有可导入的非 CLI 平台"
        )
    return providers


def _merge_imported_providers(
    current: List[Dict[str, Any]],
    imported: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    current = [dict(item) for item in current]
    imported = [dict(item) for item in imported]
    cli_primary_exists = any(
        item.get("primary") and not _exportable_provider(item)
        for item in current
    )
    if cli_primary_exists:
        for item in imported:
            item["primary"] = False
    imported_by_id = {item["id"]: item for item in imported}
    merged = [
        (
            item
            if not _exportable_provider(item)
            else imported_by_id.get(str(item.get("id") or ""), item)
        )
        for item in current
    ]
    existing_ids = {
        str(item.get("id") or "")
        for item in current
        if isinstance(item, dict)
    }
    merged.extend(
        item for item in imported if item["id"] not in existing_ids
    )
    imported_primary = next(
        (item["id"] for item in reversed(imported) if item.get("primary")),
        "",
    )
    if imported_primary:
        for item in merged:
            if _exportable_provider(item):
                item["primary"] = item.get("id") == imported_primary
    return merged


def _without_local_cli_collisions(
    current: List[Dict[str, Any]],
    imported: List[Dict[str, Any]],
) -> List[Dict[str, Any]]:
    protected_ids = {
        str(item.get("id") or "")
        for item in current
        if isinstance(item, dict) and not _exportable_provider(item)
    }
    return [
        item for item in imported if item.get("id") not in protected_ids
    ]


def _provider_key_env(provider_id: str) -> str:
    if provider_id == "comfly":
        return "COMFLY_API_KEY"
    if provider_id == "volcengine":
        return "ARK_API_KEY"
    normalized = re.sub(r"[^A-Za-z0-9]", "_", provider_id).upper()
    return f"API_PROVIDER_{normalized}_KEY"


def _provider_extra_keys_env(provider_id: str) -> str:
    return f"{_provider_key_env(provider_id)}S"


def _imported_env_updates(
    providers: List[Dict[str, Any]],
    secrets: object,
) -> Dict[str, str]:
    from .provider_key_pool import deduplicate_api_keys, encode_extra_api_keys

    def imported_secret(value: object, label: str) -> str:
        text = str(value or "").strip()
        if len(text) > 8192 or any(ord(char) < 32 for char in text):
            raise ApiSettingsTransferError(f"{label}格式不正确")
        return text

    provider_ids = {provider["id"] for provider in providers}
    updates = {}
    if not isinstance(secrets, dict):
        return updates
    for provider_id, raw in secrets.items():
        provider_id = str(provider_id or "").strip().lower()
        if provider_id not in provider_ids or not isinstance(raw, dict):
            continue
        raw_keys = raw.get("api_keys")
        collected_keys: List[str] = []
        if isinstance(raw_keys, list):
            for entry in raw_keys:
                cleaned = imported_secret(entry, f"{provider_id} API Key")
                if cleaned:
                    collected_keys.append(cleaned)
        api_key = imported_secret(
            raw.get("api_key"),
            f"{provider_id} API Key",
        )
        if api_key:
            collected_keys = [api_key, *collected_keys]
        collected_keys = deduplicate_api_keys(collected_keys)
        if collected_keys:
            updates[_provider_key_env(provider_id)] = collected_keys[0]
            updates[_provider_extra_keys_env(provider_id)] = encode_extra_api_keys(
                collected_keys[1:]
            )
        if provider_id == "volcengine":
            access_key = imported_secret(
                raw.get("access_key_id"),
                "火山引擎 Access Key",
            )
            secret_key = imported_secret(
                raw.get("secret_access_key"),
                "火山引擎 Secret Key",
            )
            if access_key:
                updates["VOLCENGINE_ACCESS_KEY_ID"] = access_key
            if secret_key:
                updates["VOLCENGINE_SECRET_ACCESS_KEY"] = secret_key
    return updates


def _imported_model_order(
    adapter: _ApiSettingsStorageAdapter,
    payload: Dict[str, Any],
    providers: List[Dict[str, Any]],
) -> Dict[str, List[str]]:
    raw_order = payload.get("model_order") or {}
    imported_ids = {provider["id"] for provider in providers}
    load_model_order = _required_adapter_dependency(
        adapter.load_model_order,
        "load_model_order",
    )
    current_order = load_model_order()
    inventory = adapter.available_models(None)
    lookup = {
        (entry["provider_id"], entry["model"]): entry["id"]
        for entries in inventory.values()
        for entry in entries
    }
    imported_inventory_ids = {
        entry["id"]
        for entries in inventory.values()
        for entry in entries
        if entry["provider_id"] in imported_ids
    }
    result = {}
    for kind in ("image", "video", "text"):
        values = raw_order.get(kind) if isinstance(raw_order, dict) else []
        selected = []
        for value in values if isinstance(values, list) else []:
            if not isinstance(value, dict):
                continue
            key = (
                str(value.get("provider_id") or "").strip(),
                str(value.get("model") or "").strip(),
            )
            model_id = lookup.get(key)
            if (
                key[0] in imported_ids
                and model_id
                and model_id not in selected
            ):
                selected.append(model_id)
        selected.extend(
            model_id
            for model_id in current_order.get(kind, [])
            if model_id not in imported_inventory_ids
            and model_id not in selected
        )
        result[kind] = selected
    return result


def _read_file_snapshot(path: str) -> _FileSnapshot:
    try:
        with open(path, "rb") as source:
            return _FileSnapshot(
                content=source.read(),
                mode=os.stat(path).st_mode & 0o777,
            )
    except FileNotFoundError:
        return _FileSnapshot(content=None, mode=None)


def _write_file_snapshot(path: str, snapshot: _FileSnapshot) -> None:
    if snapshot.content is None:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = (
        f"{path}.api-import-rollback-{uuid.uuid4().hex}.tmp"
    )
    try:
        with open(temporary, "wb") as output:
            output.write(snapshot.content)
            output.flush()
            os.fsync(output.fileno())
        if snapshot.mode is not None:
            try:
                os.chmod(temporary, snapshot.mode)
            except OSError:
                pass
        os.replace(temporary, path)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


def _import_api_settings_payload(
    adapter: _ApiSettingsStorageAdapter,
    payload: Dict[str, Any],
) -> Dict[str, Any]:
    imported = _normalize_imported_settings(adapter, payload)
    current = adapter.load_providers()
    complete = payload.get("version") == 2
    if not complete:
        imported = _without_local_cli_collisions(current, imported)
    capabilities = []
    if complete:
        _validate_complete_order(adapter, payload, imported)
        capabilities = _required_adapter_dependency(
            adapter.validate_capabilities, "validate_capabilities"
        )(payload.get("capabilities"), imported)
    if not imported:
        raise ApiSettingsTransferError(
            "API 设置包中的平台与本机 CLI 平台 ID 冲突，未导入任何内容"
        )
    current_ids = {
        str(item.get("id") or "")
        for item in current
        if isinstance(item, dict)
    }
    added = [
        {"id": item["id"], "name": item["name"]}
        for item in imported
        if item["id"] not in current_ids
    ]
    updated = [
        {"id": item["id"], "name": item["name"]}
        for item in imported
        if item["id"] in current_ids
    ]
    merged = (_merge_complete_providers(current, imported) if complete
              else _merge_imported_providers(current, imported))
    env_updates = _imported_env_updates(
        _exportable_providers(imported),
        payload.get("secrets"),
    )
    # Older backups can carry a key without a URL. A preset added by
    # normalization is not evidence that this key belongs to that origin.
    supplied_urls = {
        str(item.get("id") or "").strip().lower()
        for item in payload["providers"]
        if isinstance(item, dict) and str(item.get("base_url") or "").strip()
    }
    for provider in imported:
        if provider.get("base_url") and provider["id"] not in supplied_urls:
            env_updates.pop(_provider_key_env(provider["id"]), None)
    environment = adapter.environment if adapter.environment is not None else os.environ
    # Saving the merged addresses can detach a key absent from the backup.
    affected_keys = set(env_updates) | {_provider_key_env(item["id"]) for item in merged}
    env_before = {key: environment.get(key) for key in affected_keys}
    transaction_paths = _required_adapter_dependency(
        adapter.transaction_paths,
        "transaction_paths",
    )
    snapshots = {
        path: _read_file_snapshot(path)
        for path in transaction_paths()
    }
    save_providers = _required_adapter_dependency(
        adapter.save_providers,
        "save_providers",
    )
    update_env_values = _required_adapter_dependency(
        adapter.update_env_values,
        "update_env_values",
    )
    reload_env_globals = _required_adapter_dependency(
        adapter.reload_env_globals,
        "reload_env_globals",
    )
    save_model_order = _required_adapter_dependency(
        adapter.save_model_order,
        "save_model_order",
    )
    public_providers = _required_adapter_dependency(
        adapter.public_providers,
        "public_providers",
    )
    try:
        save_providers(merged)
        if env_updates:
            update_env_values(env_updates)
            reload_env_globals()
        if complete:
            _restore_complete_order(adapter, payload, imported, merged)
        else:
            save_model_order(_imported_model_order(adapter, payload, imported))
        providers = public_providers()
        if complete:
            _required_adapter_dependency(adapter.import_capabilities, "import_capabilities")(capabilities)
    except Exception as import_error:
        rollback_errors = []
        for path, snapshot in snapshots.items():
            try:
                _write_file_snapshot(path, snapshot)
            except Exception as exc:
                rollback_errors.append(exc)
        for key, value in env_before.items():
            try:
                if value is None:
                    environment.pop(key, None)
                else:
                    environment[key] = value
            except Exception as exc:
                rollback_errors.append(exc)
        try:
            reload_env_globals()
            if complete and adapter.refresh_capabilities:
                adapter.refresh_capabilities()
        except Exception as exc:
            rollback_errors.append(exc)
        if rollback_errors:
            raise RuntimeError(
                "导入 API 设置失败，且无法完整恢复原设置"
            ) from import_error
        raise
    return {
        "imported": [
            {"id": item["id"], "name": item["name"]}
            for item in imported
        ],
        "added": added,
        "updated": updated,
        "providers": providers,
    }


def _import_package(
    adapter: _ApiSettingsStorageAdapter,
    package: bytes,
    password: str,
) -> Dict[str, Any]:
    """Decrypt, validate, merge, and persist one complete settings package."""

    payload = _decrypt_payload(package, password)
    with adapter.mutation_lock, (adapter.capability_lock or nullcontext()):
        return _import_api_settings_payload(adapter, payload)


def _password_bytes(password: str) -> bytes:
    value = str(password or "")
    if len(value) < 8:
        raise ApiSettingsTransferError("加密密码至少需要 8 个字符")
    if len(value) > 256:
        raise ApiSettingsTransferError("加密密码不能超过 256 个字符")
    return value.encode("utf-8")


def _active_scrypt_n() -> int:
    if os.environ.get("INFINITE_CANVAS_FAST_TEST_KDF") == "1":
        return 2**10
    return SCRYPT_N


def _derive_key(password: str, salt: bytes, scrypt_n: int | None = None) -> bytes:
    password_bytes = _password_bytes(password)
    effective_n = _active_scrypt_n() if scrypt_n is None else scrypt_n
    try:
        return Scrypt(
            salt=salt,
            length=32,
            n=effective_n,
            r=SCRYPT_R,
            p=SCRYPT_P,
        ).derive(password_bytes)
    except (ValueError, TypeError) as exc:
        raise ApiSettingsTransferError("当前设备无法完成安全密钥派生") from exc


def _encrypt_payload(
    payload: Dict[str, Any], password: str
) -> bytes:
    if not isinstance(payload, dict):
        raise ApiSettingsTransferError("导出内容格式不正确")
    plaintext = json.dumps(
        payload,
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    salt = os.urandom(16)
    nonce = os.urandom(12)
    scrypt_n = _active_scrypt_n()
    key = _derive_key(password, salt, scrypt_n=scrypt_n)
    ciphertext = AESGCM(key).encrypt(nonce, plaintext, PACKAGE_AAD)
    envelope = {
        "format": PACKAGE_FORMAT,
        "version": PACKAGE_VERSION,
        "kdf": {
            "name": "scrypt",
            "n": scrypt_n,
            "r": SCRYPT_R,
            "p": SCRYPT_P,
            "salt": base64.b64encode(salt).decode("ascii"),
        },
        "cipher": {
            "name": "AES-256-GCM",
            "nonce": base64.b64encode(nonce).decode("ascii"),
        },
        "ciphertext": base64.b64encode(ciphertext).decode("ascii"),
    }
    encoded = json.dumps(
        envelope,
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    if len(encoded) > MAX_PACKAGE_BYTES:
        raise ApiSettingsTransferError("API 设置包过大，无法安全导出")
    return encoded


def _decode_b64(value: object, label: str) -> bytes:
    try:
        return base64.b64decode(str(value or ""), validate=True)
    except (ValueError, TypeError) as exc:
        raise ApiSettingsTransferError(f"{label}格式损坏") from exc


def _supported_integer(value: object, expected: int) -> bool:
    try:
        return int(value or 0) == expected
    except (TypeError, ValueError):
        return False


def _decrypt_payload(
    package: bytes, password: str
) -> Dict[str, Any]:
    if not package or len(package) > MAX_PACKAGE_BYTES:
        raise ApiSettingsTransferError("API 设置包为空或超过大小限制")
    try:
        envelope = json.loads(package.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, TypeError) as exc:
        raise ApiSettingsTransferError("不是有效的 .icapi 加密包") from exc
    if (
        not isinstance(envelope, dict)
        or envelope.get("format") != PACKAGE_FORMAT
        or not _supported_integer(
            envelope.get("version"), PACKAGE_VERSION
        )
    ):
        raise ApiSettingsTransferError("不支持的 API 设置包格式或版本")
    kdf = envelope.get("kdf") or {}
    cipher = envelope.get("cipher") or {}
    scrypt_n = _active_scrypt_n()
    if (
        not isinstance(kdf, dict)
        or not isinstance(cipher, dict)
        or kdf.get("name") != "scrypt"
        or not _supported_integer(kdf.get("n"), scrypt_n)
        or not _supported_integer(kdf.get("r"), SCRYPT_R)
        or not _supported_integer(kdf.get("p"), SCRYPT_P)
        or cipher.get("name") != "AES-256-GCM"
    ):
        raise ApiSettingsTransferError("API 设置包使用了不支持的加密参数")
    salt = _decode_b64(kdf.get("salt"), "Salt")
    nonce = _decode_b64(cipher.get("nonce"), "Nonce")
    ciphertext = _decode_b64(envelope.get("ciphertext"), "密文")
    if len(salt) != 16 or len(nonce) != 12:
        raise ApiSettingsTransferError("API 设置包加密参数损坏")
    try:
        plaintext = AESGCM(_derive_key(password, salt, scrypt_n=scrypt_n)).decrypt(
            nonce, ciphertext, PACKAGE_AAD
        )
    except InvalidTag as exc:
        raise ApiSettingsTransferError("密码错误，或 API 设置包已损坏") from exc
    try:
        payload = json.loads(plaintext.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, TypeError) as exc:
        raise ApiSettingsTransferError("API 设置包内容损坏") from exc
    if not isinstance(payload, dict):
        raise ApiSettingsTransferError("API 设置包内容格式不正确")
    return payload


__all__ = [
    "ApiSettingsTransferError",
    "ApiSettingsPackage",
    "MAX_PACKAGE_BYTES",
]

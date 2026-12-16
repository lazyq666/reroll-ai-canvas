"""Typed application-owned ports for provider modules."""
from __future__ import annotations

import functools
import importlib
import inspect
from collections.abc import Mapping
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, fields
from typing import Any


@dataclass(frozen=True)
class _LivePortValue:
    namespace: Mapping[str, Any]
    name: str

    def resolve(self) -> Any:
        return self.namespace[self.name]


class _LiveNamespace(Mapping[str, Any]):
    """Keep explicit typed fields while resolving their values at call time."""

    def __init__(self, namespace: Mapping[str, Any]) -> None:
        self._namespace = namespace

    def __getitem__(self, name: str) -> _LivePortValue:
        if name not in self._namespace:
            raise KeyError(name)
        return _LivePortValue(self._namespace, name)

    def __iter__(self):
        return iter(self._namespace)

    def __len__(self) -> int:
        return len(self._namespace)


class DynamicPorts:
    """Resolve one explicit port set from the active application binding."""

    def __init__(self, name: str) -> None:
        self._default: Any = None
        self._current: ContextVar[Any] = ContextVar(
            f"infinite_canvas_provider_ports_{name}", default=None
        )

    def configure(self, ports: Any) -> None:
        self._default = ports

    @contextmanager
    def bind(self, ports: Any):
        token = self._current.set(ports)
        try:
            yield
        finally:
            self._current.reset(token)

    def __getattr__(self, name: str) -> Any:
        ports = self._current.get() or self._default
        if ports is None:
            raise RuntimeError("provider ports are not configured")
        value = getattr(ports, name)
        return value.resolve() if isinstance(value, _LivePortValue) else value


@dataclass(frozen=True)
class HttpPorts:
    AI_API_KEY: Any
    AI_BASE_URL: Any
    AI_REQUEST_TIMEOUT: Any
    APIMART_IMAGE_INITIAL_POLL_DELAY: Any
    APIMART_IMAGE_POLL_INTERVAL: Any
    APIMART_IMAGE_TASK_TIMEOUT: Any
    APIMART_UPLOAD_RETRY_ATTEMPTS: Any
    AVATAR_SUPPORTED_PLATFORMS: Any
    AVATAR_TASK_DONE_STATUSES: Any
    AVATAR_TASK_FAIL_STATUSES: Any
    BASE_DIR: Any
    CHAT_MODEL: Any
    CHAT_RATIO_SIZE_OPTIONS: Any
    CanvasVideoRequest: Any
    FIXED_PROTOCOL_PROVIDER_IDS: Any
    GPT_IMAGE2_MAX_EDGE: Any
    GPT_IMAGE2_MAX_PIXELS: Any
    GPT_IMAGE2_MIN_PIXELS: Any
    IMAGE_BASE64_KEY_HINTS: Any
    IMAGE_CONTAINER_KEY_HINTS: Any
    IMAGE_OUTPUT_KEY_HINTS: Any
    IMAGE_POLL_INTERVAL: Any
    IMAGE_TASK_FAILED_STATUSES: Any
    IMAGE_TASK_SUCCESS_STATUSES: Any
    IMAGE_TASK_TIMEOUT: Any
    ONLINE_IMAGE_REFERENCE_MAX: Any
    PER_MODEL_PROTOCOL_OPTIONS: Any
    PUBLIC_BASE_URL: Any
    PUBLIC_MEDIA_BASE_URL: Any
    RESPONSES_POLL_INTERVAL: Any
    RESPONSES_POLL_MAX_SECONDS: Any
    RESPONSES_REJECT_STATUSES: Any
    STATIC_DIR: Any
    VIDEO_POLL_TIMEOUT: Any
    VIDEO_TASK_FAILURE_STATUSES: Any
    VIDEO_TASK_SUCCESS_STATUSES: Any
    VIDEO_URL_KEYS: Any
    VOLCENGINE_ARK_ASSET_HOST: Any
    VOLCENGINE_ARK_ASSET_REGION: Any
    VOLCENGINE_ARK_ASSET_SERVICE: Any
    VOLCENGINE_ARK_ASSET_VERSION: Any
    VOLCENGINE_MAX_EDGE: Any
    VOLCENGINE_MIN_EDGE: Any
    VOLCENGINE_MIN_PIXELS: Any
    VOLCENGINE_RATIO_CHOICES: Any
    bearer_auth_value: Any
    content_type_for_path: Any
    generation_output_directory: Any
    get_api_provider: Any
    load_api_providers: Any
    locked_recommended_provider_rule: Any
    model_list_from_values: Any
    normalize_image_request_mode: Any
    normalize_provider: Any
    now_ms: Any
    openai_compatible_api_root: Any
    output_file_from_url: Any
    output_path_for: Any
    output_url_for: Any
    provider_endpoint_url: Any
    provider_env_key_value: Any
    read_api_env_value: Any
    reference_to_data_url: Any
    resolved_image_capability: Any
    save_api_providers: Any
    volcengine_access_key_value: Any
    volcengine_secret_key_value: Any

@dataclass(frozen=True)
class CliPorts:
    AGY_ACCOUNTS: Any
    BASE_DIR: Any
    CHAT_RATIO_SIZE_OPTIONS: Any
    CODEX_DEFAULT_CHAT_MODELS: Any
    CODEX_DEFAULT_IMAGE_MODELS: Any
    CODEX_DEFAULT_TIMEOUT: Any
    CanvasVideoRequest: Any
    CodexHelpRequest: Any
    GEMINI_CLI_DEFAULT_CHAT_MODELS: Any
    GEMINI_CLI_DEFAULT_IMAGE_MODELS: Any
    GEMINI_CLI_DEFAULT_TIMEOUT: Any
    GPT_IMAGE2_MAX_EDGE: Any
    GPT_IMAGE2_MAX_PIXELS: Any
    GeminiCliHelpRequest: Any
    JIMENG_DEFAULT_IMAGE_MODELS: Any
    JIMENG_DEFAULT_POLL_SECONDS: Any
    JIMENG_DEFAULT_VIDEO_MODELS: Any
    JIMENG_IMAGE2IMAGE_MODELS: Any
    JIMENG_LOGIN_SESSION: Any
    JIMENG_MIN_CLI_VERSION: Any
    JIMENG_RATIO_CHOICES: Any
    JIMENG_TEXT2IMAGE_MODELS: Any
    JIMENG_VIDEO_1080P_MODELS: Any
    JIMENG_WSL_DETECTION: Any
    JimengHelpRequest: Any
    JimengPendingError: Any
    JimengQueryMediaRequest: Any
    MAX_HISTORY_MESSAGES: Any
    ONLINE_IMAGE_REFERENCE_MAX: Any
    content_type_for_path: Any
    generation_output_directory: Any
    model_list_from_values: Any
    output_file_from_url: Any
    output_path_for: Any
    output_url_for: Any
    read_api_env_value: Any

@dataclass(frozen=True)
class InspectorPorts:
    AGNES_DEFAULT_VIDEO_MODELS: Any
    JIMENG_DEFAULT_IMAGE_MODELS: Any
    JIMENG_DEFAULT_VIDEO_MODELS: Any
    SUPPORTED_PROVIDER_PROTOCOLS: Any
    TestConnectionPayload: Any
    apply_locked_recommended_model_rules: Any
    bearer_auth_value: Any
    get_api_provider_exact: Any
    normalize_image_request_mode: Any
    openai_compatible_api_root: Any
    provider_env_key_value: Any
    provider_inspection_api_key: Any


@dataclass(frozen=True)
class ProviderPorts:
    http_impl: HttpPorts
    cli_impl: CliPorts
    inspection_impl: InspectorPorts

    @classmethod
    def from_namespace(cls, namespace: Mapping[str, Any]) -> "ProviderPorts":
        namespace = _LiveNamespace(namespace)
        def build(port_cls):
            return port_cls(**{item.name: namespace[item.name] for item in fields(port_cls)})
        return cls(
            http_impl=build(HttpPorts),
            cli_impl=build(CliPorts),
            inspection_impl=build(InspectorPorts),
        )


def install_provider_ports(ports: ProviderPorts) -> None:
    importlib.import_module('.http_impl', __package__).configure_ports(ports.http_impl)
    importlib.import_module('.cli_impl', __package__).configure_ports(ports.cli_impl)
    importlib.import_module('.inspection_impl', __package__).configure_ports(ports.inspection_impl)


class _BoundProviderImplementation:
    """Per-application facade over shared implementation modules."""

    def __init__(self, implementation: Any, ports: ProviderPorts) -> None:
        self._implementation = implementation
        self._ports = ports
        self._cache: dict[str, Any] = {}

    @contextmanager
    def _scope(self):
        bindings = (
            ("http_impl", self._ports.http_impl),
            ("cli_impl", self._ports.cli_impl),
            ("inspection_impl", self._ports.inspection_impl),
        )
        with ExitStack() as stack:
            for module_name, ports in bindings:
                module = importlib.import_module(f".{module_name}", __package__)
                stack.enter_context(module.bind_ports(ports))
            yield

    def __getattr__(self, name: str) -> Any:
        target = getattr(self._implementation, name)
        if not callable(target):
            return target
        cached = self._cache.get(name)
        if cached is not None:
            return cached

        def call(*args, **kwargs):
            with self._scope():
                result = target(*args, **kwargs)
            if inspect.isawaitable(result):
                async def await_result():
                    with self._scope():
                        return await result

                return await_result()
            if inspect.isasyncgen(result):
                async def iterate_async():
                    with self._scope():
                        async for item in result:
                            yield item

                return iterate_async()
            if inspect.isgenerator(result):
                def iterate():
                    with self._scope():
                        yield from result

                return iterate()
            return result

        signature_target = target
        category_exports = getattr(
            self._implementation, "_CATEGORY_EXPORTS", {}
        )
        module_name = (
            category_exports.get(name)
            if isinstance(category_exports, Mapping)
            else None
        )
        if module_name:
            module = importlib.import_module(
                f".{module_name}", __package__
            )
            concrete_target = getattr(module, name, None)
            if callable(concrete_target):
                signature_target = concrete_target
        functools.update_wrapper(call, signature_target)
        self._cache[name] = call
        return call


def bind_provider_implementation(
    implementation: Any, ports: ProviderPorts
) -> Any:
    return _BoundProviderImplementation(implementation, ports)

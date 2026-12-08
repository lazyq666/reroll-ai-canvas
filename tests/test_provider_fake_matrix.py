import asyncio
import unittest
from unittest.mock import AsyncMock

from fastapi import HTTPException

from infinite_canvas.providers import (
    Capability,
    Completed,
    Failed,
    Pending,
    ProviderCapabilityError,
)
from infinite_canvas.providers.runtime import (
    ImageExecutors,
    ProviderRuntime,
    RecoveryExecutors,
    build_image_registry,
    build_recovery_registry,
)


PROVIDERS = {
    "cli": {"id": "cli", "protocol": "codex"},
    "async-http": {"id": "async-http", "protocol": "openai"},
}


class ProviderFakeContractMatrixTests(unittest.TestCase):
    def test_non_quality_routes_accept_legacy_values_but_reject_extended_values(self):
        for protocol in ("codex", "gemini-cli", "jimeng", "gemini", "volcengine"):
            for quality in ("auto", "low", "medium", "high", "xhigh", "max"):
                with self.subTest(protocol=protocol, quality=quality):
                    executor = AsyncMock(return_value="/assets/generated.png")
                    registry = build_image_registry(ImageExecutors(
                        http=executor, codex=executor,
                        gemini_cli=executor, jimeng=executor,
                        gemini_native=executor, volcengine=executor,
                    ))
                    provider = {"id": protocol, "protocol": protocol}
                    runtime = ProviderRuntime(provider_lookup=lambda _: provider, image_registry=registry)
                    request = runtime.execute_image(
                        "test", "1536x2048", quality, "image-model",
                        [{"url": "/assets/reference.png"}], protocol,
                    )
                    if quality in ("xhigh", "max"):
                        with self.assertRaises(HTTPException) as caught:
                            asyncio.run(request)
                        self.assertEqual({"code": "parameter_value", "field": "quality"}, caught.exception.detail)
                        executor.assert_not_awaited()
                    else:
                        self.assertIsInstance(asyncio.run(request), Completed)
                        executor.assert_awaited_once_with(
                            "test", "1536x2048", "image-model",
                            [{"url": "/assets/reference.png"}], provider,
                        )

    def test_provider_contract_matrix(self):
        cases = [
            ("cli", "success", "image", "codex", Completed),
            ("cli", "failure", "image", "codex", RuntimeError),
            ("cli", "timeout", "image", "codex", asyncio.TimeoutError),
            (
                "cli",
                "recovery",
                "unsupported-recovery",
                "",
                ProviderCapabilityError,
            ),
            (
                "cli",
                "unsupported",
                "unsupported-capability",
                "",
                ProviderCapabilityError,
            ),
            ("async-http", "success", "image", "http", Completed),
            ("async-http", "failure", "image", "http", RuntimeError),
            (
                "async-http",
                "timeout",
                "image",
                "http",
                asyncio.TimeoutError,
            ),
            (
                "async-http",
                "recovery",
                "recovery",
                "http",
                Completed,
            ),
            (
                "async-http",
                "unsupported",
                "unsupported-capability",
                "",
                ProviderCapabilityError,
            ),
        ]

        for category, scenario, path, operation, expected in cases:
            with self.subTest(
                provider=category, scenario=scenario, path=path
            ):
                calls = []
                provider = PROVIDERS[category]

                async def image_executor(name, *_args, **_kwargs):
                    calls.append(name)
                    if scenario == "failure":
                        raise RuntimeError(f"{name} failed")
                    if scenario == "timeout":
                        raise asyncio.TimeoutError(f"{name} timed out")
                    return {"url": f"https://fake/{name}.png"}

                def image(name):
                    async def execute(*args, **kwargs):
                        return await image_executor(
                            name, *args, **kwargs
                        )

                    return execute

                image_registry = build_image_registry(
                    ImageExecutors(
                        http=image("http"),
                        codex=image("codex"),
                        gemini_cli=image("gemini-cli"),
                        jimeng=image("jimeng"),
                        gemini_native=image("gemini-native"),
                        volcengine=image("volcengine"),
                    )
                )

                def recovery(name):
                    async def execute(_provider, task_id):
                        calls.append(name)
                        return {
                            "status": "succeeded",
                            "task_id": task_id,
                        }

                    return execute

                recovery_registry = build_recovery_registry(
                    RecoveryExecutors(
                        http=recovery("http"),
                    )
                )
                runtime = ProviderRuntime(
                    provider_lookup=lambda _provider_id: provider,
                    image_registry=image_registry,
                    recovery_registry=recovery_registry,
                )

                async def execute_case():
                    if path == "image":
                        return await runtime.execute_image(
                            "prompt",
                            "1024x1024",
                            "",
                            "fake-model",
                            provider_id=category,
                        )
                    if path == "recovery":
                        return await runtime.execute_recovery(
                            category, f"{category}-task"
                        )
                    if path == "unsupported-recovery":
                        return await runtime.execute_recovery(
                            category, f"{category}-task"
                        )
                    image_registry.select(provider, Capability.TEXT)
                    raise AssertionError("unsupported capability was selected")

                if isinstance(expected, type) and issubclass(
                    expected, BaseException
                ):
                    with self.assertRaises(expected):
                        asyncio.run(execute_case())
                    self.assertEqual(
                        []
                        if path.startswith("unsupported")
                        else [operation],
                        calls,
                    )
                else:
                    result = asyncio.run(execute_case())
                    self.assertIsInstance(result, expected)
                    self.assertEqual([operation], calls)


if __name__ == "__main__":
    unittest.main()

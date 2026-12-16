import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException

from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()

import main
from infinite_canvas.agent_api import AgentAPI
from infinite_canvas.agent_model_routing import LogicalModelRouter
from infinite_canvas.generation_runs import (
    GenerationEffectPorts,
    GenerationRuns,
    ImageRun,
    Inline,
    ProviderGenerationExecutor,
    WorkspaceGenerationEffects,
)
from infinite_canvas.provider_key_pool import (
    ProviderKeyPool,
    active_provider_key,
    decode_extra_api_keys,
    encode_extra_api_keys,
    key_fingerprint,
)
from infinite_canvas.providers import http_impl
from infinite_canvas.providers.core import Capability, Completed, Pending, ProviderAdapter, ProviderRegistry
from infinite_canvas.providers.runtime import ProviderOutput, ProviderRuntime
from tests.test_model_capabilities import catalog


ROOT = Path(__file__).resolve().parents[1]
MCP_DIR = ROOT / "tools" / "reroll-mcp"


class CapabilityCalibrationTests(unittest.TestCase):
    def test_gpt_image_2_openai_accepts_quality_but_not_transparent_background(self):
        registry = catalog()
        for operation in ("image.generate", "image.edit"):
            with self.subTest(operation=operation):
                cap = registry.resolve("openai", "gpt-image-2", operation)
                self.assertEqual("supported", cap["support_state"])
                self.assertEqual("maintained", cap["source"])
                self.assertFalse(cap["output"]["transparent_alpha"])
                self.assertEqual([False], cap["parameters"]["transparent_png"]["values"])
                self.assertTrue(cap["parameters"]["quality"]["editable"])
                self.assertEqual(["auto", "low", "medium", "high"], cap["parameters"]["quality"]["values"])

    def test_openai_and_apimart_gpt_image_26_are_supported_with_alpha_and_quality(self):
        registry = catalog()
        for provider, model, expected_qualities in [
            ("openai", "gpt-image-2.6-sunburst", ["auto", "low", "medium", "high"]),
            ("openai", "gpt-image-2.6-flare", ["auto", "low", "medium", "high"]),
            ("apimart", "gpt-image-2.6-sunburst", ["auto", "low", "medium", "high", "xhigh", "max"]),
            ("apimart", "gpt-image-2.6-flare", ["auto", "low", "medium", "high", "xhigh", "max"]),
        ]:
            with self.subTest(provider=provider, model=model):
                gen = registry.resolve(provider, model, "image.generate")
                edit = registry.resolve(provider, model, "image.edit")
                self.assertEqual("supported", gen["support_state"])
                self.assertEqual("maintained", gen["source"])
                self.assertTrue(gen["output"]["transparent_alpha"])
                self.assertTrue(gen["parameters"]["quality"]["visible"])
                self.assertTrue(gen["parameters"]["quality"]["editable"])
                self.assertEqual(expected_qualities, gen["parameters"]["quality"]["values"])
                self.assertEqual("supported", edit["support_state"])
                if provider == "apimart":
                    self.assertIn("svg", gen["parameters"]["output_format"]["values"])
                    self.assertNotIn("svg", edit["parameters"]["output_format"]["values"])

    def test_volcengine_and_apimart_video_models_are_supported(self):
        registry = catalog()
        for provider, model in [
            ("volcengine", "doubao-seedance-2-0-260128"),
            ("volcengine", "doubao-seedance-2-0-fast-260128"),
            ("apimart", "doubao-seedance-2.0"),
            ("apimart", "veo3.1"),
        ]:
            with self.subTest(provider=provider, model=model):
                cap = registry.resolve(provider, model, "video.generate")
                self.assertEqual("supported", cap["support_state"])
                self.assertEqual("maintained", cap["source"])

    def test_custom_named_providers_inherit_calibrated_capabilities_by_protocol(self):
        from infinite_canvas.model_capabilities import ModelCapabilityContext

        registry = catalog()
        relay = registry.resolve(
            "my-openai-relay",
            "gpt-image-2.6-sunburst",
            "image.generate",
            context=ModelCapabilityContext(protocol="openai"),
        )
        self.assertEqual("supported", relay["support_state"])
        self.assertEqual("maintained", relay["source"])
        self.assertTrue(relay["output"]["transparent_alpha"])
        self.assertTrue(relay["parameters"]["quality"]["visible"])
        self.assertTrue(relay["parameters"]["quality"]["editable"])

        # A third-party OpenAI-compatible endpoint has its own capability contract.
        relay_gpt2 = registry.resolve(
            "my-openai-relay", "gpt-image-2", "image.generate",
            context=ModelCapabilityContext(protocol="openai"),
        )
        self.assertTrue(relay_gpt2["output"]["transparent_alpha"])

        ark_img = registry.resolve(
            "my-ark",
            "doubao-seedream-5-0",
            "image.generate",
            context=ModelCapabilityContext(protocol="volcengine"),
        )
        self.assertEqual("supported", ark_img["support_state"])
        self.assertEqual(["2K", "4K"], ark_img["parameters"]["resolution_tier"]["values"])

        ark_vid = registry.resolve(
            "my-ark",
            "doubao-seedance-2-0-260128",
            "video.generate",
            context=ModelCapabilityContext(protocol="volcengine"),
        )
        self.assertEqual("supported", ark_vid["support_state"])

        # Exact provider entry still wins over protocol wildcard
        apimart_gpt2 = registry.resolve(
            "apimart",
            "gpt-image-2",
            "image.generate",
            context=ModelCapabilityContext(protocol="apimart"),
        )
        self.assertFalse(apimart_gpt2["output"]["transparent_alpha"])

    def test_apimart_fetch_discovery_exposes_visible_quality_alpha_and_formats(self):
        from infinite_canvas.model_capability_discovery import ApiMartModelsCapabilitySource
        from infinite_canvas.model_capability_workbench import ModelCapabilityWorkbench

        source = ApiMartModelsCapabilitySource(
            "apimart",
            "https://api.apimart.ai/v1/models?expand=parameters",
            [
                {
                    "model_id": "gpt-image-3-preview",
                    "category": "image",
                    "capability_tags": ["Text to Image", "Image to Image"],
                    "parameters": {
                        "input_schema": {
                            "properties": {
                                "size": {"type": "string", "enum": ["auto", "1:1", "16:9"]},
                                "resolution": {"type": "string", "enum": ["1k", "2k", "4k"], "default": "1k"},
                                "quality": {"type": "string", "enum": ["auto", "low", "high", "max"], "default": "auto"},
                                "background": {"type": "string", "enum": ["auto", "transparent"]},
                                "output_format": {"type": "string", "enum": ["png", "webp", "svg"], "default": "png"},
                                "image_urls": {"type": "array", "maxItems": 12},
                            }
                        }
                    },
                }
            ],
        )
        snapshot = asyncio.run(source.collect())
        with tempfile.TemporaryDirectory() as directory:
            wb_path = Path(directory) / "workbench.json"
            reg = catalog(published_path=wb_path)
            wb = ModelCapabilityWorkbench(wb_path)
            wb.apply_discovery(records=snapshot.records, catalog=reg, actor_id="admin-1")
            gen = reg.resolve("apimart", "gpt-image-3-preview", "image.generate")
            edit = reg.resolve("apimart", "gpt-image-3-preview", "image.edit")

            self.assertEqual("supported", gen["support_state"])
            self.assertTrue(gen["output"]["transparent_alpha"])
            self.assertEqual(["1K", "2K", "4K"], gen["parameters"]["resolution_tier"]["values"])
            self.assertTrue(gen["parameters"]["quality"]["visible"])
            self.assertTrue(gen["parameters"]["quality"]["editable"])
            self.assertEqual(["auto", "low", "high", "max"], gen["parameters"]["quality"]["values"])
            self.assertIn("svg", gen["parameters"]["output_format"]["values"])
            self.assertNotIn("svg", edit["parameters"]["output_format"]["values"])
            self.assertEqual(12, edit["inputs"]["image"]["maximum"])


class OpenAITransparentForwardingTests(unittest.IsolatedAsyncioTestCase):
    async def test_openai_image_forwards_transparent_background(self):
        provider = dict(id="openai", name="OpenAI", protocol="openai", base_url="https://api.openai.com")
        sent = []

        async def post(url, **kwargs):
            sent.append(kwargs.get("json"))
            return httpx.Response(
                200,
                request=httpx.Request("POST", url),
                json={"data": [{"url": "https://example.test/out.png"}]},
            )

        manager = AsyncMock()
        manager.__aenter__.return_value = SimpleNamespace(post=post)
        with (
            http_impl.bind_ports(main._PROVIDER_PORTS.http_impl),
            patch.object(main, "get_api_provider", return_value=provider),
            patch.object(main, "provider_env_key_value", return_value="sk-test"),
            patch.object(http_impl.httpx, "AsyncClient", return_value=manager),
        ):
            await http_impl.generate_http_provider_image(
                "crystal icon",
                "1024x1024",
                "high",
                "gpt-image-2.6-sunburst",
                [],
                "openai",
                transparent_png=True,
            )
        self.assertEqual(1, len(sent))
        self.assertEqual("transparent", sent[0].get("background"))
        self.assertEqual("png", sent[0].get("output_format"))
        self.assertEqual("high", sent[0].get("quality"))


class MultiKeyPoolTests(unittest.IsolatedAsyncioTestCase):
    def test_encode_decode_extra_keys_roundtrip_and_manual_formats(self):
        encoded = encode_extra_api_keys(["sk-second", "sk-third", "sk-second"])
        self.assertTrue(encoded.startswith("b64:"))
        self.assertEqual(["sk-second", "sk-third"], decode_extra_api_keys(encoded))
        self.assertEqual(["sk-a", "sk-b"], decode_extra_api_keys("sk-a, sk-b"))
        self.assertEqual(["sk-a", "sk-b"], decode_extra_api_keys('["sk-a","sk-b"]'))

    async def test_round_robin_default_and_failover_with_cooldown(self):
        now = [100.0]
        pool = ProviderKeyPool(clock=lambda: now[0])
        keys = ["sk-key-1", "sk-key-2", "sk-key-3"]

        picked = []
        for _ in range(3):
            await pool.execute(
                "apimart",
                keys,
                lambda key, _fp: asyncio.sleep(0, result=picked.append(key)),
                strategy="round_robin",
            )
        self.assertEqual(["sk-key-1", "sk-key-2", "sk-key-3"], picked)

        # Failover strategy starts with key-1 and switches to key-2 on 429
        attempts = []

        async def flaky(key, _fp):
            attempts.append((key, active_provider_key("apimart")))
            if key == "sk-key-1":
                raise HTTPException(status_code=429, detail="rate limited")
            return f"ok:{key}"

        result = await pool.execute("apimart", keys, flaky, strategy="failover")
        self.assertEqual("ok:sk-key-2", result)
        self.assertEqual([("sk-key-1", "sk-key-1"), ("sk-key-2", "sk-key-2")], attempts)

        # While key-1 is cooling down, failover skips key-1 and starts at key-2
        next_attempts = []
        await pool.execute(
            "apimart",
            keys,
            lambda key, _fp: asyncio.sleep(0, result=next_attempts.append(key)),
            strategy="failover",
        )
        self.assertEqual(["sk-key-2"], next_attempts)

        # After cooldown expires, key-1 is eligible again
        now[0] += 65.0
        recovered = []
        await pool.execute(
            "apimart",
            keys,
            lambda key, _fp: asyncio.sleep(0, result=recovered.append(key)),
            strategy="failover",
        )
        self.assertEqual(["sk-key-1"], recovered)

    async def test_never_rotates_key_after_remote_task_submitted(self):
        pool = ProviderKeyPool()
        keys = ["sk-key-1", "sk-key-2"]
        submitted = [False]
        attempts = []

        async def submit_then_poll_fails(key, _fp):
            attempts.append(key)
            submitted[0] = True
            raise HTTPException(status_code=503, detail="poll timeout")

        with self.assertRaises(HTTPException):
            await pool.execute(
                "apimart",
                keys,
                submit_then_poll_fails,
                strategy="failover",
                is_remote_submitted=lambda: submitted[0],
            )
        self.assertEqual(["sk-key-1"], attempts)

    async def test_provider_runtime_binds_recovery_to_submitting_key(self):
        pool = ProviderKeyPool()
        keys = ["sk-alpha", "sk-beta"]
        seen_submit_keys = []
        seen_recover_keys = []

        async def image_exec(**kwargs):
            seen_submit_keys.append(active_provider_key("apimart"))
            checkpoint = kwargs.get("checkpoint")
            if checkpoint:
                checkpoint(Pending(remote_ref="task-abc"))
            return Pending(remote_ref="task-abc")

        async def recover_exec(**kwargs):
            seen_recover_keys.append(active_provider_key("apimart"))
            return Completed(ProviderOutput(media=("https://example.test/a.png",)))

        img_reg = ProviderRegistry()
        img_reg.register(ProviderAdapter("http", lambda p, r: True, {Capability.IMAGE: image_exec}))
        rec_reg = ProviderRegistry()
        rec_reg.register(ProviderAdapter("http", lambda p, r: True, {Capability.IMAGE_RECOVERY: recover_exec}))

        runtime = ProviderRuntime(
            provider_lookup=lambda pid: {"id": pid, "protocol": "apimart", "key_strategy": "round_robin"},
            image_registry=img_reg,
            recovery_registry=rec_reg,
            provider_keys_lookup=lambda _pid: keys,
            key_pool=pool,
        )
        await runtime.execute_image("p", "1024x1024", "auto", "m", [], "apimart", checkpoint=lambda _ref: None)
        # Advance cursor by another call or recover directly: recovery must still pick sk-alpha!
        await runtime.execute_recovery("apimart", "task-abc")
        self.assertEqual(["sk-alpha"], seen_submit_keys)
        self.assertEqual(["sk-alpha"], seen_recover_keys)

    async def test_save_providers_multi_key_crud_and_origin_detach(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env_file = root / "api.env"
            providers_file = root / "api_providers.json"
            connections_file = root / "provider-connections.json"
            key_env = main.provider_key_env("custompool")
            extra_env = main.provider_extra_keys_env("custompool")
            old_env = {k: os.environ.get(k) for k in (key_env, extra_env)}
            try:
                os.environ.pop(key_env, None)
                os.environ.pop(extra_env, None)
                with (
                    patch.object(main, "API_ENV_FILE", str(env_file)),
                    patch.object(main, "PROVIDER_CONNECTIONS_FILE", str(connections_file)),
                    patch.object(main, "api_providers_file", return_value=str(providers_file)),
                ):
                    # Save primary + backup key with failover strategy
                    resp = await main.save_providers([
                        main.ApiProviderPayload(
                            id="custompool",
                            name="Custom Pool",
                            base_url="https://api.example.test",
                            protocol="openai",
                            api_key="sk-primary-1111",
                            add_api_keys=["sk-backup-2222"],
                            key_strategy="failover",
                        )
                    ])
                    saved = resp["providers"][0]
                    self.assertEqual(2, saved["key_count"])
                    self.assertEqual("failover", saved["key_strategy"])
                    self.assertEqual(["sk-primary-1111", "sk-backup-2222"], main.provider_env_key_values("custompool"))
                    self.assertEqual(2, len(saved["key_previews"]))
                    self.assertTrue(saved["key_previews"][0]["primary"])
                    self.assertFalse(saved["key_previews"][1]["primary"])

                    # Inspect specific backup key by key_id
                    backup_id = saved["key_previews"][1]["id"]
                    self.assertEqual(
                        "sk-backup-2222",
                        main.provider_inspection_api_key("custompool", "https://api.example.test", key_id=backup_id),
                    )

                    # Remove primary key -> backup promotes to primary
                    primary_id = saved["key_previews"][0]["id"]
                    resp2 = await main.save_providers([
                        main.ApiProviderPayload(
                            id="custompool",
                            name="Custom Pool",
                            base_url="https://api.example.test",
                            protocol="openai",
                            remove_key_ids=[primary_id],
                            key_strategy="round_robin",
                        )
                    ])
                    saved2 = resp2["providers"][0]
                    self.assertEqual(1, saved2["key_count"])
                    self.assertEqual("round_robin", saved2["key_strategy"])
                    self.assertEqual(["sk-backup-2222"], main.provider_env_key_values("custompool"))

                    # Changing base_url origin clears all remaining keys
                    resp3 = await main.save_providers([
                        main.ApiProviderPayload(
                            id="custompool",
                            name="Custom Pool",
                            base_url="https://other-origin.example.test",
                            protocol="openai",
                        )
                    ])
                    self.assertEqual(0, resp3["providers"][0]["key_count"])
                    self.assertEqual([], main.provider_env_key_values("custompool"))
            finally:
                for k, v in old_env.items():
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v


class LogicalRoutingAndFallbackTests(unittest.IsolatedAsyncioTestCase):
    def test_logical_router_priority_and_readiness(self):
        router = LogicalModelRouter(ROOT / "resources" / "model-routing.json")
        models = [
            {"provider_id": "apimart", "model": "gemini-nano-banana-3", "kind": "image"},
            {"provider_id": "openai", "model": "nano-banana-3", "kind": "image"},
            {"provider_id": "gemini", "model": "gemini-nano-banana-3", "kind": "image"},
        ]
        ordered, skipped = router.resolve_candidates(
            "nano-banana-3",
            "image",
            models,
            provider_ready=lambda pid: pid != "gemini",
        )
        self.assertEqual(["apimart", "openai"], [c["provider_id"] for c in ordered])
        self.assertEqual([{"provider_id": "gemini", "model": "gemini-nano-banana-3", "reason": "provider_not_configured"}], skipped)

    async def test_auto_capability_skips_incapable_provider(self):
        registry = catalog()
        models = [
            {"provider_id": "codex", "model": "gpt-image-2", "kind": "image"},
            {"provider_id": "apimart", "model": "gpt-image-2", "kind": "image"},
            {"provider_id": "openai", "model": "gpt-image-2", "kind": "image"},
        ]
        # Put both incompatible channels ahead of the transparent-capable provider.
        with tempfile.TemporaryDirectory() as directory:
            routing_file = Path(directory) / "routing.json"
            routing_file.write_text(json.dumps({
                "version": 1,
                "logical_models": [
                    {"id": "gpt-image-2", "kind": "image", "aliases": ["gpt-image-2"], "providers": ["apimart", "openai"]},
                ],
            }), encoding="utf-8")
            api = AgentAPI(
                auth=SimpleNamespace(),
                sync=SimpleNamespace(read_corpus=lambda: {}),
                catalog=registry,
                resolve_model=lambda p, m, op: registry.resolve(p, m, op),
                list_models=lambda: models,
                media=lambda: None,
                assets=lambda: None,
                database=lambda: "",
                media_path=lambda _u: None,
                upload_extensions=(".png",),
                max_upload_bytes=1024 * 1024,
                logical_router=LogicalModelRouter(routing_file),
            )
            cap = api.auto_capability("gpt-image-2", "image.generate", hints={"background": "transparent"})
            self.assertEqual("codex", cap["routing"]["selected_provider"])
            self.assertEqual(["codex"], cap["routing"]["candidate_providers"])
            self.assertEqual("apimart", cap["routing"]["skipped"][0]["provider_id"])
            self.assertEqual("transparency_unsupported", cap["routing"]["skipped"][0]["reason"])

    async def test_execution_fallback_on_429_and_no_fallback_on_400_or_remote(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            attempted = []

            async def fake_execute(request, checkpoint=None, progress=None):
                pid = request.settings["provider_id"]
                attempted.append(pid)
                if pid == "openai":
                    raise HTTPException(status_code=429, detail="rate limit exceeded")
                return Completed(ProviderOutput(
                    media=("https://example.test/fallback.png",),
                    raw={"urls": ["https://example.test/fallback.png"]},
                    legacy={"urls": ["https://example.test/fallback.png"]},
                ))

            save = AsyncMock(return_value="/assets/output/fallback.png")

            def effects():
                return WorkspaceGenerationEffects(GenerationEffectPorts(
                    history_path=lambda: root / "history.json",
                    journal_path=lambda: root / "effects.json",
                    history_lock=__import__("threading").RLock(),
                    save_image=save,
                    image_meta=lambda url, source: {"url": url, "source": source},
                    extract_images=lambda raw: raw.get("urls", []),
                    notify=AsyncMock(),
                ))

            runs = GenerationRuns(
                executor=SimpleNamespace(execute=fake_execute),
                effects=effects(),
                store_path=lambda: root / "runs.json",
            )
            req_primary = ImageRun(
                prompt="hero icon",
                settings={"provider_id": "openai", "model": "gpt-image-2.6-sunburst"},
                publication="agent-image",
                fallback_requests=(
                    ImageRun(
                        prompt="hero icon",
                        settings={"provider_id": "apimart", "model": "gpt-image-2.6-sunburst"},
                        publication="agent-image",
                    ),
                ),
                fallback_metadata=(
                    {"provider_id": "apimart", "model": "gpt-image-2.6-sunburst", "settings": {"ratio": "1:1"}},
                ),
            )
            snapshot = await runs.start(
                req_primary,
                owner="designer",
                key="req-fallback-429",
                delivery=Inline(),
                public_metadata={
                    "surface": "agent-image",
                    "request_id": "req-fallback-429",
                    "image_request": {
                        "provider_id": "openai",
                        "model": "gpt-image-2.6-sunburst",
                        "routing": {
                            "mode": "auto",
                            "requested_model": "gpt-image-2.6-sunburst",
                            "selected_provider": "openai",
                            "selected_model": "gpt-image-2.6-sunburst",
                            "attempted_providers": ["openai"],
                        },
                    },
                },
            )
            self.assertEqual("succeeded", snapshot.status)
            self.assertEqual(["openai", "apimart"], attempted)
            meta = snapshot.public_metadata["image_request"]
            self.assertEqual("apimart", meta["provider_id"])
            self.assertEqual(["openai", "apimart"], meta["routing"]["attempted_providers"])
            self.assertEqual("rate_limited", meta["routing"]["fallbacks"][0]["reason"])

            # Non-fallback 400 error must NOT trigger secondary provider
            attempted_400 = []

            async def reject_400(request, checkpoint=None, progress=None):
                attempted_400.append(request.settings["provider_id"])
                raise HTTPException(status_code=400, detail="prompt rejected by safety policy")

            runs_400 = GenerationRuns(
                executor=SimpleNamespace(execute=reject_400),
                effects=effects(),
                store_path=lambda: root / "runs400.json",
            )
            with self.assertRaises(HTTPException):
                await runs_400.start(req_primary, owner="designer", key="req-400", delivery=Inline())
            self.assertEqual(["openai"], attempted_400)

            # A polling failure after the provider issued a job must never resubmit it.
            submitted = []

            async def fail_poll(request, checkpoint):
                submitted.append(request.settings["provider_id"])
                checkpoint(Pending(remote_ref="accepted-remote-job"))
                raise HTTPException(status_code=503, detail="polling unavailable")

            polling = GenerationRuns(
                executor=SimpleNamespace(execute=fail_poll), effects=effects(),
                store_path=lambda: root / "polling.json",
            )
            with self.assertRaises(HTTPException):
                await polling.start(req_primary, owner="designer", key="req-poll", delivery=Inline())
            pending = await polling.find_by_key(owner="designer", key="req-poll")
            self.assertEqual(("accepted-remote-job",), pending.remote_refs)
            self.assertTrue(pending.recoverable)
            self.assertEqual(["openai"], submitted)

    def test_cli_omitting_provider_defaults_to_auto_and_routes_dry_run(self):
        if str(MCP_DIR) not in sys.path:
            sys.path.insert(0, str(MCP_DIR))
        import reroll_cli
        from targets import Target

        class FakeBridge:
            token = "tok"

            def __init__(self, *args, **kwargs):
                self.calls = []

            def authorize(self):
                return True

            def request(self, method, path, params=None, body=None, key=None):
                self.calls.append((method, path, params, body))
                if path == "models":
                    return {
                        "models": [
                            {"provider_id": "gemini", "model": "gemini-nano-banana-3", "kind": "image"},
                            {"provider_id": "apimart", "model": "gemini-nano-banana-3", "kind": "image"},
                        ],
                        "media_upload": {"maximum_bytes": 1024 * 1024, "extensions": [".png"]},
                    }
                if path == "models/auto/gemini-nano-banana-3":
                    return {
                        "support_state": "supported",
                        "parameters": {
                            "aspect_ratio": {"values": ["1:1", "16:9"], "required": True, "default": "1:1"},
                            "resolution_tier": {"values": ["1K", "2K", "4K"], "required": True, "default": "1K"},
                            "background": {"values": ["auto", "transparent"], "default": "auto"},
                        },
                        "direct_run": {"background": ["auto", "transparent"], "auto_ratio_tolerance": 0.01},
                        "inputs": {"image": {"minimum": 0, "maximum": 14}},
                        "routing": {
                            "mode": "auto",
                            "requested_model": "gemini-nano-banana-3",
                            "selected_provider": "gemini",
                            "selected_model": "gemini-nano-banana-3",
                            "candidate_providers": ["gemini", "apimart"],
                            "skipped": [],
                        },
                    }
                raise AssertionError(f"unexpected request: {method} {path}")

        bridge_holder = []

        def factory(*args, **kwargs):
            b = FakeBridge(*args, **kwargs)
            bridge_holder.append(b)
            return b

        import io
        from contextlib import redirect_stdout

        buf = io.StringIO()
        with (
            patch.object(reroll_cli, "resolve_target", return_value=(Target("http://test"), "tok")),
            redirect_stdout(buf),
        ):
            code = reroll_cli.main(
                ["generate", "Glowing lantern", "--model", "gemini-nano-banana-3", "--resolution", "4K", "--background", "transparent", "--dry-run", "--json"],
                bridge_factory=factory,
            )
        self.assertEqual(0, code)
        output = json.loads(buf.getvalue())
        self.assertEqual("validated", output["status"])
        self.assertEqual("gemini", output["provider_id"])
        self.assertEqual("auto", output["routing"]["mode"])
        auto_call = next(c for c in bridge_holder[0].calls if c[1] == "models/auto/gemini-nano-banana-3")
        self.assertEqual("4K", auto_call[2]["resolution"])
        self.assertEqual("transparent", auto_call[2]["background"])


if __name__ == "__main__":
    unittest.main()

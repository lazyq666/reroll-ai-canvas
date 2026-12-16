"""Live-server E2E acceptance tests for LAZ-263 (CLI subprocess + MCP stdio)."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import HTTPException

from tests import test_agent_image_runs as fixtures
from tests.runtime_env import ensure_test_workspace
from tests.test_model_capabilities import catalog
from tests.test_reroll_cli_end_to_end import CliHttpAcceptanceTests

ensure_test_workspace()
import main
from infinite_canvas.providers import http_impl

ROOT = Path(__file__).resolve().parents[1]
MCP_ENTRY = ROOT / "tools" / "reroll-mcp" / "reroll_mcp.py"


class Laz263LiveE2ETests(unittest.TestCase):
    serve_agent = CliHttpAcceptanceTests.serve_agent
    serve_cli = CliHttpAcceptanceTests.serve_cli

    def _configure_multi_provider_fixture(self, failures=None):
        fixture = fixtures.AgentImageRunApiTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        registry = catalog()
        providers = {
            "codex": {
                "id": "codex",
                "name": "Codex",
                "protocol": "codex",
                "image_models": ["gpt-image-2"],
            },
            "openai": {
                "id": "openai",
                "name": "OpenAI",
                "protocol": "openai",
                "image_models": ["gpt-image-2", "gpt-image-2.6-sunburst"],
            },
            "apimart": {
                "id": "apimart",
                "name": "APIMart",
                "protocol": "apimart",
                "image_models": ["gpt-image-2", "gpt-image-2.6-sunburst"],
            },
        }
        fixture.api.models = lambda: [
            {"provider_id": pid, "model": model, "kind": "image"}
            for pid, p in providers.items()
            for model in p["image_models"]
        ]
        fixture.api.resolve_model = registry.resolve
        fixture.api.compile_image = main._compile_agent_image_run

        original_execute = fixture.adapter.execute

        async def routing_execute(request, checkpoint=None, progress=None):
            failure = (failures or {}).get(request.settings["provider_id"])
            if failure:
                fixture.adapter.calls.append(request)
                raise HTTPException(*failure)
            return await original_execute(request)

        fixture.adapter.execute = routing_execute
        return fixture, registry, providers

    @contextmanager
    def routed_agent(self, failures=None):
        fixture, registry, providers = self._configure_multi_provider_fixture(failures)
        with (
            patch.object(main, "get_api_provider_exact", side_effect=providers.__getitem__),
            patch.object(main, "resolved_model_capability", side_effect=registry.resolve),
        ):
            yield fixture

    @contextmanager
    def routed_cli(self, failures=None):
        with self.routed_agent(failures) as fixture, self.serve_cli(fixture) as run:
            yield fixture, run

    def test_transparent_gpt_image_2_with_low_quality_stops_before_any_provider(self):
        options = {"background": "transparent", "quality": "low", "ratio": "1:1", "resolution": "1K"}
        with self.routed_agent() as fixture:
            preview = fixture.client.get("/api/agent/v1/models/auto/gpt-image-2", params=options)
            submission = fixture.submit(provider_id="auto", model="gpt-image-2", **options)
        self.assertEqual(422, preview.status_code)
        self.assertEqual("no_capable_provider", preview.json()["code"])
        self.assertEqual(
            [("openai", "transparency_unsupported", "background"),
             ("apimart", "transparency_unsupported", "background"),
             ("codex", "parameter_not_applicable", "quality")],
            [(s["provider_id"], s["reason"], s["details"]["field"]) for s in preview.json()["details"]["skipped"]],
        )
        self.assertEqual(422, submission.status_code, submission.text)
        self.assertEqual("no_capable_provider", submission.json()["code"])
        self.assertEqual(preview.json()["details"], submission.json()["details"])
        self.assertNotIn("run_id", submission.json())
        self.assertFalse(fixture.adapter.calls)

    def test_cli_auto_routing_capability_filter_and_429_fallback_end_to_end(self):
        with self.routed_cli({"openai": (429, "upstream rate limit")}) as (fixture, run):
            # 1) Dry-run omitting --provider for gpt-image-2 + --transparent-png
            dry = run(
                "generate",
                "Crystal badge",
                "--model",
                "gpt-image-2",
                "--transparent-png",
                "--ratio",
                "1:1",
                "--resolution",
                "2K",
                "--dry-run",
            )
            self.assertEqual("validated", dry["status"])
            self.assertEqual("supported", dry["support_state"])
            self.assertEqual("codex", dry["provider_id"])
            self.assertEqual(["codex"], dry["routing"]["candidate_providers"])
            self.assertEqual(
                [("openai", "transparency_unsupported"), ("apimart", "transparency_unsupported")],
                [(s["provider_id"], s["reason"]) for s in dry["routing"]["skipped"]],
            )
            self.assertEqual("auto", dry["routing"]["mode"])
            self.assertFalse(fixture.adapter.calls)

            # 2) Live run omitting --provider for gpt-image-2.6-sunburst + --quality high
            #    openai returns 429 -> backend automatically falls back to apimart and downloads PNG!
            live = run(
                "generate",
                "Sunburst emblem",
                "--model",
                "gpt-image-2.6-sunburst",
                "--quality",
                "high",
                "--ratio",
                "1:1",
                "--resolution",
                "2K",
            )
            self.assertEqual("succeeded", live["status"])
            self.assertEqual("apimart", live["provider_id"])
            self.assertEqual("gpt-image-2.6-sunburst", live["model"])
            self.assertEqual(["openai", "apimart"], live["routing"]["attempted_providers"])
            self.assertEqual("rate_limited", live["routing"]["fallbacks"][0]["reason"])
            self.assertEqual(429, live["routing"]["fallbacks"][0]["http_status"])
            self.assertEqual(1, len(live["outputs"]))
            self.assertTrue(Path(live["outputs"][0]["path"]).is_file())
            self.assertEqual(
                ["openai", "apimart"],
                [call.settings["provider_id"] for call in fixture.adapter.calls],
            )

    def test_cli_quality_filter_agrees_on_preview_submission_and_explicit_provider(self):
        args = ("generate", "Origami fox", "--model", "gpt-image-2", "--ratio", "1:1",
                "--resolution", "1K", "--quality", "low")
        with self.routed_cli() as (fixture, run):
            preview = run(*args, "--dry-run")
            result = run(*args)
            self.assertEqual(["openai"], result["routing"]["candidate_providers"])
            self.assertEqual("low", result["settings"]["quality"])
            self.assertEqual("low", run(*args[:-1], "LOW", "--dry-run")["settings"]["quality"])
            for key in ("candidate_providers", "skipped", "selected_provider"):
                self.assertEqual(preview["routing"][key], result["routing"][key])
            for extra in (("--dry-run",), ()):
                rejected = run(*args, "--transparent-png", *extra, expected_exit=1)
                self.assertEqual("no_capable_provider", rejected["error"]["code"])
                self.assertIsNone(rejected["run_id"])
                pinned = run(*args, "--provider", "codex", *extra, expected_exit=1)
                self.assertEqual("parameter_not_applicable", pinned["error"]["code"])
                self.assertEqual("quality", pinned["error"]["details"]["field"])
            self.assertEqual(1, len(fixture.adapter.calls))

    def test_cli_reports_provider_parameter_error_without_exposing_the_private_response(self):
        upstream = {
            "error": {
                "message": "Transparent background is not supported for this model.",
                "type": "image_generation_user_error",
                "param": "background",
                "code": "invalid_value",
            },
            "debug": "Authorization: Bearer fixture-private",
        }

        failures = {"openai": (400, "OpenAI 图片接口错误（HTTP 400）：" + json.dumps(upstream))}
        with self.routed_cli(failures) as (fixture, run):
            # Simulate an upstream rejecting a parameter still advertised by the catalog.
            result = run("generate", "Icon", "--model", "gpt-image-2.6-sunburst", "--transparent-png",
                         "--ratio", "1:1", "--resolution", "1K", expected_exit=1)
            self.assertEqual("generation_failed", result["error"]["code"])
            self.assertEqual({
                "http_status": 400,
                "provider_code": "invalid_value",
                "provider_type": "image_generation_user_error",
                "param": "background",
                "provider_message": upstream["error"]["message"],
                "reason": "transparency_unsupported",
            }, result["error"]["details"])
            self.assertNotIn("fixture-private", json.dumps(result))
            self.assertEqual(["openai"], result["routing"]["attempted_providers"])
            self.assertNotIn("fallbacks", result["routing"])
            self.assertEqual(result["error"], run("result", result["run_id"], expected_exit=1)["error"])
            text = run("result", result["run_id"], json_output=False, expected_exit=1)
            for marker in ("HTTP 400", "invalid_value", "background"):
                self.assertIn(marker, text)
            self.assertNotIn("fixture-private", text)
            self.assertEqual(1, len(fixture.adapter.calls))

    def test_cli_unavailable_primary_falls_back_once_preserving_parameters_and_request_id(self):
        args = ("generate", "Glass cube", "--model", "gpt-image-2.6-sunburst", "--transparent-png",
                "--quality", "low", "--ratio", "1:1", "--resolution", "1K", "--request-id", "cube-503")
        with self.routed_cli({"openai": (503, "service unavailable")}) as (fixture, run):
            result = run(*args)
            self.assertEqual("succeeded", result["status"])
            self.assertEqual("apimart", result["provider_id"])
            self.assertEqual("apimart", result["routing"]["selected_provider"])
            self.assertEqual(["openai", "apimart"], result["routing"]["attempted_providers"])
            self.assertEqual([{
                "provider_id": "openai", "model": "gpt-image-2.6-sunburst",
                "reason": "upstream_unavailable", "http_status": 503,
            }], result["routing"]["fallbacks"])
            self.assertEqual("low", result["settings"]["quality"])
            self.assertEqual("transparent", result["settings"]["background"])
            self.assertEqual("1K", result["settings"]["resolution"])
            self.assertTrue(Path(result["outputs"][0]["path"]).is_file())
            self.assertEqual(result["run_id"], run(*args)["run_id"])
            self.assertEqual(["openai", "apimart"], [c.settings["provider_id"] for c in fixture.adapter.calls])

    def test_exhausted_queue_reports_last_failure_without_leaking_provider_text(self):
        failures = {
            "openai": (429, "rate limit with private-header"),
            "apimart": (400, {"error": {
                "code": "invalid_value", "param": "quality", "type": "invalid_request_error",
                "message": "Request includes private-header and https://example.test/?secret=private",
            }}),
        }
        args = ("generate", "Icon", "--model", "gpt-image-2.6-sunburst", "--ratio", "1:1",
                "--resolution", "1K", "--quality", "low")
        with self.routed_cli(failures) as (fixture, run):
            result = run(*args, expected_exit=1)
            self.assertEqual("failed", result["status"])
            self.assertEqual("apimart", result["provider_id"])
            self.assertEqual(["openai", "apimart"], result["routing"]["attempted_providers"])
            self.assertEqual(429, result["routing"]["fallbacks"][0]["http_status"])
            self.assertEqual({
                "http_status": 400, "provider_code": "invalid_value",
                "provider_type": "invalid_request_error", "param": "quality",
            }, result["error"]["details"])
            self.assertNotIn("private", json.dumps(result))
            self.assertEqual([], result["outputs"])
            pinned = run(*args, "--provider", "openai", expected_exit=1)
            self.assertEqual({"http_status": 429}, pinned["error"]["details"])
            self.assertNotIn("private", json.dumps(pinned))
            self.assertEqual(["openai", "apimart", "openai"], [c.settings["provider_id"] for c in fixture.adapter.calls])

    def test_bad_request_cannot_trigger_fallback_or_echo_secrets_via_error_fields(self):
        error = {"code": "sk-private", "type": "private_debug", "param": "private_prompt",
                 "message": "Invalid prompt 'a credit card', private-token"}
        with self.routed_cli({"openai": (400, json.dumps({"error": error}))}) as (fixture, run):
            result = run("generate", "Icon", "--model", "gpt-image-2.6-sunburst",
                         "--ratio", "1:1", "--resolution", "1K", expected_exit=1)
            self.assertEqual(["openai"], result["routing"]["attempted_providers"])
            self.assertEqual({"http_status": 400}, result["error"]["details"])
            self.assertNotIn("private", json.dumps(result))
            self.assertEqual(1, len(fixture.adapter.calls))

    def test_cli_edit_preserves_http_400_and_never_resubmits_an_ambiguous_timeout(self):
        provider = dict(id="openai", name="OpenAI", protocol="openai", base_url="https://example.invalid")
        with self.routed_cli() as (fixture, run):
            reference = fixture.root / "reference.png"
            reference.write_bytes(fixture.png)
            attempts = []
            paths = []

            def respond(request):
                paths.append(request.url.path)
                if len(paths) == 1:
                    return httpx.Response(400, json={"error": {"code": "invalid_value", "param": "background"}})
                raise httpx.ReadTimeout("response lost after upload", request=request)

            async def edit(request):
                attempts.append(request.settings["provider_id"])
                client = httpx.AsyncClient(transport=httpx.MockTransport(respond), trust_env=False)
                with (
                    http_impl.bind_ports(main._PROVIDER_PORTS.http_impl),
                    patch.object(main, "get_api_provider", return_value=provider),
                    patch.object(main, "output_file_from_url", return_value=str(reference)),
                    patch.object(http_impl, "api_headers", return_value={}),
                    patch.object(http_impl.httpx, "AsyncClient", return_value=client),
                ):
                    return await http_impl.generate_http_provider_image(
                        request.prompt, "1024x1024", "low", request.settings["model"], request.references,
                        "openai", transparent_png=True, operation="image.edit",
                    )

            fixture.adapter.execute = edit
            args = ("generate", "Edit", "--image", str(reference), "--model", "gpt-image-2.6-sunburst",
                    "--transparent-png", "--quality", "low", "--ratio", "1:1", "--resolution", "1K")
            rejected = run(*args, expected_exit=1)
            self.assertEqual(["openai"], rejected["routing"]["attempted_providers"])
            self.assertEqual({"http_status": 400, "provider_code": "invalid_value", "param": "background"},
                             rejected["error"]["details"])
            timeout = run(*args, expected_exit=1)
            self.assertEqual(["openai"], timeout["routing"]["attempted_providers"])
            self.assertEqual("provider_network_timeout", timeout["error"]["details"]["reason"])
            self.assertNotIn("http_status", timeout["error"]["details"])
            self.assertEqual(["openai", "openai"], attempts)
            self.assertEqual(["/v1/images/edits", "/v1/images/edits"], paths)

    def test_mcp_stdio_auto_capability_and_generate_image_fallback_end_to_end(self):
        try:
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
        except ImportError:
            self.skipTest("requires optional mcp test dependency")

        async def run_mcp(address: str, token: str):
            env = {k: v for k, v in os.environ.items() if not k.startswith("REROLL_")}
            env.update(
                REROLL_URL=address,
                REROLL_AGENT_TOKEN=token,
                REROLL_DOWNLOAD_DIR=str(fixture.root / "mcp-out"),
                PYTHONPATH=str(MCP_ENTRY.parent),
            )
            params = StdioServerParameters(
                command=sys.executable,
                args=[str(MCP_ENTRY)],
                env=env,
            )
            async with stdio_client(params) as (read, write):
                async with ClientSession(read, write) as session:
                    await session.initialize()
                    cap_res = await session.call_tool(
                        "get_model_capability",
                        {
                            "model": "gpt-image-2.6-sunburst",
                            "operation": "image.generate",
                            "quality": "high",
                            "background": "transparent",
                        },
                    )
                    cap = json.loads(cap_res.content[0].text)
                    self.assertEqual("supported", cap["support_state"])
                    self.assertTrue(cap["output"]["transparent_alpha"])
                    self.assertTrue(cap["parameters"]["quality"]["visible"])
                    self.assertEqual("auto", cap["routing"]["mode"])
                    self.assertEqual("openai", cap["routing"]["selected_provider"])

                    gen_res = await session.call_tool(
                        "generate_image",
                        {
                            "prompt": "Minimalist glass icon",
                            "model": "gpt-image-2.6-sunburst",
                            "request_id": "mcp-e2e-auto-1",
                            "params": {
                                "ratio": "1:1",
                                "resolution": "2K",
                                "quality": "high",
                                "background": "transparent",
                            },
                        },
                    )
                    receipt = json.loads(gen_res.content[0].text)
                    self.assertTrue(receipt.get("run_id"))

                    # Poll until succeeded
                    final = receipt
                    for _ in range(40):
                        if final["status"] in ("succeeded", "failed"):
                            break
                        await asyncio.sleep(0.05)
                        poll_res = await session.call_tool(
                            "get_image_run", {"run_id": receipt["run_id"]}
                        )
                        final = json.loads(poll_res.content[0].text)

                    self.assertEqual("succeeded", final["status"])
                    self.assertEqual("apimart", final["provider_id"])
                    self.assertEqual(
                        ["openai", "apimart"],
                        final["routing"]["attempted_providers"],
                    )
                    self.assertEqual(
                        "rate_limited", final["routing"]["fallbacks"][0]["reason"]
                    )

        with (
            self.routed_agent({"openai": (429, "upstream rate limit")}) as fixture,
            self.serve_agent(fixture) as address,
        ):
            asyncio.run(run_mcp(address, fixture.fixture.token["token"]))


if __name__ == "__main__":
    unittest.main()

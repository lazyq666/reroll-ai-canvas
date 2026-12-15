import asyncio
import base64
import json
import os
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import httpx
from fastapi import HTTPException
from fastapi.testclient import TestClient

from tests.runtime_env import ensure_test_workspace, import_fresh_main

ensure_test_workspace()

import main
from infinite_canvas.providers import cli_impl, http_impl, inspection_impl
from infinite_canvas.providers import implementation as provider_implementation
from infinite_canvas.providers.ports import (
    HttpPorts,
    bind_provider_implementation,
)


class ProviderRouteContractTests(unittest.TestCase):
    _VALID_PNG = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC"
        "AAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    )

    @classmethod
    def setUpClass(cls):
        global main
        main = import_fresh_main()

    def test_connection_and_refresh_return_the_same_provider_catalog(self):
        make_client = httpx.AsyncClient
        for protocol, base_url, upstream, header, raw, image_id, title in (
            (
                "openai", "https://api.openai.com/v1", "https://api.openai.com/v1/models",
                ("Authorization", "Bearer test-key"),
                {"data": [{"id": "gpt-image-fixture", "name": "Image fixture"}, {"id": "text-fixture"}]},
                "gpt-image-fixture", "Image fixture",
            ),
            (
                "gemini", "https://generativelanguage.googleapis.com/v1beta",
                "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
                ("x-goog-api-key", "test-key"),
                {"models": [{"name": "models/gemini-image-fixture", "displayName": "Gemini image fixture"},
                            {"name": "models/text-fixture"}]},
                "gemini-image-fixture", "Gemini image fixture",
            ),
            (
                "openai", "https://api.deepseek.com", "https://api.deepseek.com/models",
                ("Authorization", "Bearer test-key"),
                {"data": [{"id": "image-fixture", "name": "Fixture image"}, {"id": "text-fixture"}]},
                "image-fixture", "Fixture image",
            ),
            (
                "openai", "https://open.bigmodel.cn/api/paas/v4", "https://open.bigmodel.cn/api/paas/v4/models",
                ("Authorization", "Bearer test-key"),
                {"data": [{"id": "image-fixture", "name": "Fixture image"}, {"id": "text-fixture"}]},
                "image-fixture", "Fixture image",
            ),
        ):
            with self.subTest(protocol=protocol):
                def respond(request):
                    self.assertEqual(upstream, str(request.url))
                    self.assertEqual(header[1], request.headers[header[0]])
                    return httpx.Response(200, json=raw)

                transport = httpx.MockTransport(respond)
                payload = main.TestConnectionPayload(base_url=base_url, protocol=protocol, api_key="test-key")
                with (
                    mock.patch.object(inspection_impl.httpx, "AsyncClient", side_effect=lambda **kw: make_client(transport=transport, **kw)),
                    mock.patch.object(main.MODEL_CAPABILITY_DISCOVERY, "collect_model_discovery", mock.AsyncMock(return_value=None)),
                ):
                    checked = asyncio.run(main.test_provider_connection(payload))
                    fetched = asyncio.run(main.fetch_upstream_models_from_payload(payload))

                self.assertTrue(checked["ok"])
                self.assertEqual(2, checked["model_count"])
                self.assertEqual(2, fetched["total"])
                self.assertEqual([image_id], checked["image_models"])
                self.assertEqual(["text-fixture"], checked["chat_models"])
                self.assertEqual([], checked["video_models"])
                self.assertEqual({image_id: title}, checked["model_names"])
                self.assertEqual(protocol, checked["protocol"])
                self.assertEqual("openai", checked["image_request_mode"])
                for field in ("all", "image_models", "chat_models", "video_models", "model_names", "protocol", "image_request_mode"):
                    self.assertEqual(checked[field], fetched[field], field)

    def test_saved_key_only_applies_to_its_configured_origin(self):
        with tempfile.TemporaryDirectory() as temp, mock.patch.dict(os.environ, {}, clear=True):
            root = Path(temp)
            with (
                mock.patch.object(main, "api_providers_file", return_value=str(root / "api_providers.json")),
                mock.patch.object(main, "PROVIDER_CONNECTIONS_FILE", str(root / "connections.json")),
                mock.patch.object(main, "API_ENV_FILE", str(root / "api.env")),
            ):
                provider = main.ApiProviderPayload(id="relay", base_url="https://relay.example/v1", api_key="first-same")
                first = asyncio.run(main.save_providers([provider]))["providers"][0]
                updated_key = provider.model_copy(update={"api_key": "second-same"})
                second = asyncio.run(main.save_providers([updated_key]))["providers"][0]
                self.assertEqual(first["key_preview"], second["key_preview"])
                self.assertNotEqual(first.get("model_cache_token"), second.get("model_cache_token"))

                foreign = main.TestConnectionPayload(provider_id=provider.id, base_url="https://other.example/v1")
                with mock.patch.object(inspection_impl.httpx, "AsyncClient") as client:
                    for endpoint in (main.test_provider_connection, main.fetch_upstream_models_from_payload):
                        with self.assertRaises(HTTPException) as rejected:
                            asyncio.run(endpoint(foreign))
                        self.assertEqual(400, rejected.exception.status_code)
                    client.assert_not_called()

                same_origin = provider.model_copy(update={"base_url": "https://relay.example:443/another/v1", "api_key": None})
                self.assertTrue(asyncio.run(main.save_providers([same_origin]))["providers"][0]["has_key"])
                other_origin = same_origin.model_copy(update={"base_url": foreign.base_url})
                self.assertFalse(asyncio.run(main.save_providers([other_origin]))["providers"][0]["has_key"])

    def test_default_address_cannot_adopt_an_orphaned_key_or_a_relay_key(self):
        for local_url in (None, "  ", "https://relay.example/v1"):
            with self.subTest(url=local_url), tempfile.TemporaryDirectory() as temp, mock.patch.dict(os.environ, {}, clear=True):
                root = Path(temp)
                shared = root / "api_providers.json"
                connections = root / "connections.json"
                credentials = root / "api.env"
                shared.write_text('[{"id":"openai","name":"OpenAI"}]')
                if local_url is not None:
                    connections.write_text(json.dumps({"connections": [{"id": "openai", "base_url": local_url}]}))
                credentials.write_text("API_PROVIDER_OPENAI_KEY=old-test-key\n")
                official = "https://api.openai.com/v1"
                with (
                    mock.patch.object(main, "api_providers_file", return_value=str(shared)),
                    mock.patch.object(main, "PROVIDER_CONNECTIONS_FILE", str(connections)),
                    mock.patch.object(main, "API_ENV_FILE", str(credentials)),
                    mock.patch.object(inspection_impl.httpx, "AsyncClient") as client,
                ):
                    current, = asyncio.run(main.api_providers())["providers"]
                    self.assertEqual(bool((local_url or "").strip()), current["has_key"])
                    payload = main.TestConnectionPayload(provider_id="openai", base_url=official)
                    for endpoint in (main.test_provider_connection, main.fetch_upstream_models_from_payload):
                        with self.assertRaises(HTTPException) as rejected:
                            asyncio.run(endpoint(payload))
                        self.assertEqual(400, rejected.exception.status_code)
                    client.assert_not_called()
                    reset = main.ApiProviderPayload(id="openai", base_url="  ")
                    saved, = asyncio.run(main.save_providers([reset]))["providers"]
                    self.assertEqual(official, saved["base_url"])
                    self.assertFalse(saved["has_key"])
                    self.assertNotIn("old-test-key", credentials.read_text())
                    self.assertEqual("", main.provider_inspection_api_key("openai", official))
                    unbound = reset.model_copy(update={"api_key": "unbound-test-key"})
                    self.assertFalse(asyncio.run(main.save_providers([unbound]))["providers"][0]["has_key"])
                    replacement = reset.model_copy(update={"base_url": official, "api_key": "fresh-test-key"})
                    asyncio.run(main.save_providers([replacement]))
                    self.assertEqual("fresh-test-key", main.provider_inspection_api_key("openai", official))
                    self.assertNotIn("fresh-test-key", shared.read_text())

    def test_dreamina_legacy_quality_reaches_cli_without_quality_argument(self):
        provider = {"id": "jimeng", "protocol": "jimeng"}
        references = [{"url": "/assets/reference.png"}]
        runtime = replace(main._PROVIDER_RUNTIME, provider_lookup=lambda _provider_id: provider)
        for quality in ("auto", "low", "medium", "high"):
            with self.subTest(quality=quality):
                executor = mock.AsyncMock(return_value="/assets/generated.png")
                with mock.patch.object(cli_impl, "generate_jimeng_provider_image", executor):
                    result = asyncio.run(runtime.execute_image(
                        "Turn the subject into a 3D avatar", "1536x2048",
                        quality, "5.0Pro", references, "jimeng",
                    ))
                self.assertEqual("/assets/generated.png", result.output.legacy)
                executor.assert_awaited_once_with(
                    "Turn the subject into a 3D avatar", "1536x2048",
                    "5.0Pro", references, provider,
                )

    def test_bound_codex_image_executor_preserves_checkpoint_signature(self):
        calls = []

        async def fake_codex_image(
            prompt,
            size,
            model,
            reference_images=None,
            provider=None,
        ):
            calls.append(
                (prompt, size, model, reference_images, provider)
            )
            return "generated"

        runtime = replace(
            main._PROVIDER_RUNTIME,
            provider_lookup=lambda _provider_id: {
                "id": "gpt-cli",
                "protocol": "codex",
            },
        )
        with mock.patch.object(
            cli_impl,
            "generate_codex_provider_image",
            fake_codex_image,
        ):
            result = asyncio.run(
                runtime.execute_image(
                    "prompt",
                    "1024x1024",
                    "auto",
                    "gpt-image-2",
                    [],
                    "gpt-cli",
                    checkpoint=lambda _result: None,
                )
            )

        self.assertEqual("generated", result.output.legacy)
        self.assertEqual(
            [
                (
                    "prompt",
                    "1024x1024",
                    "gpt-image-2",
                    [],
                    {"id": "gpt-cli", "protocol": "codex"},
                )
            ],
            calls,
        )

    def test_codex_image_helper_uses_gpt_5_5_for_generation_and_reference_edit(self):
        process = SimpleNamespace(
            returncode=0,
            communicate=mock.AsyncMock(return_value=(b"{}", b"")),
        )
        with (
            mock.patch.multiple(
                cli_impl,
                gpt_image_2_skill_executable=mock.Mock(return_value="/fake/gpt-image-2-skill"),
                gpt_image_2_skill_auth_file=mock.Mock(return_value=""),
                gpt_image_2_skill_auth_json=mock.Mock(return_value={}),
                gpt_image_2_skill_api_key=mock.Mock(return_value=""),
                gpt_image_2_skill_provider_args=mock.Mock(return_value=(["--provider", "codex"], "codex")),
                parse_gpt_image_2_skill_output=mock.Mock(return_value=({}, [])),
                codex_postprocess_image_to_requested_size=mock.Mock(side_effect=lambda path, *_: path),
                codex_output_url_from_path=mock.Mock(return_value="/assets/output/poster.png"),
            ),
            mock.patch.object(cli_impl.os.path, "isfile", return_value=True),
            mock.patch.object(cli_impl.asyncio, "create_subprocess_exec", mock.AsyncMock(return_value=process)) as create_process,
        ):
            for reference_count in (0, 5):
                with self.subTest(reference_count=reference_count):
                    refs = [f"/fake/reference-{i}.png" for i in range(reference_count)]
                    asyncio.run(cli_impl.generate_codex_provider_image_via_gpt_image_2_skill(
                        "illustrated poster", "1152x2048", "gpt-image-2", ref_paths=refs,
                    ))
                    args = list(create_process.await_args.args)
                    self.assertEqual("gpt-5.5", args[args.index("--model") + 1])
                    self.assertEqual("edit" if refs else "generate", args[args.index("images") + 1])
                    self.assertEqual(refs, [args[i + 1] for i, arg in enumerate(args) if arg == "--ref-image"])

    def test_codex_gpt_image_2_uses_codex_compatible_transparent_pipeline(self):
        process = SimpleNamespace(
            returncode=0,
            communicate=mock.AsyncMock(return_value=(b"{}", b"")),
        )
        create_process = mock.AsyncMock(return_value=process)
        provider_args = mock.Mock(
            side_effect=[
                (["--provider", "codex"], "codex"),
                (["--provider", "openai", "--api-key", "test"], "openai"),
            ]
        )

        with (
            mock.patch.object(
                cli_impl,
                "gpt_image_2_skill_executable",
                return_value="/fake/gpt-image-2-skill",
            ),
            mock.patch.object(
                cli_impl, "gpt_image_2_skill_auth_file", return_value=""
            ),
            mock.patch.object(
                cli_impl, "gpt_image_2_skill_auth_json", return_value={}
            ),
            mock.patch.object(
                cli_impl,
                "gpt_image_2_skill_provider_args",
                provider_args,
            ),
            mock.patch.object(
                cli_impl.asyncio,
                "create_subprocess_exec",
                create_process,
            ),
            mock.patch.object(
                cli_impl, "parse_gpt_image_2_skill_output", return_value=({}, [])
            ),
            mock.patch.object(cli_impl.os.path, "isfile", return_value=True),
            mock.patch.object(
                cli_impl,
                "codex_postprocess_image_to_requested_size",
                side_effect=lambda path, _size, _provider: path,
            ),
            mock.patch.object(
                cli_impl,
                "codex_output_url_from_path",
                return_value="/assets/output/transparent.png",
            ),
        ):
            image, _raw = asyncio.run(
                cli_impl.generate_codex_provider_image_via_gpt_image_2_skill(
                    "transparent icon",
                    "1024x1024",
                    "gpt-image-2",
                    transparent_png=True,
                )
            )
            asyncio.run(
                cli_impl.generate_codex_provider_image_via_gpt_image_2_skill(
                    "transparent icon",
                    "1024x1024",
                    "gpt-image-2",
                    transparent_png=True,
                )
            )

        codex_source_command = list(create_process.await_args_list[0].args)
        codex_extract_command = list(create_process.await_args_list[1].args)
        openai_command = list(create_process.await_args_list[2].args)
        self.assertEqual("gpt-5.5", codex_source_command[codex_source_command.index("--model") + 1])
        self.assertEqual("gpt-image-2", openai_command[openai_command.index("--model") + 1])
        self.assertIn(
            ["images", "generate"],
            [
                codex_source_command[index:index + 2]
                for index in range(len(codex_source_command) - 1)
            ],
        )
        self.assertNotIn(
            ["transparent", "generate"],
            [
                codex_source_command[index:index + 2]
                for index in range(len(codex_source_command) - 1)
            ],
        )
        self.assertNotIn("--background", codex_source_command)
        self.assertIn("--format", codex_source_command)
        self.assertIn(
            ["transparent", "extract"],
            [
                codex_extract_command[index:index + 2]
                for index in range(len(codex_extract_command) - 1)
            ],
        )
        self.assertIn("--strict", codex_extract_command)
        self.assertEqual(
            "auto",
            codex_extract_command[
                codex_extract_command.index("--matte-color") + 1
            ],
        )
        self.assertIn(
            ["images", "generate"],
            [
                openai_command[index:index + 2]
                for index in range(len(openai_command) - 1)
            ],
        )
        self.assertEqual(
            "transparent",
            openai_command[openai_command.index("--background") + 1],
        )
        self.assertEqual(
            "png", openai_command[openai_command.index("--format") + 1]
        )
        self.assertEqual("/assets/output/transparent.png", image["value"])

    def test_codex_transparent_edit_also_uses_local_alpha_extraction(self):
        process = SimpleNamespace(
            returncode=0,
            communicate=mock.AsyncMock(return_value=(b"{}", b"")),
        )
        create_process = mock.AsyncMock(return_value=process)

        with (
            mock.patch.object(
                cli_impl,
                "gpt_image_2_skill_executable",
                return_value="/fake/gpt-image-2-skill",
            ),
            mock.patch.object(
                cli_impl, "gpt_image_2_skill_auth_file", return_value=""
            ),
            mock.patch.object(
                cli_impl, "gpt_image_2_skill_auth_json", return_value={}
            ),
            mock.patch.object(
                cli_impl,
                "gpt_image_2_skill_provider_args",
                return_value=(["--provider", "codex"], "codex"),
            ),
            mock.patch.object(
                cli_impl.asyncio,
                "create_subprocess_exec",
                create_process,
            ),
            mock.patch.object(
                cli_impl, "parse_gpt_image_2_skill_output", return_value=({}, [])
            ),
            mock.patch.object(cli_impl.os.path, "isfile", return_value=True),
            mock.patch.object(
                cli_impl,
                "codex_postprocess_image_to_requested_size",
                side_effect=lambda path, _size, _provider: path,
            ),
            mock.patch.object(
                cli_impl,
                "codex_output_url_from_path",
                return_value="/assets/output/transparent-edit.png",
            ),
        ):
            asyncio.run(
                cli_impl.generate_codex_provider_image_via_gpt_image_2_skill(
                    "refine icon",
                    "1024x1024",
                    "gpt-image-2",
                    ref_paths=["/fake/reference.png"],
                    transparent_png=True,
                )
            )

        source_command = list(create_process.await_args_list[0].args)
        extract_command = list(create_process.await_args_list[1].args)
        self.assertIn(
            ["images", "edit"],
            [
                source_command[index:index + 2]
                for index in range(len(source_command) - 1)
            ],
        )
        self.assertNotIn("--background", source_command)
        self.assertEqual(
            "/fake/reference.png",
            source_command[source_command.index("--ref-image") + 1],
        )
        self.assertIn(
            ["transparent", "extract"],
            [
                extract_command[index:index + 2]
                for index in range(len(extract_command) - 1)
            ],
        )

    def test_gpt_image_2_skill_failure_keeps_structured_http_detail(self):
        stdout = json.dumps(
            {
                "ok": False,
                "error": {
                    "code": "http_error",
                    "message": "HTTP 400",
                    "detail": json.dumps(
                        {
                            "error": {
                                "message": "Unsupported image_generation option",
                                "param": "tools[0].background",
                            }
                        }
                    ),
                },
            }
        )

        message = cli_impl.gpt_image_2_skill_failure_message(stdout, "", 1)

        self.assertIn("HTTP 400", message)
        self.assertIn("Unsupported image_generation option", message)
        self.assertIn("tools[0].background", message)

    def test_base64_image_save_is_atomic_and_retryable(self):
        original = main._PROVIDER_PORTS.http_impl
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ports = replace(
                original,
                output_path_for=lambda filename, _category: str(
                    root / filename
                ),
                output_url_for=lambda filename, _category: (
                    f"/assets/output/{filename}"
                ),
            )
            http_impl.configure_ports(ports)
            image_data = {
                "type": "b64",
                "mime_type": "image/png",
                "value": base64.b64encode(self._VALID_PNG).decode(),
            }
            try:
                with mock.patch.object(
                    http_impl.os,
                    "replace",
                    side_effect=OSError("simulated interruption"),
                ):
                    with self.assertRaises(OSError):
                        asyncio.run(
                            http_impl.save_ai_image_to_output(
                                image_data,
                                stable_id="run-1-0",
                            )
                        )

                self.assertFalse((root / "online_run-1-0.png").exists())
                self.assertEqual([], list(root.glob(".*.tmp")))

                result = asyncio.run(
                    http_impl.save_ai_image_to_output(
                        image_data,
                        stable_id="run-1-0",
                    )
                )
            finally:
                http_impl.configure_ports(original)

            self.assertEqual(
                "/assets/output/online_run-1-0.png", result
            )
            self.assertEqual(
                ["online_run-1-0.png"],
                [item.name for item in root.iterdir()],
            )

    def test_batch_image_save_preserves_composite_name_prefix(self):
        original = main._PROVIDER_PORTS.http_impl
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ports = replace(
                original,
                output_path_for=lambda filename, _category: str(
                    root / filename
                ),
                output_url_for=lambda filename, _category: (
                    f"/assets/output/{filename}"
                ),
            )
            http_impl.configure_ports(ports)
            image_data = {
                "type": "b64",
                "mime_type": "image/png",
                "value": base64.b64encode(self._VALID_PNG).decode(),
            }
            try:
                result = asyncio.run(
                    http_impl.save_ai_image_to_output(
                        image_data,
                        stable_id="run-batch-0",
                        folder='角色探索：第一批/非法字符',
                        name_prefix=(
                            "7_Seedream/4.0_"
                            "一只红狐站在森林中央，电影感柔"
                        ),
                    )
                )
            finally:
                http_impl.configure_ports(original)

            expected = (
                "角色探索：第一批_非法字符/"
                "7_Seedream_4.0_一只红狐站在森林中央，电影感柔_"
                "online_run-batch-0.png"
            )
            self.assertEqual(f"/assets/output/{expected}", result)
            self.assertTrue((root / expected).is_file())

            source = root / "provider-local.png"
            source.write_bytes(self._VALID_PNG)
            http_impl.configure_ports(ports)
            try:
                copied = asyncio.run(
                    http_impl.save_ai_image_to_output(
                        {"type": "path", "value": str(source)},
                        stable_id="run-batch-1",
                        folder="角色探索",
                        name_prefix="本地提供方结果",
                    )
                )
            finally:
                http_impl.configure_ports(original)
            copied_name = (
                "角色探索/本地提供方结果_online_run-batch-1.png"
            )
            self.assertEqual(f"/assets/output/{copied_name}", copied)
            self.assertTrue((root / copied_name).is_file())

    def test_http_image_save_cleans_atomic_temp_before_retry(self):
        original = main._PROVIDER_PORTS.http_impl

        class FakeResponse:
            headers = {"Content-Type": "image/png"}
            content = ProviderRouteContractTests._VALID_PNG

            def raise_for_status(self):
                return None

        class FakeClient:
            def __init__(self, *_args, **_kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def get(self, _url):
                return FakeResponse()

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ports = replace(
                original,
                output_path_for=lambda filename, _category: str(
                    root / filename
                ),
                output_url_for=lambda filename, _category: (
                    f"/assets/output/{filename}"
                ),
            )
            http_impl.configure_ports(ports)
            image_data = {
                "type": "url",
                "value": "https://example.test/image.png",
            }
            try:
                with (
                    mock.patch.object(
                        http_impl.httpx, "AsyncClient", FakeClient
                    ),
                    mock.patch.object(
                        http_impl.os,
                        "replace",
                        side_effect=OSError("simulated interruption"),
                    ),
                ):
                    failed = asyncio.run(
                        http_impl.save_ai_image_to_output(
                            image_data,
                            stable_id="run-2-0",
                        )
                    )

                self.assertEqual(image_data["value"], failed)
                self.assertFalse((root / "online_run-2-0.png").exists())
                self.assertEqual([], list(root.glob(".*.tmp")))

                with mock.patch.object(
                    http_impl.httpx, "AsyncClient", FakeClient
                ):
                    result = asyncio.run(
                        http_impl.save_ai_image_to_output(
                            image_data,
                            stable_id="run-2-0",
                        )
                    )
            finally:
                http_impl.configure_ports(original)

            self.assertEqual(
                "/assets/output/online_run-2-0.png", result
            )
            self.assertEqual(
                ["online_run-2-0.png"],
                [item.name for item in root.iterdir()],
            )

    def test_remote_video_and_general_asset_are_stable_atomic_files(self):
        original = main._PROVIDER_PORTS.http_impl

        class FakeResponse:
            def __init__(self, content, content_type):
                self.content = content
                self.headers = {"Content-Type": content_type}

            def raise_for_status(self):
                return None

        class FakeClient:
            def __init__(self, *_args, **_kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def get(self, url):
                if str(url).endswith(".mp4"):
                    return FakeResponse(b"fake-video-bytes", "video/mp4")
                return FakeResponse(b"fake-audio-bytes", "audio/wav")

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            ports = replace(
                original,
                output_path_for=lambda filename, _category: str(
                    root / filename
                ),
                output_url_for=lambda filename, _category: (
                    f"/assets/output/{filename}"
                ),
            )
            http_impl.configure_ports(ports)
            try:
                with mock.patch.object(
                    http_impl.httpx, "AsyncClient", FakeClient
                ):
                    video = asyncio.run(
                        http_impl.save_remote_video_to_output(
                            "https://example.test/result.mp4",
                            prefix="generation_video_",
                            stable_id="run-1-video-0",
                        )
                    )
                    audio = asyncio.run(
                        http_impl.save_remote_asset_to_output(
                            "https://example.test/result.wav",
                            prefix="generation_audio_",
                            stable_id="run-1-audio-0",
                        )
                    )
            finally:
                http_impl.configure_ports(original)

            self.assertEqual(
                "/assets/output/generation_video_run-1-video-0.mp4",
                video,
            )
            self.assertEqual(
                "/assets/output/generation_audio_run-1-audio-0.wav",
                audio,
            )
            self.assertEqual(
                b"fake-video-bytes",
                (root / "generation_video_run-1-video-0.mp4").read_bytes(),
            )
            self.assertEqual(
                b"fake-audio-bytes",
                (root / "generation_audio_run-1-audio-0.wav").read_bytes(),
            )
            self.assertEqual([], list(root.glob("*.tmp")))

    def test_old_http_stream_keeps_its_application_timeout(self):
        observed_timeouts = []

        class FakeResponse:
            status_code = 200

            async def aiter_lines(self):
                yield "data: [DONE]"

        class FakeStream:
            async def __aenter__(self):
                return FakeResponse()

            async def __aexit__(self, *_args):
                return False

        class FakeClient:
            def __init__(self, *, timeout):
                observed_timeouts.append(timeout)

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            def stream(self, *_args, **_kwargs):
                return FakeStream()

        original = main._PROVIDER_PORTS.http_impl
        ports_a = replace(
            main._PROVIDER_PORTS,
            http_impl=replace(original, AI_REQUEST_TIMEOUT=11),
        )
        ports_b = replace(
            main._PROVIDER_PORTS,
            http_impl=replace(original, AI_REQUEST_TIMEOUT=22),
        )
        app_a = bind_provider_implementation(
            provider_implementation, ports_a
        )
        app_b = bind_provider_implementation(
            provider_implementation, ports_b
        )
        payload = SimpleNamespace(
            provider="fake", model="fake-model", ms_model=""
        )
        provider = {"id": "fake", "protocol": "openai"}

        async def collect(raw):
            return [item async for item in raw["events"]]

        async def exercise():
            http_impl.configure_ports(ports_a.http_impl)
            old_stream = await app_a.execute_http_text_stream(
                provider, payload, []
            )
            http_impl.configure_ports(ports_b.http_impl)
            new_stream = await app_b.execute_http_text_stream(
                provider, payload, []
            )
            await collect(old_stream)
            await collect(new_stream)

        try:
            with (
                mock.patch.object(
                    http_impl,
                    "resolve_chat_provider",
                    return_value=(
                        "https://fake.example/v1",
                        {},
                        "fake-model",
                    ),
                ),
                mock.patch.object(
                    http_impl.httpx, "AsyncClient", FakeClient
                ),
            ):
                asyncio.run(exercise())
        finally:
            http_impl.configure_ports(original)

        self.assertEqual([11, 22], observed_timeouts)

    def test_volcengine_media_rules_live_behind_http_adapter(self):
        removed_port_fields = {
            "looks_like_image_media_url",
            "probe_local_audio_duration_seconds",
            "volcengine_content_role",
            "volcengine_media_reference_url",
            "volcengine_video_duration",
            "volcengine_video_reference_content_items",
            "volcengine_video_resolution",
        }
        self.assertTrue(
            removed_port_fields.isdisjoint(HttpPorts.__annotations__)
        )

        with mock.patch.object(
            main,
            "reference_to_data_url",
            return_value="data:image/png;base64,fake",
        ) as convert:
            media_url = main.volcengine_media_reference_url(
                "/assets/input/reference.png"
            )

        self.assertEqual("data:image/png;base64,fake", media_url)
        convert.assert_called_once_with(
            {"url": "/assets/input/reference.png"},
            max_size=1536,
        )
        self.assertIsNone(main.volcengine_content_role("", "image"))
        self.assertEqual(
            "reference_audio",
            main.volcengine_content_role("", "audio"),
        )
        self.assertEqual(60, main.volcengine_video_duration(90))
        self.assertEqual(
            "1080p", main.volcengine_video_resolution("1080")
        )
        self.assertEqual(
            [
                {
                    "type": "video_url",
                    "video_url": {"url": "asset://video-id"},
                    "role": "reference_video",
                }
            ],
            asyncio.run(
                main.volcengine_video_reference_content_items(
                    "asset://video-id"
                )
            ),
        )

    def test_installed_http_ports_observe_replaced_provider_resolvers(self):
        provider = {
            "id": "dynamic",
            "name": "Dynamic",
            "base_url": "https://dynamic.example",
            "protocol": "openai",
            "chat_models": ["dynamic-model"],
        }
        with (
            mock.patch.object(
                main, "get_api_provider", return_value=provider
            ) as lookup,
            mock.patch.object(
                main,
                "provider_env_key_value",
                return_value="dynamic-key",
            ),
        ):
            base, headers, model = main.resolve_chat_provider(
                "dynamic", "dynamic-model", ""
            )

        lookup.assert_called_once_with("dynamic")
        self.assertEqual("https://dynamic.example/v1", base)
        self.assertEqual("Bearer dynamic-key", headers["Authorization"])
        self.assertEqual("dynamic-model", model)

    def test_image_params_empty_and_unknown_ids_remain_generic_api(self):
        providers = [
            {
                "id": "volcengine",
                "name": "Volcengine",
                "protocol": "volcengine",
                "enabled": True,
            }
        ]
        user = {"id": 1, "username": "tester", "role": "admin"}
        with (
            mock.patch.object(
                main.AUTH_SYSTEM,
                "needs_initial_setup",
                return_value=False,
            ),
            mock.patch.object(
                main.AUTH_SYSTEM, "user_for_session", return_value=user
            ),
            mock.patch.object(
                main, "load_api_providers", return_value=providers
            ),
        ):
            client = TestClient(main.app)
            try:
                empty = client.get("/api/image-params")
                unknown = client.get(
                    "/api/image-params", params={"provider_id": "missing"}
                )
            finally:
                client.close()

        self.assertEqual(200, empty.status_code)
        self.assertEqual("api", empty.json()["engine"])
        self.assertEqual(200, unknown.status_code)
        self.assertEqual("api", unknown.json()["engine"])


if __name__ == "__main__":
    unittest.main()

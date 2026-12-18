"""Exercise image input delivery at the last boundary before a paid request."""
import asyncio
import base64
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import HTTPException
from PIL import Image

from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()

import main
from infinite_canvas.providers import cli_impl, http_impl


class ImageReferenceDeliveryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.model = "gemini-nano-banana-3"
        self.provider = {
            "id": "test-image-input", "protocol": "openai", "enabled": True,
            "base_url": "https://task-cn.65536.space", "image_request_mode": "openai",
            "image_models": [self.model],
        }
        self.sent = []
        source = Path(main.output_path_for("reference-delivery.jpg", "output"))
        Image.new("RGB", (80, 120), "orange").save(source)
        self.source = source.read_bytes()
        self.ref = {"url": main.output_url_for(source.name, "output"), "kind": "image", "role": "image_1"}
        for lookup in ("get_api_provider", "get_api_provider_exact"):
            self.enterContext(patch.object(main, lookup, return_value=self.provider))
        self.enterContext(patch.object(main, "load_api_providers", return_value=[self.provider]))
        self.enterContext(patch.object(main, "provider_env_key_value", return_value="fixture"))
        self.enterContext(http_impl.bind_ports(main._PROVIDER_PORTS.http_impl))
        client = httpx.AsyncClient

        def respond(request):
            self.sent.append(request)
            return httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(self.source).decode()}]})

        self.enterContext(patch.object(httpx, "AsyncClient", side_effect=lambda *a, **kw:
                                      client(*a, transport=httpx.MockTransport(respond), **kw)))

    def payload(self, refs):
        return main.OnlineImageRequest(
            provider_id=self.provider["id"], model=self.model, prompt="Turn the head to the right",
            reference_images=refs, size="1360x2048", target_aspect_ratio="2:3", resolution_tier="2K",
            thinking_level="high", background="auto", catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

    async def test_canvas_jpeg_uses_same_65535_contract_for_implicit_and_explicit_default_url(self):
        for override in ({}, {"image_generation_endpoint": "/v1/images/generations"},
                         {"image_edit_endpoint": "https://task-api-1-cn.65535.space/v1/images/generations"}):
            with self.subTest(override=override), patch.dict(self.provider, override), patch.object(
                main, "require_current_user", return_value={"id": "tester", "role": "designer"},
            ):
                self.sent.clear()
                task = await main.create_canvas_image_task(self.payload([self.ref]))
                for _ in range(100):
                    result = await main.get_canvas_image_task(task["task_id"])
                    if result["status"] in {"succeeded", "failed"}:
                        break
                    await asyncio.sleep(.01)
                self.assertEqual("succeeded", result["status"])
                request, = self.sent
                self.assertEqual("/v1/images/generations", request.url.path)
                body = json.loads(request.content)
                self.assertEqual(("2:3", "2K"), (body["size"], body["resolution"]))
                self.assertNotIn("image_references", body.keys(), "65535 ignores the generic image field")
                url, = body["image_urls"]
                self.assertEqual(self.source, base64.b64decode(url.split(",")[1], validate=True))

    async def test_invalid_references_never_turn_into_text_only_or_partial_tasks(self):
        for invalid in ({"kind": "image", "url": ""}, {"url": "video.mp4", "kind": "video"}):
            for refs in ([invalid], [self.ref, invalid]):
                with self.subTest(refs=refs):
                    with self.assertRaises(HTTPException) as caught:
                        await main.online_image(self.payload(refs))
                    self.assertEqual(422, caught.exception.status_code)
        self.assertEqual([], self.sent)

    async def test_missing_file_surfaces_as_reference_error_on_canvas_task(self):
        with patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}):
            task = await main.create_canvas_image_task(self.payload([
                self.ref, {"kind": "image", "url": "/assets/output/missing-second-image.jpg"},
            ]))
            for _ in range(100):
                result = await main.get_canvas_image_task(task["task_id"])
                if result["status"] in {"succeeded", "failed"}:
                    break
                await asyncio.sleep(.01)
        self.assertEqual([], self.sent)
        self.assertEqual("failed", result["status"])
        self.assertEqual("reference_image_unavailable", result["error"])

    async def test_batch_preserves_image_type_for_extensionless_references(self):
        task = {"provider_id": self.provider["id"], "model": self.model, "prompt": "Edit the portrait",
                "reference_images": [{"url": "https://example.test/photo", "kind": "image"}]}
        start = AsyncMock(return_value=SimpleNamespace(id="run", status="queued"))
        with patch.object(main._GENERATION_RUNS, "start", start):
            await main._submit_batch_generation_task(task, owner="tester", batch_id="batch")
        run = start.await_args.args[0]
        self.assertEqual("image.edit", run.settings["operation"])
        self.assertEqual("https://example.test/photo", run.references[0]["url"])

    async def test_missing_file_never_reaches_any_image_endpoint(self):
        missing = {"kind": "image", "url": "/assets/output/reference-delivery-deleted.png"}
        self.enterContext(patch.object(http_impl, "upload_local_video_to_cloud", return_value={}))
        self.enterContext(patch.object(http_impl, "post_openai_responses", side_effect=AssertionError("incomplete edit")))
        for mode in ("openai", "openai-json", "openai-responses", "apimart", "gemini", "volcengine"):
            self.provider.update(protocol=mode if mode in ("apimart", "gemini", "volcengine") else "openai",
                                 image_request_mode=mode if mode.startswith("openai") else "openai",
                                 base_url="https://example.test")
            with self.subTest(mode=mode):
                with self.assertRaises(HTTPException) as caught:
                    if mode == "gemini":
                        await http_impl.generate_gemini_provider_image("Edit", "1024x1024", "gemini-test-image",
                                                                       [self.ref, missing], self.provider)
                    elif mode == "volcengine":
                        await http_impl.generate_volcengine_provider_image("Edit", "1024x1024", "seedream",
                                                                           [self.ref, missing], self.provider)
                    else:
                        await http_impl.generate_http_provider_image("Edit", "1024x1024", "auto", "gpt-image-2",
                                                                     [missing, self.ref], self.provider["id"])
                self.assertEqual(422, caught.exception.status_code)
        self.assertEqual([], self.sent)

    async def test_configured_transport_limit_cannot_silently_remove_the_last_image(self):
        with patch.object(main, "ONLINE_IMAGE_REFERENCE_MAX", 1), self.assertRaises(HTTPException) as caught:
            await http_impl.generate_http_provider_image("Edit", "1024x1024", "auto", "gpt-image-2",
                                                         [self.ref, self.ref], self.provider["id"])
        self.assertEqual("input_maximum", caught.exception.detail["code"])
        self.assertEqual([], self.sent)

    async def test_mask_without_a_source_never_submits_a_generation(self):
        with self.assertRaises(HTTPException):
            await http_impl.generate_http_provider_image("Edit", "1024x1024", "auto", "gpt-image-2",
                                                         [{**self.ref, "role": "mask"}], self.provider["id"])
        self.assertEqual([], self.sent)

    async def test_cli_rejects_incomplete_or_truncated_reference_lists_before_launch(self):
        with cli_impl.bind_ports(main._PROVIDER_PORTS.cli_impl), patch.object(main, "ONLINE_IMAGE_REFERENCE_MAX", 1):
            for refs in ([{"url": ""}], [self.ref, self.ref]):
                with self.subTest(refs=refs), self.assertRaises(HTTPException):
                    await cli_impl.codex_reference_paths(refs)
        with patch.object(cli_impl, "run_jimeng_cli", side_effect=AssertionError("unexpected CLI request")):
            with self.assertRaises(HTTPException):
                await cli_impl.generate_jimeng_provider_image("Edit", "1024x1024", "5.0Pro", [{"url": ""}])

    async def test_an_edit_with_lost_references_never_restarts_as_text_to_image(self):
        frozen = main.ImageRun("Change only the eyes", settings={
            "model": self.model, "provider_id": self.provider["id"], "operation": "image.edit",
        })
        with self.assertRaises(HTTPException) as caught:
            await main._GENERATION_EXECUTOR.execute(frozen)
        self.assertEqual(422, caught.exception.status_code)
        self.assertEqual([], self.sent)

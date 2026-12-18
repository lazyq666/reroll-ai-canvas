import base64
import asyncio
import contextlib
import json
import socket
import unittest
from io import BytesIO
from unittest.mock import patch

import httpx
from fastapi import HTTPException
from PIL import Image

from tests.runtime_env import ensure_test_workspace
from tests.test_layered_psd import _parse_layer_records
from infinite_canvas.image_repair import binary_mask_request_size

ensure_test_workspace()

import main


def png_data(size=(32, 32), color=(20, 30, 40, 255)):
    with BytesIO() as stream:
        Image.new("RGBA", size, color).save(stream, "PNG")
        return base64.b64encode(stream.getvalue()).decode("ascii")


class NanoBanana3Tests(unittest.IsolatedAsyncioTestCase):
    def image_ref(self, name, image, format="PNG"):
        image.save(main.output_path_for(name, "output"), format)
        return {"url": main.output_url_for(name, "output"), "kind": "image"}

    def connect(self, protocol, base_url, handle_request):
        provider = {
            "id": "test-nano-banana",
            "name": "Test provider",
            "base_url": base_url,
            "protocol": protocol,
            "image_request_mode": "openai",
            "image_models": ["nano-banana-3"],
            "enabled": True,
        }
        client = httpx.AsyncClient
        requests = []

        def handle(request):
            requests.append(request)
            return handle_request(request)

        def mock_client(*args, **kwargs):
            proxy = kwargs.pop("proxy", None)

            def send(request):
                request.extensions["test_proxy"] = proxy
                return handle(request)

            return client(*args, transport=httpx.MockTransport(send), **kwargs)

        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(main, "get_api_provider", return_value=provider))
            stack.enter_context(patch.object(main, "load_api_providers", return_value=[provider]))
            stack.enter_context(patch.object(main, "provider_env_key_value", return_value="fixture-token"))
            stack.enter_context(patch.object(httpx, "AsyncClient", side_effect=mock_client))
            self.addCleanup(stack.pop_all().close)
        return provider["id"], requests

    async def test_gemini_alias_generates_with_global_cloud_endpoint_and_image_options(self):
        provider_id, requests = self.connect(
            "gemini", "http://us-central1-aiplatform.googleapis.com/v1/projects/example/locations/us-central1",
            lambda request: httpx.Response(200, json={"candidates": [{"content": {"parts": [
                {"inlineData": {"mimeType": "image/png", "data": png_data(color=(20, 30, 40, 0))}},
            ]}}]}),
        )
        result = await main.online_image(main.OnlineImageRequest(
            provider_id=provider_id, model="nano-banana-3", prompt="A white daisy",
            target_aspect_ratio="1:1", resolution_tier="8K", thinking_level="high",
            background="transparent", catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        ))
        self.assertEqual(1, len(requests))
        self.assertEqual(
            "https://aiplatform.googleapis.com/v1/projects/example/locations/global/publishers/google/models/"
            "gemini-nano-banana-3:generateContent", str(requests[0].url),
        )
        self.assertEqual("Bearer fixture-token", requests[0].headers["Authorization"])
        config = json.loads(requests[0].content)["generationConfig"]
        self.assertEqual("HIGH", config["thinkingConfig"]["thinkingLevel"])
        self.assertEqual("8K", config["imageConfig"]["imageSize"])
        self.assertEqual("TRANSPARENT", config["imageConfig"]["background"])
        self.assertEqual({"mimeType": "image/png"}, config["imageConfig"]["imageOutputOptions"])
        self.assertNotIn("responseFormat", config)
        self.assertTrue(result)
        await main.online_image(main.OnlineImageRequest(
            provider_id=provider_id, model="nano-banana-3", prompt="Change the flower",
            reference_images=[{"url": f"data:image/png;base64,{png_data()}", "kind": "image"}],
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        ))
        parts = json.loads(requests[1].content)["contents"][0]["parts"]
        self.assertEqual({"mimeType": "image/png", "data": png_data()}, parts[1]["inlineData"])

    async def test_gemini_relay_keeps_the_configured_alias_on_the_wire(self):
        pid, requests = self.connect("gemini", "https://relay.example", lambda _: httpx.Response(
            200, json={"candidates": [{"content": {"parts": [
                {"inlineData": {"mimeType": "image/png", "data": png_data()}},
            ]}}]},
        ))
        await main.online_image(main.OnlineImageRequest(
            provider_id=pid, model="nano-banana-3", prompt="A flower",
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        ))
        self.assertEqual("/v1beta/models/nano-banana-3:generateContent", requests[0].url.path)

    async def test_gemini_layer_task_exports_aligned_psd(self):
        def image_part(data):
            return {"inlineData": {"mimeType": "image/png", "data": data}}

        def generate(request):
            foreground = Image.new("RGBA", (32, 32))
            foreground.paste((12, 34, 56, 255), (0, 0, 10, 10))
            with BytesIO() as stream:
                foreground.save(stream, "PNG")
                foreground_data = base64.b64encode(stream.getvalue()).decode("ascii")
            return httpx.Response(200, json={"candidates": [{"finishReason": "STOP", "content": {"parts": [
                {"thought": True, **image_part(png_data(size=(1, 1)))},
                image_part(png_data()), {"text": "Foreground follows"}, image_part(foreground_data),
            ]}}]})

        provider_id, requests = self.connect("gemini", "https://generativelanguage.googleapis.com", generate)
        payload = main.LayerDecompositionRequest(
            provider_id=provider_id, model="nano-banana-3", prompt="Separate the apple",
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
            image={"url": f"data:image/png;base64,{png_data()}", "kind": "image"},
        )
        with patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}):
            started = await main.create_canvas_layer_decomposition_task(payload)
            for _ in range(100):
                task = await main.get_canvas_layer_decomposition_task(started["task_id"])
                if task["status"] in {"succeeded", "failed"}:
                    break
                await asyncio.sleep(0.02)
        self.assertEqual("succeeded", task["status"], task)
        self.assertEqual(provider_id, task["provider_id"])
        self.assertEqual("nano-banana-3", task["model"])
        config = json.loads(requests[0].content)["generationConfig"]
        self.assertEqual("HIGH", config["thinkingConfig"]["thinkingLevel"])
        self.assertEqual({"imageSize": "2K"}, config["imageConfig"])
        self.assertEqual({"image": {"mimeType": "IMAGE_PNG"}}, config["responseFormat"])
        result = task["result"]
        manifest = result["manifest"]
        self.assertEqual((32, 32), (manifest["canvas_width"], manifest["canvas_height"]))
        self.assertEqual(1, manifest["layers"][0]["z_index"])
        self.assertEqual([0, 0, 32, 32], manifest["layers"][0]["absolute_bbox"])
        for url in result["images"]:
            with Image.open(main.output_file_from_url(url)) as image:
                self.assertEqual(("RGBA", (32, 32)), (image.mode, image.size))
        base = {"role": "base", "media": result["base"], "absolute_bbox": [0, 0, 32, 32], "z_index": 0}
        layer = {**result["layers"][0], "role": "layer", "media": {"url": result["layers"][0]["url"]}}
        exported = main.build_layer_decomposition_psd({"nodes": [{
            "id": "layers", "type": "smart-layer-decomposition",
            "layerDecompositionManifest": manifest, "layerDecompositionItems": [base, layer],
        }]}, "layers", resolve_media=main.output_file_from_url)
        header, layers = _parse_layer_records(exported.content)
        self.assertEqual((32, 32), (header["width"], header["height"]))
        self.assertEqual([(0, 0, 32, 32)] * 2, [entry["bounds"] for entry in layers])

    async def test_json_relay_uses_capability_for_generation_and_reference_edits(self):
        provider_id, requests = self.connect("openai", "https://relay.example", lambda request: httpx.Response(
            200, json={"data": [{"b64_json": png_data(color=(20, 30, 40, 0))}]},
        ))
        for images in ([], [{"url": f"data:image/png;base64,{png_data()}", "kind": "image"}]):
            result = await main.online_image(main.OnlineImageRequest(
                provider_id=provider_id, model="nano-banana-3", prompt="A flower",
                reference_images=images, target_aspect_ratio="1:1", resolution_tier="8K",
                background="transparent", thinking_level="minimal",
                catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
            ))
            self.assertEqual(1, len(result["images"]))
        generate, edit = [json.loads(request.content) for request in requests]
        self.assertEqual("nano-banana-3", generate["model"])
        self.assertEqual("8K", generate["resolution"])
        self.assertEqual("minimal", generate["thinking_level"])
        self.assertEqual("transparent", generate["background"])
        self.assertNotIn("image_references", generate)
        self.assertEqual([{"url": f"data:image/png;base64,{png_data()}", "reference_type": "reference"}], edit["image_references"])
        for invalid in ({"background": "opaque"}, {"thinking_level": "low"}, {"resolution_tier": "16K"}):
            with self.subTest(invalid=invalid), self.assertRaises(HTTPException) as error:
                await main.online_image(main.OnlineImageRequest(
                    provider_id=provider_id, model="nano-banana-3", prompt="A flower",
                    catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision, **invalid,
                ))
            self.assertEqual(422, error.exception.status_code)
        self.assertEqual(2, len(requests))

    async def test_8k_relay_submissions_each_request_one_output(self):
        provider_id, requests = self.connect("openai", "https://relay.example", lambda request: httpx.Response(
            200, json={"data": [{"b64_json": png_data()}]},
        ))
        result = await main.online_image(main.OnlineImageRequest(
            provider_id=provider_id, model="nano-banana-3", prompt="Two variants",
            target_aspect_ratio="1:1", resolution_tier="8K", n=2,
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        ))
        self.assertEqual(2, len(result["images"]))
        self.assertEqual([1, 1], [json.loads(request.content)["n"] for request in requests])

    async def test_apimart_layer_job_uses_documented_order_and_polls_the_submit_id(self):
        foreground = Image.new("RGBA", (32, 32))
        foreground.paste((12, 34, 56, 255), (4, 7, 12, 14))
        with BytesIO() as stream:
            foreground.save(stream, "PNG")
            foreground_b64 = base64.b64encode(stream.getvalue()).decode("ascii")

        def handle(request):
            if request.method == "POST":
                return httpx.Response(200, json={"data": [{"task_id": "task-layer-fixture"}]})
            if request.url.path == "/v1/tasks/task-layer-fixture":
                return httpx.Response(200, json={"data": {"id": "task-layer-fixture", "status": "completed", "result": {"images": [
                    {"url": ["https://93.184.215.14/scene.png"]}, {"url": ["https://93.184.215.14/foreground.png"]},
                ]}}})
            if request.url.path in {"/scene.png", "/foreground.png"}:
                encoded = png_data() if request.url.path == "/scene.png" else foreground_b64
                return httpx.Response(200, content=base64.b64decode(encoded), headers={"Content-Type": "image/png"})
            self.fail(f"Unexpected transport route: {request.method} {request.url.path}")

        provider_id, requests = self.connect("apimart", "https://api.apimart.ai", handle)
        payload = main.LayerDecompositionRequest(
            provider_id=provider_id, model="nano-banana-3", prompt="Extract the foreground",
            image={"url": f"data:image/png;base64,{png_data()}", "kind": "image"},
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )
        with patch.object(main, "APIMART_IMAGE_INITIAL_POLL_DELAY", 0):
            result = await main._run_generation_inline(main._layer_decomposition_run(payload))
        body = json.loads(requests[0].content)
        self.assertEqual("gemini-nano-banana-3", body["model"])
        self.assertEqual("high", body["thinking_level"])
        self.assertEqual("2K", body["resolution"])
        self.assertGreaterEqual(requests[0].extensions["timeout"]["read"], 300)
        self.assertTrue(body["layer_decomposition"])
        self.assertNotIn("background", body)
        self.assertIn("Extract the foreground", body["prompt"])
        self.assertEqual(1, len(body["image_urls"]))
        self.assertEqual("task-layer-fixture", result["manifest"]["upstream_task_id"])
        self.assertEqual([0, 0, 32, 32], result["layers"][0]["absolute_bbox"])
        self.assertEqual(["/v1/images/generations", "/v1/tasks/task-layer-fixture", "/scene.png", "/foreground.png"],
                         [request.url.path for request in requests])

    def layer_payload(self, pid, image=None):
        return main.LayerDecompositionRequest(
            provider_id=pid, model="nano-banana-3", prompt="Separate the flower", resolution_tier="1K",
            image=image or {"url": f"data:image/png;base64,{png_data()}", "kind": "image"},
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )

    async def test_space_layer_unknown_submission_never_tries_a_second_key(self):
        def handle(request):
            if case == "timeout":
                raise httpx.ReadTimeout("unknown", request=request)
            if case == "no-id":
                return httpx.Response(200, json={"status": "pending"})
            if case == "bad-result":
                return httpx.Response(200, json={"id": "img_incomplete", "status": "done", "image_count": 3})
            return httpx.Response(502, text="gateway failure")

        pid, requests = self.connect("openai", "https://task-cn.65536.space", handle)
        with patch.object(main._PROVIDER_RUNTIME, "provider_keys_lookup", return_value=["key-a", "key-b"]):
            for case in ("timeout", "no-id", "bad-result", "gateway"):
                with self.subTest(case=case):
                    requests.clear()
                    with self.assertRaises(HTTPException):
                        await main._run_generation_inline(main._layer_decomposition_run(self.layer_payload(pid)))
                    self.assertEqual(["POST"], [r.method for r in requests])

    async def test_space_layer_blocked_file_stops_polling_and_preserves_id(self):
        def handle(request):
            if request.method == "POST":
                return httpx.Response(202, json={"id": "img_blocked", "status": "pending"})
            return httpx.Response(200, json={
                "id": "img_blocked", "status": "done",
                "result_urls": ["https://127.0.0.1/0.jpg", "https://93.184.215.14/1.png"],
            })

        pid, requests = self.connect("openai", "https://task-cn.65536.space", handle)
        with patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}):
            started = await main.create_canvas_layer_decomposition_task(self.layer_payload(pid))
            for _ in range(25):
                task = await main.get_canvas_layer_decomposition_task(started["task_id"])
                if task["status"] == "failed":
                    break
                await asyncio.sleep(0.02)
        self.assertEqual("failed", task["status"])
        self.assertIn("layer_download_blocked", task["error"])
        self.assertEqual(["img_blocked"], task["diagnostics"]["upstream_task_ids"])
        self.assertEqual(["POST", "GET"], [r.method for r in requests])

    async def test_space_layer_timeout_retries_only_retrieval_once(self):
        def handle(request):
            if request.method == "POST":
                return httpx.Response(202, json={"id": "img_timeout", "status": "pending"})
            if request.url.path == "/v1/tasks/img_timeout":
                return httpx.Response(200, json={
                    "id": "img_timeout", "status": "done",
                    "result_urls": ["https://93.184.215.14/0.jpg", "https://93.184.215.14/1.png"],
                })
            raise httpx.ReadTimeout("private", request=request)

        pid, requests = self.connect("openai", "https://task-cn.65536.space", handle)
        with patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}):
            started = await main.create_canvas_layer_decomposition_task(self.layer_payload(pid))
            for _ in range(100):
                task = await main.get_canvas_layer_decomposition_task(started["task_id"])
                if task["status"] == "failed":
                    break
                await asyncio.sleep(0.02)
        self.assertEqual("failed", task["status"])
        self.assertIn("layer_download_failed", task["error"])
        self.assertNotIn("private", task["error"])
        self.assertEqual(["img_timeout"], task["diagnostics"]["upstream_task_ids"])
        self.assertEqual(["POST", "GET", "GET", "GET", "GET"], [r.method for r in requests])

    async def test_space_layer_remote_input_is_fetched_and_validated_before_submission(self):
        source = png_data((96, 64))
        def handle(request):
            if request.method == "GET":
                return httpx.Response(200, content=base64.b64decode(source))
            return httpx.Response(200, json={
                "id": "img_remote", "status": "done",
                "result_urls": [f"data:image/png;base64,{png_data()}", f"data:image/png;base64,{png_data(color=(1, 2, 3, 128))}"],
            })

        pid, requests = self.connect("openai", "https://task-cn.65536.space", handle)
        payload = self.layer_payload(pid, {"url": "https://93.184.215.14/source.png", "kind": "image"})
        await main._run_generation_inline(main._layer_decomposition_run(payload))
        self.assertEqual(["GET", "POST"], [r.method for r in requests])
        self.assertNotIn("Authorization", requests[0].headers)
        inputs = json.loads(requests[1].content)["input"]
        self.assertEqual([f"data:image/png;base64,{source}"], inputs["image_urls"])
        self.assertEqual("3:2", inputs["size"])
        payload.image.url = "https://127.0.0.1/source.png"
        with self.assertRaises(HTTPException) as failure:
            await main._run_generation_inline(main._layer_decomposition_run(payload))
        self.assertEqual(422, failure.exception.status_code)
        self.assertEqual(2, len(requests))

    async def test_space_layer_task_sends_original_with_ratio_and_polls_the_submitted_id(self):
        ref = self.image_ref("space-source.png", Image.new("RGBA", (128, 193), "purple"))
        source = main.reference_to_data_url(ref)

        def handle(request):
            if request.method == "POST":
                return httpx.Response(202, json={"id": "img_abc123", "kind": "image", "status": "pending"})
            if request.url.path == "/v1/tasks/img_abc123":
                return httpx.Response(200, json={
                    "id": "img_abc123", "kind": "image", "status": "done", "image_count": 2,
                    "result_urls": ["https://93.184.215.14/0.png", "https://93.184.215.14/1.png"],
                })
            alpha = 255 if request.url.path == "/0.png" else 128
            return httpx.Response(200, content=base64.b64decode(png_data((32, 48), (1, 2, 3, alpha))))

        pid, requests = self.connect("openai", "https://task-cn.65536.space", handle)
        payload = self.layer_payload(pid, ref)
        result = await main._run_generation_inline(main._layer_decomposition_run(payload))
        self.assertEqual(["/v1/tasks", "/v1/tasks/img_abc123", "/0.png", "/1.png"],
                         [request.url.path for request in requests])
        self.assertEqual(["POST", "GET", "GET", "GET"], [request.method for request in requests])
        body = json.loads(requests[0].content)
        self.assertEqual("image", body["kind"])
        self.assertEqual("gemini-nano-banana-3", body["model"])
        self.assertEqual([source], body["input"]["image_urls"])
        self.assertNotIn("image_references", body["input"])
        self.assertEqual("2:3", body["input"]["size"])
        self.assertEqual("1K", body["input"]["resolution"])
        self.assertEqual("high", body["input"]["thinking_level"])
        self.assertIn("Separate the flower", body["input"]["prompt"])
        self.assertEqual("img_abc123", result["manifest"]["upstream_task_id"])

        requests.clear()
        recovered = await main._PROVIDER_RUNTIME.execute_recovery(pid, "img_abc123", "image_layer_decomposition_full_canvas")
        self.assertEqual([("GET", "/v1/tasks/img_abc123")], [(r.method, r.url.path) for r in requests])
        self.assertEqual("full_canvas", recovered.output.legacy["layout"])
        self.assertEqual("img_abc123", recovered.output.legacy["layers"][0]["image"]["space_task_id"])

    async def test_space_edit_converts_only_the_reference_field_at_submission(self):
        pid, requests = self.connect("openai", "https://task-cn.65536.space", lambda request: httpx.Response(
            200, json={"data": [{"b64_json": png_data(color=(20, 30, 40, 0))}]},
        ))
        provider = main.get_api_provider(pid)
        model = "gemini-nano-banana-3"
        provider["image_models"] = [model]
        urls = [f"data:image/png;base64,{png_data()}", f"data:image/png;base64,{png_data(color=(1, 2, 3, 255))}"]
        args = dict(provider_id=pid, model=model, prompt="Complete the cropped character",
                    target_aspect_ratio="2:3", resolution_tier="2K", background="transparent",
                    thinking_level="medium", catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision)
        for count in (0, 1, 2):
            refs = [{"url": url, "kind": "image"} for url in urls[:count]]
            await main.online_image(main.OnlineImageRequest(**args, reference_images=refs))
        self.assertEqual(["/v1/images/generations"] * 3, [r.url.path for r in requests])
        plain, single, multiple = [json.loads(r.content) for r in requests]
        self.assertEqual({"model": model, "prompt": args["prompt"], "n": 1, "size": "2:3",
                          "resolution": "2K", "background": "transparent", "output_format": "png",
                          "thinking_level": "medium"}, plain)
        self.assertEqual({**plain, "image_urls": urls[:1]}, single)
        self.assertEqual({**plain, "image_urls": urls}, multiple)

    async def test_space_edit_preserves_custom_endpoints_and_unrelated_relays(self):
        pid, requests = self.connect("openai", "https://task-api-1-cn.65535.space/v1", lambda request: httpx.Response(
            200, json={"data": [{"b64_json": png_data()}]},
        ))
        provider = main.get_api_provider(pid)
        url = f"data:image/png;base64,{png_data()}"
        for override, path in [({}, "/v1/images/generations"), ({"image_edit_endpoint": "/edit"}, "/edit"),
                               ({"image_generation_endpoint": "/generate"}, "/generate"),
                               ({"base_url": "https://task-cn.65536.space.example"}, "/v1/images/generations")]:
            with self.subTest(override=override), patch.dict(provider, override):
                await main.online_image(main.OnlineImageRequest(
                    provider_id=pid, model="nano-banana-3", prompt="A flower",
                    reference_images=[{"url": url, "kind": "image"}],
                    catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
                ))
                self.assertEqual(path, requests[-1].url.path)
                body = json.loads(requests[-1].content)
                if override:
                    self.assertEqual([{"url": url, "reference_type": "reference"}], body["image_references"])
                    self.assertNotIn("image_urls", body)
                else:
                    self.assertEqual([url], body["image_urls"])
                    self.assertNotIn("image_references", body)

    async def test_space_gpt_image_edit_still_uploads_multipart_files(self):
        pid, requests = self.connect("openai", "https://task-cn.65536.space", lambda request: httpx.Response(
            200, json={"data": [{"b64_json": png_data()}]},
        ))
        main.get_api_provider(pid)["image_models"] = ["gpt-image-2"]
        ref = self.image_ref("gpt-reference.png", Image.new("RGB", (64, 64)))
        await main.online_image(main.OnlineImageRequest(
            provider_id=pid, model="gpt-image-2", prompt="A flower", reference_images=[ref],
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        ))
        self.assertEqual(["/v1/images/edits"], [r.url.path for r in requests])
        self.assertIn("multipart/form-data", requests[0].headers["content-type"])
        self.assertIn(b"gpt-reference.png", requests[0].content)
        self.assertNotIn(b"image_urls", requests[0].content)

    async def test_space_layer_protocol_is_scoped_to_default_endpoint_and_layer_jobs(self):
        pid, requests = self.connect("openai", "https://task-cn.65536.space", lambda request: httpx.Response(
            200, json={"data": [{"b64_json": png_data()}, {"b64_json": png_data(color=(3, 2, 1, 128))}]},
        ))
        provider = main.get_api_provider(pid)
        self.assertTrue(main.image_task_url_for_provider(provider, "img_abc123").endswith("/v1/images/tasks/img_abc123"))
        provider["image_generation_endpoint"] = "/custom/image"
        payload = self.layer_payload(pid)
        await main._run_generation_inline(main._layer_decomposition_run(payload))
        self.assertEqual(["/custom/image"], [r.url.path for r in requests])
        self.assertIn("image_references", json.loads(requests[0].content))

    async def test_layer_jpeg_base_becomes_png_but_jpeg_foreground_is_rejected(self):
        with BytesIO() as stream:
            Image.new("RGB", (32, 32), "white").save(stream, "JPEG")
            jpeg = stream.getvalue()
        overlay = base64.b64decode(png_data(color=(0, 0, 200, 128)))

        def handle(request):
            if request.method == "POST":
                return httpx.Response(200, json={
                    "id": "img_jpeg", "status": "done",
                    "result_urls": ["https://93.184.215.14/0.jpg", "https://93.184.215.14/1.png"],
                })
            return httpx.Response(200, content=jpeg if request.url.path == "/0.jpg" else overlay)

        pid, _ = self.connect("openai", "https://task-cn.65536.space", handle)
        payload = self.layer_payload(pid)
        result = await main._run_generation_inline(main._layer_decomposition_run(payload))
        url = result["base"]["url"]
        self.assertTrue(url.endswith(".png"))
        with Image.open(main.output_file_from_url(url)) as base:
            self.assertEqual(("PNG", "RGBA", (255, 255)), (base.format, base.mode, base.getchannel("A").getextrema()))
        overlay = jpeg
        with self.assertRaises(HTTPException) as failure:
            await main._run_generation_inline(main._layer_decomposition_run(payload))
        self.assertIn("layer_mime", failure.exception.detail)

    async def test_layer_download_errors_distinguish_network_blocks_from_bad_files(self):
        with BytesIO() as stream:
            Image.new("RGB", (32, 32), "white").save(stream, "JPEG")
            jpeg = base64.b64encode(stream.getvalue()).decode("ascii")
        def handle(request):
            if request.method == "POST":
                return httpx.Response(200, json={"data": [url, {"b64_json": png_data()}]})
            if request.url.path == "/timeout":
                raise httpx.ReadTimeout("sensitive", request=request)
            return httpx.Response(403 if request.url.path == "/denied" else 200, content=b"broken")

        pid, requests = self.connect("openai", "https://relay.example", handle)
        payload = self.layer_payload(pid)
        for url, marker in (
            ("https://127.0.0.1/?signature=sensitive", "layer_download_blocked"),
            ("https://93.184.215.14/denied?signature=sensitive", "layer_download_failed"),
            ("https://93.184.215.14/timeout", "layer_download_failed"),
            ("https://93.184.215.14/corrupt", "corrupt_image"),
            ("data:image/jpeg;base64,!!!", "corrupt_image"),
            (f"data:image/jpeg;base64,{jpeg}", "layer_mime"),
        ):
            with self.subTest(url=url):
                with self.assertRaises(HTTPException) as failure:
                    await main._run_generation_inline(main._layer_decomposition_run(payload))
                self.assertIn(marker, failure.exception.detail)
                self.assertNotIn("sensitive", failure.exception.detail)
        self.assertFalse(any(r.url.host == "127.0.0.1" for r in requests))

    async def test_space_layer_result_uses_local_proxy_only_for_this_tasks_https_files(self):
        url = "https://result-2.65535.space/jobs/img_abc123/0.jpg"
        proxy = "http://127.0.0.1:7897"
        def handle(request):
            if request.method == "POST":
                return httpx.Response(202, json={"id": "img_abc123", "status": "pending"})
            if request.url.path == "/v1/tasks/img_abc123":
                return httpx.Response(200, json={
                    "id": "img_abc123", "status": "done",
                    "result_urls": [url, "https://result-2.65535.space/jobs/img_abc123/1.png"],
                })
            self.assertEqual(proxy, request.extensions["test_proxy"])
            self.assertNotIn("Authorization", request.headers)
            self.assertEqual("result-2.65535.space", request.url.host)
            if redirect:
                return httpx.Response(302, headers={"Location": "http://127.0.0.1/private"})
            alpha = 255 if request.url.path.endswith("0.jpg") else 128
            return httpx.Response(200, content=base64.b64decode(png_data(color=(1, 2, 3, alpha))))

        redirect = False
        pid, requests = self.connect("openai", "https://task-cn.65536.space/v1", handle)
        payload = self.layer_payload(pid)
        def job():
            return main._run_generation_inline(main._layer_decomposition_run(payload))

        addresses = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.0.107", 443))]
        with patch("socket.getaddrinfo", return_value=addresses), \
                patch("urllib.request.getproxies", return_value={"https": proxy}), \
                patch("urllib.request.proxy_bypass", return_value=False):
            self.assertEqual(1, len((await job())["layers"]))
            redirect = True
            with self.assertRaises(HTTPException):
                await job()
            self.assertFalse(any(r.url.host == "127.0.0.1" for r in requests))
            redirect = False
            for url in [
                "https://result-2.65535.space/jobs/img_other/0.jpg",
                "https://result-2.65535.space.evil.example/jobs/img_abc123/0.jpg",
                "http://result-2.65535.space/jobs/img_abc123/0.jpg",
                "https://198.18.0.107/jobs/img_abc123/0.jpg",
                "https://result-2.65535.space:444/jobs/img_abc123/0.jpg",
                "https://result-2.65535.space/jobs/img_abc123/../../secret",
            ]:
                with self.subTest(url=url), self.assertRaises(HTTPException):
                    await job()
                self.assertEqual("/v1/tasks/img_abc123", requests[-1].url.path)
            url = "https://result-2.65535.space/jobs/img_abc123/0.jpg"
            addresses.append((socket.AF_INET, socket.SOCK_STREAM, 6, "", ("10.0.0.1", 443)))
            with self.assertRaises(HTTPException):
                await job()
            self.assertEqual("/v1/tasks/img_abc123", requests[-1].url.path)

    async def test_generic_layer_job_rejects_foreground_on_a_different_canvas(self):
        provider_id, requests = self.connect("openai", "https://relay.example", lambda request: httpx.Response(
            200, json={"data": [
                {"b64_json": png_data()}, {"b64_json": png_data(size=(15, 15), color=(20, 30, 40, 0))},
            ]},
        ))
        payload = main.LayerDecompositionRequest(
            provider_id=provider_id, model="nano-banana-3", prompt="Extract the flower",
            image={"url": f"data:image/png;base64,{png_data()}", "kind": "image"},
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )
        with self.assertRaises(HTTPException) as error:
            await main._run_generation_inline(main._layer_decomposition_run(payload))
        self.assertIn("layer_dimensions", error.exception.detail)
        self.assertEqual(1, len(requests))
        body = json.loads(requests[0].content)
        self.assertTrue(body["layer_decomposition"])
        self.assertEqual(1, len(body["image_references"]))

    async def test_native_mask_rescales_inputs_and_never_changes_black_pixels(self):
        base = Image.new("RGB", (100, 50), (20, 30, 40))
        mask = Image.new("L", base.size)
        mask.paste(255, (30, 20, 60, 37))
        for name, image in [("mask-base.png", base), ("white-area.png", mask)]:
            image.save(main.output_path_for(name, "output"), "PNG")

        def edit(request):
            body = json.loads(request.content)
            config = body["generationConfig"]
            self.assertNotIn("imageConfig", config)
            self.assertEqual({"image": {"mimeType": "IMAGE_PNG"}}, config["responseFormat"])
            parts = [part for part in body["contents"][0]["parts"] if part.get("inlineData")]
            self.assertEqual(["BASE_IMAGE", "MASK"], [part["imageMetadata"]["referenceType"] for part in parts])
            images = [Image.open(BytesIO(base64.b64decode(part["inlineData"]["data"]))) for part in parts]
            self.assertEqual(images[0].size, images[1].size)
            self.assertGreaterEqual(images[0].width * images[0].height, 250_000)
            self.assertEqual({0, 255}, set(images[1].convert("L").tobytes()))
            return httpx.Response(200, json={"candidates": [{"content": {"parts": [
                {"inlineData": {"mimeType": "image/png", "data": png_data(size=images[0].size, color=(1, 2, 3, 255))}},
            ]}}]})

        provider_id, requests = self.connect("gemini", "https://generativelanguage.googleapis.com", edit)
        with patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}):
            result = await main.online_image(main.OnlineImageRequest(
                provider_id=provider_id, model="nano-banana-3", prompt="Add a silver spoon",
                reference_images=[{"url": main.output_url_for("mask-base.png", "output"), "kind": "image"}],
                mask_url=main.output_url_for("white-area.png", "output"),
                catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
            ))
        self.assertEqual(1, len(requests))
        with Image.open(main.output_file_from_url(result["images"][0])) as output:
            self.assertEqual(base.size, output.size)
            expected = base.convert("RGBA")
            expected.paste((1, 2, 3, 255), (30, 20, 60, 37))
            self.assertEqual(expected.tobytes(), output.convert("RGBA").tobytes())

    async def test_gemini_mask_rejection_keeps_safe_reason_without_echoing_input(self):
        base = self.image_ref("opaque.png", Image.new("RGB", (640, 512)))
        mask = self.image_ref("selection.png", Image.new("L", (640, 512), 255))
        provider_id, requests = self.connect(
            "gemini", "https://generativelanguage.googleapis.com",
            lambda request: httpx.Response(400, json={"error": {
                "status": "INVALID_ARGUMENT",
                "message": "Mask dimensions must match the base image. private prompt fixture-token https://private.invalid/image?key=secret",
                "details": [{"debugInfo": "private prompt", "api_key": "never-record-this"}],
            }}),
        )
        with patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}):
            with self.assertRaises(HTTPException) as raised:
                await main.online_image(main.OnlineImageRequest(
                    provider_id=provider_id, model="nano-banana-3", prompt="private prompt",
                    reference_images=[base], mask_url=mask["url"],
                    catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
                ))
        self.assertEqual(1, len(requests))
        self.assertEqual(400, raised.exception.status_code)
        detail = str(raised.exception.detail)
        self.assertIn("INVALID_ARGUMENT", detail)
        self.assertIn("Mask dimensions", detail)
        for token in ("private", "secret", "never-record-this", "https://", "fixture-token"):
            self.assertNotIn(token, detail)

    def test_gemini_error_keeps_dimensions_with_short_prompt_and_omits_unstructured_data(self):
        from infinite_canvas.providers.http_impl import _gemini_image_error_detail

        reason = "Mask image (1533x2735) exceeds the maximum 2K size for masked editing."
        response = httpx.Response(400, json={"error": {
            "status": "INVALID_ARGUMENT",
            "message": f"{reason} a data:image/png;base64,abcdef key-with-a",
        }})
        detail = _gemini_image_error_detail(response, "a", {"Authorization": "Bearer key-with-a"})
        self.assertIn(reason, detail)
        self.assertNotIn("abcdef", detail)
        self.assertNotIn("key-with", detail)
        html = httpx.Response(503, text="<html>private gateway error</html>")
        self.assertEqual("Gemini HTTP 503", _gemini_image_error_detail(html, "", {}))

    async def test_json_relay_mask_has_two_roles_and_no_geometry_overrides(self):
        source = self.image_ref("native-relay-source.png", Image.new("RGB", (640, 400)))
        mask = Image.new("1", (640, 400))
        mask.paste(1, (40, 60, 80, 100))
        selected = self.image_ref("native-relay-mask.png", mask)
        reference = {"url": f"data:image/png;base64,{png_data()}", "kind": "image"}
        provider_id, requests = self.connect("openai", "https://relay.example", lambda request: httpx.Response(
            200, json={"data": [{"b64_json": png_data(size=(640, 400))}]},
        ))
        with patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}):
            for changes in ({}, {"base_url": "https://task-cn.65536.space", "image_edit_endpoint": "/edit"},
                            {"base_url": "https://task-cn.65536.space", "image_generation_endpoint": "/gen"},
                            {"base_url": "https://task-cn.65536.space"}):
                with patch.dict(main.get_api_provider(provider_id), changes):
                    result = await main.online_image(main.OnlineImageRequest(
                        provider_id=provider_id, model="nano-banana-3", prompt="Draw a glass cup",
                        reference_images=[{**source, "role": "base_image"}, {**selected, "role": "mask"}, reference],
                        catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
                    ))
        self.assertEqual(4, len(requests))
        self.assertEqual(requests[0].content, requests[1].content)
        self.assertEqual(requests[0].content, requests[2].content)
        body = json.loads(requests[0].content)
        self.assertEqual(["base_image", "reference", "mask"], [ref["reference_type"] for ref in body["image_references"]])
        self.assertFalse({"size", "resolution", "background", "aspect_ratio"}.intersection(body))
        self.assertIn("contact shadows", body["prompt"])
        self.assertEqual("Draw a glass cup", result["prompt"])
        space = json.loads(requests[3].content)
        self.assertNotIn("image_references", space)
        self.assertEqual([item["url"] for item in body["image_references"]], space["image_urls"])
        self.assertIn("last image", space["prompt"].lower())
        self.assertEqual("640x400", space["size"])

    def space_repair(self, handle):
        base = self.image_ref("space-repair-base.png", Image.new("RGB", (640, 400), "navy"))
        mask = Image.new("L", (640, 400))
        mask.paste(255, (20, 40, 90, 100))
        selection = self.image_ref("space-repair-mask.png", mask)
        pid, requests = self.connect("openai", "https://task-cn.65536.space", handle)
        provider = main.get_api_provider(pid)
        provider["image_models"] = ["gemini-nano-banana-3"]
        self.enterContext(patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}))
        return main.OnlineImageRequest(
            provider_id=pid, model="gemini-nano-banana-3", prompt="Fix the wall",
            reference_images=[base], mask_url=selection["url"],
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        ), requests

    async def test_space_repair_downloads_scoped_jpeg_and_keeps_pixels_outside_mask(self):
        url = "https://result-2.65535.space/jobs/img_real/0.jpg"
        proxy = "http://127.0.0.1:7897"
        def handle(request):
            if request.method == "POST":
                return httpx.Response(200, json={"data": [{"url": url}]})
            self.assertEqual(url, str(request.url))
            self.assertNotIn("Authorization", request.headers)
            self.assertEqual(proxy, request.extensions["test_proxy"])
            buf = BytesIO()
            Image.new("RGB", (800, 500), "orange").save(buf, "JPEG")
            return httpx.Response(200, content=buf.getvalue())

        payload, requests = self.space_repair(handle)
        addresses = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.0.107", 443))]
        with patch("socket.getaddrinfo", return_value=addresses), \
                patch("urllib.request.getproxies", return_value={"https": proxy}), \
                patch("urllib.request.proxy_bypass", return_value=False):
            result = await main.online_image(payload)
        self.assertEqual(["POST", "GET"], [r.method for r in requests])
        sent = json.loads(requests[0].content)
        self.assertEqual(2, len(sent["image_urls"]))
        with Image.open(BytesIO(base64.b64decode(sent["image_urls"][-1].split(",")[1]))) as mask:
            self.assertEqual((20, 40, 90, 100), mask.getbbox())
        with Image.open(main.output_file_from_url(result["images"][0])) as output:
            self.assertEqual((640, 400), output.size)
            self.assertEqual("PNG", output.format)
            self.assertEqual((0, 0, 128), output.getpixel((19, 40))[:3])
            self.assertGreater(output.getpixel((20, 40))[0], 240)

    async def test_other_mask_endpoints_cannot_use_the_space_result_proxy(self):
        def handle(request):
            return httpx.Response(200, json={"data": [{"url": "https://result-2.65535.space/jobs/img_real/0.jpg"}]})

        payload, requests = self.space_repair(handle)
        provider = main.get_api_provider(payload.provider_id)
        addresses = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("198.18.0.107", 443))]
        with patch("socket.getaddrinfo", return_value=addresses), \
                patch("urllib.request.getproxies", return_value={"https": "http://127.0.0.1:7897"}), \
                patch("urllib.request.proxy_bypass", return_value=False):
            for change in ({"base_url": "https://relay.example"}, {"image_edit_endpoint": "/custom"},
                           {"image_generation_endpoint": "/custom"}):
                requests.clear()
                with self.subTest(change=change), patch.dict(provider, change), self.assertRaises(HTTPException):
                    await main.online_image(payload)
                self.assertEqual(["POST"], [r.method for r in requests])
                self.assertIn("image_references", json.loads(requests[0].content))

    async def test_space_repair_timeout_retries_the_download_once_only(self):
        def handle(request):
            if request.method == "POST":
                return httpx.Response(200, json={"data": [{"url": "https://93.184.215.14/patch.png"}]})
            raise httpx.ReadTimeout("private", request=request)

        payload, requests = self.space_repair(handle)
        started = await main.create_canvas_image_task(payload)
        for _ in range(80):
            task = await main.get_canvas_image_task(started["task_id"])
            if task["status"] == "failed":
                break
            await asyncio.sleep(.01)
        self.assertEqual("failed", task["status"])
        self.assertIn("repair_download_failed", task["error"])
        self.assertNotIn("private", task["error"])
        self.assertEqual(["POST", "GET", "GET"], [r.method for r in requests])

    async def test_space_repair_stops_on_forbidden_download_or_misaligned_result(self):
        def handle(request):
            if request.method == "POST":
                return httpx.Response(200, json={"data": [{"url": url}]})
            return httpx.Response(200, content=base64.b64decode(png_data(size=(512, 512))))

        payload, requests = self.space_repair(handle)
        for url, reason, methods in [
            ("https://127.0.0.1/jobs/img_real/0.jpg", "repair_download_blocked", ["POST"]),
            ("https://93.184.215.14/patch.png", "repair_result_dimensions", ["POST", "GET"]),
        ]:
            requests.clear()
            started = await main.create_canvas_image_task(payload)
            for _ in range(60):
                task = await main.get_canvas_image_task(started["task_id"])
                if task["status"] == "failed":
                    break
                await asyncio.sleep(.01)
            self.assertEqual("failed", task["status"])
            self.assertIn(reason, task["error"])
            self.assertNotIn("https://", task["error"])
            self.assertEqual(methods, [r.method for r in requests])

    async def test_apimart_mask_uses_native_fields_and_downscales_before_the_edit(self):
        size = (2200, 2000)
        base = Image.new("RGB", size, (19, 23, 42))
        source = self.image_ref("native-apimart-source.png", base)
        mask = Image.new("L", size)
        mask.putpixel((2199, 1999), 255)
        selection = self.image_ref("native-apimart-mask.png", mask)

        def edit(request):
            body = json.loads(request.content)
            self.assertEqual("gemini-nano-banana-3", body["model"])
            self.assertEqual(1, len(body["image_urls"]))
            self.assertFalse({"size", "resolution", "background", "image_references"}.intersection(body))
            with Image.open(BytesIO(base64.b64decode(body["mask_url"].split(",", 1)[1]))) as submitted:
                self.assertLessEqual(submitted.width * submitted.height, 4_194_304)
                self.assertEqual({0, 255}, set(submitted.tobytes()))
                return httpx.Response(200, json={"data": [{"b64_json": png_data(size=submitted.size, color=(220, 30, 40, 255))}]})

        provider_id, requests = self.connect("apimart", "https://api.apimart.ai", edit)
        with patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}):
            result = await main.online_image(main.OnlineImageRequest(
                provider_id=provider_id, model="nano-banana-3", prompt="Add one colored highlight",
                reference_images=[source], mask_url=selection["url"],
                catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
            ))
        self.assertEqual(1, len(requests))
        base.putpixel((2199, 1999), (220, 30, 40))
        with Image.open(main.output_file_from_url(result["images"][0])) as output:
            self.assertEqual(size, output.size)
            self.assertEqual(base.tobytes(), output.convert("RGB").tobytes())

    async def test_invalid_binary_masks_never_reach_the_provider(self):
        source = self.image_ref("strict-mask-source.png", Image.new("RGB", (500, 500)))
        cases = [
            ("gray.png", Image.new("L", (500, 500), 128), "PNG", "repair_mask_binary"),
            ("empty.png", Image.new("L", (500, 500)), "PNG", "repair_mask_empty"),
            ("mismatch.png", Image.new("L", (501, 500), 255), "PNG", "repair_mask_dimensions"),
            ("alpha.png", Image.new("RGBA", (500, 500), (255, 255, 255, 127)), "PNG", "repair_mask_binary"),
            ("binary.jpg", Image.new("L", (500, 500), 255), "JPEG", "repair_mask_binary"),
        ]
        provider_id, requests = self.connect("openai", "https://relay.example", lambda _: self.fail("Unexpected provider request"))
        for filename, image, format, code in cases:
            mask = self.image_ref(filename, image, format)
            with (self.subTest(code=code, filename=filename),
                  patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}),
                  self.assertRaises(HTTPException) as error):
                await main.online_image(main.OnlineImageRequest(
                    provider_id=provider_id, model="nano-banana-3", prompt="Fix this area",
                    reference_images=[source], mask_url=mask["url"],
                    catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
                ))
            self.assertEqual(code, error.exception.detail["code"])
        self.assertEqual([], requests)

    def test_binary_mask_inclusive_bounds_and_extreme_ratios(self):
        for size in [(500, 500), (2048, 2048), (2720, 1530), (1504, 2683), (480, 3840), (3840, 480)]:
            self.assertEqual(size, binary_mask_request_size(size))
        for size in [(1, 8), (8, 1), (2000, 16000), (16000, 2000), (4096, 4096)]:
            width, height = binary_mask_request_size(size)
            self.assertLessEqual(250_000, width * height)
            self.assertLessEqual(width * height, 4_194_304)
            self.assertLessEqual(max(width, height), 8 * min(width, height))
        with self.assertRaisesRegex(ValueError, "repair_aspect_mismatch"):
            binary_mask_request_size((501, 4009))

    def test_mask_size_respects_gemini_portrait_limit_in_both_orientations(self):
        # Google rejected 1533x2735 even though its area is below 2048 squared.
        for width, height in [(3264, 5824), (1533, 2735)]:
            with self.subTest(size=(width, height)):
                self.assertEqual((1504, 2683), binary_mask_request_size((width, height)))
                self.assertEqual((2683, 1504), binary_mask_request_size((height, width)))
        self.assertEqual((2720, 1530), binary_mask_request_size((3840, 2160)))
        self.assertEqual((2048, 2048), binary_mask_request_size((4096, 4096)))

    async def test_large_mask_edit_preserves_the_canvas_and_limits_both_inputs(self):
        size = (1533, 2735)
        source = self.image_ref("portrait.png", Image.new("RGB", size, (19, 23, 42)))
        selection = Image.new("L", size)
        selection.paste(255, (400, 800, 625, 1000))
        mask = self.image_ref("portrait-mask.png", selection)

        def edit(request):
            parts = json.loads(request.content)["contents"][0]["parts"]
            refs = [part for part in parts if "inlineData" in part]
            self.assertEqual(["BASE_IMAGE", "MASK"], [p["imageMetadata"]["referenceType"] for p in refs])
            for part in refs:
                with Image.open(BytesIO(base64.b64decode(part["inlineData"]["data"]))) as image:
                    self.assertEqual((1504, 2683), image.size)
                    if part["imageMetadata"]["referenceType"] == "MASK":
                        self.assertEqual({0, 255}, set(image.tobytes()))
            return httpx.Response(200, json={"candidates": [{"content": {"parts": [
                {"inlineData": {"mimeType": "image/png", "data": png_data(size=(1504, 2683))}},
            ]}}]})

        provider_id, requests = self.connect("gemini", "https://generativelanguage.googleapis.com", edit)
        with patch.object(main, "require_current_user", return_value={"id": "tester", "role": "designer"}):
            result = await main.online_image(main.OnlineImageRequest(
                provider_id=provider_id, model="nano-banana-3", prompt="Change the fabric",
                reference_images=[source], mask_url=mask["url"],
                catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
            ))
        self.assertEqual(1, len(requests))
        with Image.open(main.output_file_from_url(result["images"][0])) as output:
            self.assertEqual(size, output.size)
            self.assertEqual((19, 23, 42), output.getpixel((399, 800))[:3])
            self.assertEqual((20, 30, 40), output.getpixel((400, 800))[:3])

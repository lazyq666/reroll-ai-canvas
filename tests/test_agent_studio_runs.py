"""Offline acceptance across the CLI, Agent HTTP routes, and actual image encoders."""
import base64
import io
import json
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi import HTTPException
from PIL import Image

from infinite_canvas import layered_psd
from infinite_canvas.agent_generation_runtime import AgentGenerationRuntime
from infinite_canvas.generation_runs import GenerationOutputMaterializer, GenerationOutputPorts, GenerationRuns
from infinite_canvas.image_repair import prepare_binary_mask_inputs
from infinite_canvas.providers.core import Completed
from infinite_canvas.providers.runtime import ProviderOutput
from tests import test_agent_image_runs as fixtures, test_reroll_cli_end_to_end as cli
from tests.test_layered_psd import _parse_layer_records
from tests.test_model_capabilities import catalog

main = cli.main
BANANA = "gemini-nano-banana-3"
SEEDREAM = "seedream-5-0-pro"
API = "/api/agent/v1/"


def png(image):
    data = io.BytesIO()
    image.save(data, "PNG")
    return data.getvalue()


class StudioRunsTests(unittest.TestCase):
    serve_agent = cli.CliHttpAcceptanceTests.serve_agent
    serve_cli = cli.CliHttpAcceptanceTests.serve_cli

    def setUp(self):
        f = self.fixture = fixtures.AgentImageRunApiTests()
        f.setUp()
        self.addCleanup(f.doCleanups)
        self.client, self.api, self.root = f.client, f.api, f.root
        self.registry = catalog()
        self.providers = {
            "gemini": {"id": "gemini", "protocol": "gemini", "image_models": [BANANA]},
            "apimart": {"id": "apimart", "protocol": "apimart", "image_models": [BANANA, SEEDREAM, "gpt-image-2"]},
        }
        self.api.models = lambda: [{"provider_id": pid, "model": model, "kind": "image"}
                                   for pid, provider in self.providers.items() for model in provider["image_models"]]
        self.api.resolve_model = self.registry.resolve
        self.api.max_upload_bytes = 1024 * 1024
        self.api.compile_repair = main._compile_agent_repair_run
        self.api.compile_layer = main._compile_agent_layer_run
        self.api.media_path = lambda url: self.root / "media" / Path(url).name if url.startswith("/") else None
        self.enterContext(patch.object(main, "get_api_provider_exact", side_effect=self.providers.__getitem__))
        self.enterContext(patch.object(main, "MODEL_CAPABILITY_CATALOG", self.registry))
        self.enterContext(patch.object(main, "load_api_providers", side_effect=lambda: list(self.providers.values())))
        self.enterContext(patch.object(main, "output_file_from_url", self.api.media_path))
        self.enterContext(patch.object(main, "output_path_for", lambda name, _: str(self.root / "media" / name)))
        self.enterContext(patch.object(main, "output_url_for", lambda name, _: "/assets/output/" + name))
        self.source = Image.new("RGB", (80, 60), "navy")
        self.source.save(self.root / "photo.png")
        self.base = f.upload("photo.png", png(self.source))
        self.calls = []
        self.fail_on = None
        self.effects = GenerationOutputMaterializer(GenerationOutputPorts(
            save_image=self.save_image, image_meta=lambda url, _: {"url": url}, extract_images=lambda _: [],
            output_file_from_url=self.api.media_path, compose_image_repair=main.materialize_image_repair,
        ))
        self.api.generation_runs = lambda: self.runs
        self.runs = GenerationRuns(executor=self, effects=self.effects)

    async def save_image(self, value, *, stable_id, **kwargs):
        data = value["value"]
        if isinstance(data, str):
            data = base64.b64decode(data)
        return self.fixture.fixture.media.import_bytes(data, name=stable_id + ".png").url

    def requires_child_attempts(self, request):
        return request.count > 1

    async def execute(self, request):
        self.calls.append(request)
        if len(self.calls) == self.fail_on:
            raise HTTPException(429, "rate limited")
        if request.settings["operation"] == "image.edit":
            source, mask = prepare_binary_mask_inputs(*request.references[:2], self.api.media_path)
            self.assertEqual({0, 255}, {v for _, v in mask.getcolors()})
            patch_image = png(Image.new("RGB", source.size, "lime"))
            encoded = base64.b64encode(patch_image).decode("ascii")
            return Completed(ProviderOutput(media=({"value": encoded},) * request.count, raw={}))
        aligned = request.settings["layer_decomposition_mode"] == "prompt"
        fg = Image.new("RGBA", self.source.size if aligned else (8, 6), (200, 0, 0, 190))
        fg.putpixel((0, 0), (0, 0, 0, 0))
        return Completed(ProviderOutput(legacy={
            "kind": "image_layer_decomposition", "layout": "full_canvas" if aligned else "regions",
            "canvas_width": 80, "canvas_height": 60,
            "base": {"image": {"value": png(self.source)}, "width": 80, "height": 60},
            "layers": [{"image": {"value": png(fg)}, "name": "Hand", "width": fg.width, "height": fg.height,
                        "z_index": 1, "absolute_bbox": [12, 23, 20, 29], "normalized_bbox": [150, 383, 250, 483]}],
        }))

    def wait(self, kind, run_id, expected="succeeded"):
        for _ in range(200):
            response = self.client.get(API + f"{kind}-runs/{run_id}")
            self.assertEqual(200, response.status_code, response.text)
            result = response.json()
            if result["status"] != "pending":
                self.assertEqual(expected, result["status"], result)
                return result
            time.sleep(.01)
        self.fail("Run did not complete")

    def test_sqlite_restart_replays_repair_and_downloads_without_resubmitting(self):
        async def start():
            runtime = await AgentGenerationRuntime.open(self.root / "agent-runs.sqlite3", workspace_id="test",
                                                        executor=self, effects=self.effects)
            self.runs = runtime.runs
            return runtime

        body = {"model": BANANA, "prompt": "A relaxed hand", "images": [self.base, self.base], "n": 2,
                "request_id": "one", "shapes": [{"type": "rect", "coords": [5, 10, 15, 12]}]}
        self.fail_on = 1
        runtime = self.client.portal.call(start)
        try:
            created = self.client.post(API + "repair-runs", json=body)
            self.assertEqual(200, created.status_code, created.text)
            result = self.wait("repair", created.json()["run_id"])
            self.assertEqual(["gemini", "apimart"], result["routing"]["attempted_providers"])
            self.assertEqual(["base_image", "mask", "reference"], [r["role"] for r in self.calls[-1].references])
        finally:
            self.client.portal.call(runtime.close)
        runtime = self.client.portal.call(start)
        self.addCleanup(self.client.portal.call, runtime.close)
        self.api.models = lambda: []
        replay = self.client.post(API + "repair-runs", json=body).json()
        self.assertEqual(result, replay)
        self.assertEqual(409, self.client.post(API + "repair-runs", json={**body, "n": 1}).status_code)
        self.assertEqual(result, self.client.get(API + "repair-runs/by-request?request_id=one").json())
        self.assertEqual([("gemini", 1), ("apimart", 1), ("apimart", 1)],
                         [(call.settings["provider_id"], call.count) for call in self.calls])
        self.assertEqual(["composite", "composite", "psd", "psd"], [o["role"] for o in result["outputs"]])
        urls = [o["download_url"] for o in result["outputs"]]
        with Image.open(io.BytesIO(self.client.get(urls[0]).content)) as image:
            expected = self.source.copy()
            expected.paste("lime", (5, 10, 20, 22))
            self.assertEqual(expected.tobytes(), image.convert("RGB").tobytes())
        _, layers = _parse_layer_records(self.client.get(urls[2]).content)
        self.assertEqual(["Original", "Repair"], [row["name"] for row in layers])
        other = self.fixture.auth.create_agent_token(self.fixture.fixture.other, "other", ["run", "authoring"])
        self.client.headers["Authorization"] = "Bearer " + other["token"]
        self.assertEqual(404, self.client.get(urls[2]).status_code)
        self.assertEqual(404, self.client.get(API + "repair-runs/by-request?request_id=one").status_code)

    def test_repair_native_gemini_request_and_layer_response_through_mock_transport(self):
        provider = self.providers["gemini"]
        provider.update(base_url="https://gemini.example", enabled=True, name="Offline Gemini")
        self.enterContext(patch.object(main, "get_api_provider", return_value=provider))
        self.enterContext(patch.object(main, "load_api_providers", return_value=[provider]))
        self.enterContext(patch.object(main, "provider_env_key_value", return_value="fixture-key"))
        self.runs = GenerationRuns(executor=main.ProviderGenerationExecutor(main._PROVIDER_RUNTIME),
                                   effects=self.effects)
        bodies = []

        def respond(request):
            body = json.loads(request.content)
            bodies.append(body)
            parts = body["contents"][0]["parts"]
            if len(parts) == 3:
                mask = Image.open(io.BytesIO(base64.b64decode(parts[2]["inlineData"]["data"])))
                self.assertEqual({0, 255}, set(mask.convert("L").tobytes()))
                images = [Image.new("RGB", mask.size, "lime")]
            else:
                fg = Image.new("RGBA", self.source.size)
                fg.paste("orange", (1, 1, 20, 20))
                images = [self.source, fg]
            result = [{"inlineData": {"mimeType": "image/png", "data": base64.b64encode(png(i)).decode("ascii")}}
                      for i in images]
            return httpx.Response(200, json={"candidates": [{"finishReason": "STOP", "content": {"parts": result}}]})

        client = httpx.AsyncClient

        def mock_client(*args, **kwargs):
            return client(*args, **kwargs, transport=httpx.MockTransport(respond))

        self.enterContext(patch.object(httpx, "AsyncClient", new=mock_client))
        with self.serve_cli(self.fixture) as run:
            repair = run("repair", "A relaxed hand", "--image", "photo.png", "--provider", "gemini",
                         "--rect", "10,10,5,6", "--psd")
            with Image.open(repair["outputs"][0]["path"]) as finished:
                expected = self.source.copy()
                expected.paste("lime", (10, 10, 15, 16))
                self.assertEqual(expected.tobytes(), finished.convert("RGB").tobytes())
            layers = run("layers", "Separate the hand", "--image", "photo.png", "--provider", "gemini")
            self.assertEqual(["psd"], [item["role"] for item in layers["outputs"]])
        self.assertEqual(2, len(bodies))
        parts = bodies[0]["contents"][0]["parts"]
        self.assertIn("white mask", parts[0]["text"])
        self.assertEqual(["BASE_IMAGE", "MASK"], [part["imageMetadata"]["referenceType"] for part in parts[1:]])
        self.assertEqual({"imageOutputOptions": {"mimeType": "image/png"}},
                         bodies[0]["generationConfig"]["imageConfig"])
        self.assertEqual("2K", bodies[1]["generationConfig"]["imageConfig"]["imageSize"])

    def test_layer_download_failure_is_actionable_in_cli_without_private_details(self):
        async def fail(request):
            self.calls.append(request)
            raise HTTPException(409, "图层拆分底图校验失败（download_failed）：image_download_failed https://private.invalid/secret")

        self.execute = fail
        with self.serve_cli(self.fixture) as run:
            result = run("layers", "Separate the hand", "--image", "photo.png",
                         "--provider", "gemini", expected_exit=1)
            self.assertEqual({"http_status": 409, "reason": "layer_download_failed"}, result["error"]["details"])
            self.assertIn("download", result["error"]["message"].lower())
            self.assertNotIn("private.invalid", json.dumps(result))
            text = run("result", result["run_id"], expected_exit=1, json_output=False)
            self.assertIn("download", text.lower())
            self.assertEqual(1, len(self.calls))

    def test_repair_does_not_retry_after_a_completed_child(self):
        self.fail_on = 2
        created = self.client.post(API + "repair-runs", json={
            "model": BANANA, "prompt": "Hand", "images": [self.base], "request_id": "partial", "n": 2,
            "shapes": [{"type": "rect", "coords": [5, 10, 15, 12]}],
        })
        self.wait("repair", created.json()["run_id"], expected="failed")
        self.assertEqual(["gemini", "gemini"], [call.settings["provider_id"] for call in self.calls])

    def test_cli_layers_rejects_unlisted_model_before_upload_even_if_capabilities_exist(self):
        self.api.models = lambda: []
        with self.serve_cli(self.fixture) as run:
            for flags in (("--dry-run",), ()):
                result = run("layers", "--provider", "apimart", "--model", SEEDREAM, "--image", "photo.png",
                             *flags, expected_exit=1)
                self.assertEqual("model_unavailable", result["error"]["code"])
        self.assertFalse(self.calls)

    def test_cli_repair_grid_preview_async_result_and_mask_in_stdlib_only_process(self):
        with self.serve_cli(self.fixture) as run:
            grid = run("repair", "--image", "photo.png", "--grid-only", "--crop", "0,0,500,500")
            self.assertIsNone(grid["run_id"])
            self.assertTrue(Path(grid["outputs"][0]["path"]).is_file())
            args = ("repair", "A hand with five fingers", "--image", "photo.png", "--box", "100,200,500,500",
                    "--polygon", "px:32,12;49,15;49,32", "--expand", "2")
            self.assertIn("Images uploaded", run(*args, "--dry-run", json_output=False))
            preview = run(*args, "--dry-run", "--preview-mask", "preview.png")
            self.assertEqual("validated", preview["status"])
            self.assertEqual(self.root.resolve() / "preview.png", Path(preview["outputs"][0]["path"]))
            self.assertFalse(self.calls)
            submitted = run(*args, "--async", "--request-id", "same")
            self.assertFalse(submitted["outputs"])
            finished = run("result", submitted["run_id"])
            self.assertEqual(["composite"], [row["role"] for row in finished["outputs"]])
            self.assertEqual(submitted["run_id"], run(*args, "--request-id", "same")["run_id"])
            self.assertEqual(1, len(self.calls))
            with Image.open(self.root / "preview.png") as overlay, Image.open(finished["outputs"][0]["path"]) as result:
                self.assertEqual(list(overlay.getchannel("R").point([0] + [1] * 255).tobytes()),
                                 list(result.getchannel("G").point([0] + [1] * 255).tobytes()))
            mask = Image.new("L", self.source.size)
            mask.paste(255, (10, 15, 35, 40))
            mask.save(self.root / "mask.png")
            repaired = run("repair", "A hand", "--image", "photo.png", "--mask", "mask.png", "--psd")
            self.assertEqual([".png", ".psd"], [Path(o["path"]).suffix for o in repaired["outputs"]])
            self.assertEqual(2, len(self.calls))

    def test_psd_limits_checked_before_repair_submission_and_preview(self):
        body = {"model": BANANA, "prompt": "Hand", "images": [self.base], "request_id": "large",
                "shapes": [{"type": "rect", "coords": [0, 0, 2, 2]}], "psd": True}
        with patch.object(layered_psd, "PSD_MAX_CANVAS_PIXELS", 4799):
            for route in ("repair-runs/preview", "repair-runs"):
                response = self.client.post(API + route, json=body)
                self.assertEqual(422, response.status_code)
                self.assertEqual("repair_psd_size", response.json()["code"])
            self.assertFalse(self.calls)
            self.assertEqual(200, self.client.post(API + "repair-runs/preview", json={**body, "psd": False}).status_code)

    def test_cli_layers_defaults_to_the_antigravity_request_name(self):
        self.providers.clear()
        self.providers["gemini-cli"] = {"id": "gemini-cli", "protocol": "gemini-cli", "image_models": ["auto"]}
        with self.serve_cli(self.fixture) as run:
            for options in [(), ("--provider", "gemini-cli")]:
                preview = run("layers", "Separate the hand", "--image", "photo.png", "--dry-run", *options)
                self.assertEqual(("gemini-cli", "auto"), (preview["provider_id"], preview["model"]))
                self.assertEqual("prompt", preview["settings"]["layer_decomposition_mode"])
                self.assertEqual("2K", preview["settings"]["resolution"])
            self.assertFalse(self.calls)
            result = run("layers", "Separate the hand", "--image", "photo.png")
            self.assertEqual(["psd"], [artifact["role"] for artifact in result["outputs"]])
            self.assertEqual("auto", self.calls[0].settings["model"])

    def test_cli_layers_default_psd_optional_files_and_repeated_download(self):
        with self.serve_cli(self.fixture) as run:
            models = run("models", "--kind", "image")["models"]
            self.assertTrue(any(m["model"] == BANANA and m["supports_binary_mask"] for m in models))
            args = ("layers", "Separate the hand", "--image", "photo.png")
            preview = run(*args, "--dry-run")
            self.assertEqual("high", preview["settings"]["thinking_level"])
            self.assertFalse(self.calls)
            self.assertFalse((self.root / "reroll-output").exists())
            self.assertEqual("prompt_required", run("layers", "--image", "photo.png", "--dry-run",
                                                    expected_exit=1)["error"]["code"])
            result = run(*args, "--resolution", "1k", "--thinking-level", "minimal")
            self.assertEqual(["psd"], [item["role"] for item in result["outputs"]])
            self.assertEqual("minimal", self.calls[-1].settings["thinking_level"])
            self.assertEqual("1K", self.calls[-1].settings["resolution_tier"])
            args = ("layers", "--model", SEEDREAM, "--provider", "apimart", "--image", "photo.png",
                    "--resolution", "auto", "--save-layers", "--request-id", "split", "--async")
            async_run = run(*args)
            self.assertEqual(async_run["run_id"], run(*args)["run_id"])
            for _ in range(2):
                files = run("result", async_run["run_id"])["outputs"]
                self.assertEqual(["psd", "base", "layer", "manifest"], [o["role"] for o in files])
                info = json.loads(Path(files[-1]["path"]).read_text())
                self.assertEqual([12, 23, 20, 29], info["layers"][0]["bbox"])
                self.assertEqual(Path(files[2]["path"]).name, info["layers"][0]["file"])
            self.assertEqual(2, len(self.calls))

    def test_grid_and_preview_are_unpaid_and_validate_the_same_mask_as_submission(self):
        grid = self.client.post(API + "repair-runs/grid", json={"image": self.base, "crop": [0, 0, 500, 500]})
        self.assertEqual(200, grid.status_code, grid.text[:300])
        self.assertEqual([1712, 1254], grid.json()["preview_size"])
        request = {"model": BANANA, "prompt": "A relaxed hand", "images": [self.base],
                   "shapes": [{"type": "box", "coords": [250, 250, 750, 750]}]}
        preview = self.client.post(API + "repair-runs/preview", json={**request, "preview_mask": True})
        self.assertEqual(200, preview.status_code, preview.text[:300])
        data = preview.json()
        self.assertEqual("validated", data["status"])
        self.assertEqual(["gemini", "apimart"], data["routing"]["candidate_providers"])
        with Image.open(io.BytesIO(base64.b64decode(data["image"]["data"]))) as overlay:
            self.assertEqual((0, 0, 128), overlay.getpixel((19, 15)))
            self.assertGreater(overlay.getpixel((20, 15))[0], 0)
        bad_mask = self.fixture.upload("gray.png", png(Image.new("L", self.source.size, 128)))
        for path in ("repair-runs/preview", "repair-runs"):
            for extra, code in [({"mask": bad_mask, "shapes": []}, "repair_mask_binary"),
                                ({"resolution": "2K"}, "invalid_request"),
                                ({"mask": bad_mask}, "invalid_repair_selection"),
                                ({"n": True}, "invalid_repair_count")]:
                response = self.client.post(API + path, json={**request, "request_id": "bad", **extra})
                self.assertEqual(code, response.json()["code"], response.text)
        self.assertFalse(self.fixture.adapter.calls)

    def test_model_list_drops_layers_when_the_same_relay_changes_protocol_or_mode(self):
        relay = {"id": "relay", "protocol": "gemini", "image_models": [BANANA]}
        self.providers = {"relay": relay}
        self.api.models = main.agent_available_models
        self.api.resolve_model = main.resolved_model_capability
        for protocol, mode, expected in (("gemini", "openai-responses", True),
                                         ("openai", "openai-responses", False),
                                         ("openai", "openai", True)):
            relay.update(protocol=protocol, image_request_mode=mode)
            row = self.client.get(API + "models?include_capabilities=true").json()["models"][0]
            self.assertEqual(expected, "image.layer_decomposition" in row["operations"])

    def test_models_expose_only_supported_operations_and_mask_capability(self):
        payload = self.client.get(API + "models?include_capabilities=true").json()
        models = {row["model"]: row for row in payload["models"]}
        self.assertTrue(models[BANANA]["supports_binary_mask"])
        self.assertEqual({"image.layer_decomposition"}, set(models[SEEDREAM]["operations"]))
        self.assertNotIn("image.layer_decomposition", models["gpt-image-2"]["operations"])
        for model, mode in [(BANANA, "prompt"), (SEEDREAM, "regions")]:
            cap = self.client.get(API + "models/auto/" + model, params={"operation": "image.layer_decomposition"})
            self.assertEqual(mode, cap.json()["media_contract"]["layer_decomposition_mode"])
        edit = self.client.get(API + "models/apimart/" + BANANA, params={"operation": "image.edit"})
        self.assertTrue(edit.json()["supports_binary_mask"])

    def test_layer_modes_return_scoped_artifacts_and_match_the_psd_stack(self):
        for model, bbox, prompt, resolution in [
            (BANANA, [0, 0, 80, 60], "Separate the hand", "2K"),
            (SEEDREAM, [12, 23, 20, 29], "", "1.5K"),
        ]:
            with self.subTest(model=model):
                body = {"request_id": model, "model": model, "images": [self.base], "prompt": prompt}
                if model == SEEDREAM:
                    body["resolution"] = resolution
                created = self.client.post(API + "layer-runs", json=body)
                self.assertEqual(200, created.status_code, created.text)
                result = self.wait("layer", created.json()["run_id"])
                self.assertEqual("image.layer_decomposition", result["operation"])
                self.assertEqual(resolution, self.calls[-1].settings["resolution_tier"])
                self.assertEqual("high" if prompt else None, self.calls[-1].settings.get("thinking_level"))
                psd, base, layer, manifest = result["outputs"]
                self.assertEqual(["psd", "base", "layer", "manifest"], [o["role"] for o in result["outputs"]])
                _, records = _parse_layer_records(self.client.get(psd["download_url"]).content)
                self.assertEqual(tuple(bbox), records[1]["bounds"])
                info = self.client.get(manifest["download_url"]).json()
                self.assertEqual(bbox, info["layers"][0]["bbox"])
                self.assertEqual(layer["name"], info["layers"][0]["file"])
                self.assertNotIn("/assets/", json.dumps(info))
                with Image.open(io.BytesIO(self.client.get(layer["download_url"]).content)) as image:
                    self.assertEqual("RGBA", image.mode)
                    self.assertEqual(0, image.getpixel((0, 0))[3])
                self.assertEqual(404, self.client.get(API + "repair-runs/" + result["run_id"]).status_code)
        for model, settings in [(BANANA, {}), (BANANA, {"prompt": "x", "resolution": "auto"}),
                                (SEEDREAM, {"thinking_level": "high"}), (SEEDREAM, {"resolution": "8K"})]:
            response = self.client.post(API + "layer-runs", json={
                "request_id": "bad", "model": model, "images": [self.base], **settings})
            self.assertEqual(422, response.status_code, response.text)
        self.assertEqual(2, len(self.calls))

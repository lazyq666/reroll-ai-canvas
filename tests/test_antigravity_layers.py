"""Canvas choices and layer exports across the real provider boundary."""
import json
import os
import re
import subprocess
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from PIL import Image

from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()

import main
from infinite_canvas.agent_model_routing import DEFAULT_LOGICAL_MODEL_ROUTER
from infinite_canvas.layered_psd import build_layer_run_psd
from infinite_canvas.providers import cli_impl
from tests.test_layered_psd import _parse_layer_records
from tests.test_model_capabilities import catalog


OPERATION = "image.layer_decomposition"
BANANA = "gemini-nano-banana-3"
RELAY = "vendor/NanoBanana_3"
CLI = {"id": "gemini-cli", "protocol": "gemini-cli", "image_models": ["auto"]}


class AntigravityLayerTests(unittest.IsolatedAsyncioTestCase):
    def test_workbench_cannot_publish_a_layer_toggle_outside_the_runtime_protocol(self):
        provider = {"id": "relay", "protocol": "openai", "image_models": [RELAY, "auto", "gpt-image-2"]}
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "workbench.json"
        registry = catalog(published_path=path)
        matrix = main.ModelCapabilityMatrix(inventory=main.available_models, catalog=registry,
                                            workbench=main.ModelCapabilityWorkbench(path))
        self.enterContext(patch.object(main, "load_api_providers", return_value=[provider]))
        self.enterContext(patch.object(main, "MODEL_CAPABILITY_CATALOG", registry))

        def switches():
            return {row["model_id"]: op for row in matrix.snapshot("relay")["models"]
                    for op in row["operations"] if op["operation"] == OPERATION}

        self.assertEqual({RELAY}, set(switches()))
        choice = switches()[RELAY]
        self.assertTrue(choice["confirmed"])
        self.assertEqual(["1K", "2K"], choice["resolutions"])
        for confirmed in (False, True):
            matrix.apply(provider_id="relay", model_id=RELAY, actor_id="admin",
                         operations=[{**choice, "confirmed": confirmed}])
            self.assertEqual(confirmed, switches()[RELAY]["confirmed"])
        provider["image_request_mode"] = "openai-video-proxy"
        self.assertEqual({}, switches())
        self.assertEqual("unknown", main.resolved_model_capability("relay", RELAY, OPERATION)["support_state"])
        with self.assertRaises(ValueError):
            matrix.apply(provider_id="relay", model_id=RELAY, actor_id="admin", operations=[choice])

    async def run_layers(self, generate, reference=None):
        source = "cli-shapes.png"
        (reference or Image.new("RGB", (29, 17), "white")).save(main.output_path_for(source, "output"))
        payload = main.LayerDecompositionRequest(
            provider_id="gemini-cli", model="auto", prompt="Separate the shapes", resolution_tier="1K",
            image={"url": main.output_url_for(source, "output"), "kind": "image"},
            catalog_revision=main.MODEL_CAPABILITY_CATALOG.revision,
        )
        with (patch.object(main, "get_api_provider", return_value=CLI),
              patch.object(main, "load_api_providers", return_value=[CLI]),
              patch.object(cli_impl, "gemini_cli_executable", return_value="agy"),
              patch.object(cli_impl, "run_gemini_cli", generate)):
            return await main._run_generation_inline(main._layer_decomposition_run(payload))

    async def test_ordered_alpha_layers_and_composite_survive_psd_export(self):
        async def generate(prompt, **kwargs):
            self.assertIn("Separate the shapes", prompt)
            self.assertIn("back-to-front", prompt)
            self.assertIn("1K", prompt)
            self.assertEqual("auto", kwargs["model"])
            root = Path(kwargs["workspace_paths"][-1])
            name = re.search(r"ImageName: (\w+)", prompt)[1]
            for index, color in [(1, "red"), (0, "navy"), (2, "lime")]:
                layer = Image.new("RGBA", (29, 17), color if index == 0 else None)
                if index:
                    layer.paste(color, (index, index, 10, 10))
                layer.save(root / f"{name}_{index:02d}.png")
            layer.save(root / "another-job.png")
            return {"raw": {"status": "SUCCESS"}}

        result = await self.run_layers(generate)
        self.assertEqual([1, 2], [layer["z_index"] for layer in result["layers"]])
        for url, color in zip(result["images"], ["navy", "red", "lime"], strict=True):
            with Image.open(main.output_file_from_url(url)) as layer:
                self.assertEqual(("RGBA", (29, 17)), (layer.mode, layer.size))
                self.assertEqual(Image.new("RGBA", (1, 1), color).getpixel((0, 0)), layer.getpixel((3, 3)))
                self.assertEqual(255 if color == "navy" else 0, layer.getpixel((0, 0))[3])
        psd = build_layer_run_psd(result, resolve_media=main.output_file_from_url)
        header, layers = _parse_layer_records(psd.content)
        self.assertEqual((29, 17, 3), (header["width"], header["height"], len(layers)))
        with Image.open(BytesIO(psd.content)) as preview:
            self.assertEqual([(0, 0, 128), (255, 0, 0), (0, 255, 0)],
                             [preview.convert("RGB").getpixel((i, i)) for i in range(3)])

    async def test_transparent_source_keeps_its_exact_mask_and_layer_order_in_psd(self):
        base = Image.new("RGBA", (29, 17))
        base.paste("navy", (1, 1, 24, 15))
        base.putpixel((0, 2), (0, 0, 128, 127))
        text = Image.new("RGBA", base.size)
        text.paste("red", (2, 3, 8, 7))
        source = Image.alpha_composite(base, text).convert("P", palette=Image.Palette.ADAPTIVE)

        async def generate(prompt, **kwargs):
            self.assertNotIn("opaque background", prompt)
            self.assertIn("透明", prompt)
            folder = Path(kwargs["workspace_paths"][-1])
            name = re.search(r"ImageName: (\w+)", prompt)[1]
            for index, image in enumerate(order):
                image.save(folder / f"{name}_{index:02d}.png")
            return {"raw": {"status": "SUCCESS"}}

        for order in ((base, text), (text, base)):
            result = await self.run_layers(generate, source)
            psd = build_layer_run_psd(result, resolve_media=main.output_file_from_url)
            with Image.open(BytesIO(psd.content)) as preview:
                self.assertEqual(source.convert("RGBA").tobytes(), preview.convert("RGBA").tobytes())
            self.assertEqual(2, len(_parse_layer_records(psd.content)[1]))
        text.putpixel((0, 0), (255, 0, 0, 1))
        with self.assertRaisesRegex(HTTPException, "合成图透明范围与原图不符"):
            await self.run_layers(generate, source)

    async def test_only_fully_covered_rounding_is_safe_and_unusable_layers_are_kept(self):
        async def generate(prompt, **kwargs):
            folder = Path(kwargs["workspace_paths"][-1])
            name = re.search(r"ImageName: (\w+)", prompt)[1]
            base = Image.new("RGBA", (29, 17), "navy")
            base.putpixel((3, 3), (0, 0, 128, alpha))
            layer = Image.new("RGBA", base.size)
            layer.putpixel(position, (255, 0, 0, 255))
            base.save(folder / f"{name}_01.png")
            layer.save(folder / f"{name}_00.png")
            layer.save(folder / "unrelated.png")
            return {"raw": {"status": "SUCCESS"}}

        for alpha, position in [(255, (1, 1)), (254, (3, 3))]:
            result = await self.run_layers(generate)
            with Image.open(main.output_file_from_url(result["images"][0])) as material:
                self.assertEqual(alpha, material.getpixel((3, 3))[3])
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        with patch.object(tempfile, "tempdir", str(root)):
            for alpha, position, reason in [(254, (1, 1), "base_transparency_minor"), (0, (3, 3), "base_transparency")]:
                with self.assertRaises(HTTPException) as error:
                    await self.run_layers(generate)
                self.assertEqual(502, error.exception.status_code)
                self.assertIn(reason, error.exception.detail)
                folder = root / re.search(r"reroll-layers-[\w-]+", error.exception.detail)[0]
                self.assertEqual(2, len(list(folder.glob("*.png"))))
                self.assertFalse((folder / "unrelated.png").exists())
                if os.name == "posix":
                    self.assertEqual(0o700, folder.stat().st_mode & 0o777)
                    self.assertTrue(all(f.stat().st_mode & 0o777 == 0o600 for f in folder.iterdir()))

    async def test_partial_or_invalid_outputs_fail_instead_of_publishing_an_ordinary_image(self):
        async def generate(prompt, **kwargs):
            root = Path(kwargs["workspace_paths"][-1])
            key = re.search(r"ImageName: (\w+)", prompt)[1]
            size = (30, 17) if issue == "size" else (29, 17)
            Image.new("RGB", size, "blue").save(root / f"{key}_00.png")
            foreground = Image.new("RGBA", size, "red" if issue == "opaque" else None)
            foreground.putpixel((0, 0), (255, 0, 0, 255))
            foreground.save(root / "unrelated.png")
            if issue != "missing":
                foreground.save(root / (key + ("_02.png" if issue == "gap" else "_01.png")))
            return {"raw": {"status": "SUCCESS"}}

        for issue, reason in (("missing", "连续编号"), ("gap", "连续编号"),
                              ("opaque", "alpha_transparency_required"), ("size", "layer_dimensions")):
            with self.subTest(issue=issue), self.assertRaisesRegex(HTTPException, reason):
                await self.run_layers(generate)

    def test_logical_route_keeps_auto_local_to_antigravity_and_preserves_the_relay_name(self):
        providers = [CLI, {"id": "relay", "protocol": "openai", "image_models": ["auto", RELAY]},
                     {"id": "second-cli", "protocol": "gemini-cli", "image_models": ["auto"]}]
        with patch.object(main, "load_api_providers", return_value=providers):
            candidates, _ = DEFAULT_LOGICAL_MODEL_ROUTER.resolve_candidates(
                BANANA, "image", main.agent_available_models())
        self.assertEqual([("gemini-cli", "auto"), ("relay", RELAY), ("second-cli", "auto")],
                         [(row["provider_id"], row["model"]) for row in candidates])
        self.assertIsNone(DEFAULT_LOGICAL_MODEL_ROUTER.match_group("auto", "image"))

    async def test_every_canvas_layer_choice_passes_submission_with_its_request_name(self):
        providers = [
            {**CLI, "model_protocols": {"auto": "openai"}},
            {"id": "relay", "protocol": "openai", "image_models": [RELAY, "auto"]},
            {"id": "gemini", "protocol": "gemini", "image_models": [BANANA]},
            {"id": "apimart", "protocol": "apimart", "image_models": ["seedream-5-0-pro"]},
            {"id": "other", "protocol": "codex", "image_models": [BANANA, "auto"],
             "model_protocols": {BANANA: "gemini"}},
            {"id": "responses", "protocol": "openai", "image_request_mode": "openai-responses",
             "image_models": [BANANA, RELAY], "model_protocols": {RELAY: "gemini"}},
        ]
        by_id = {p["id"]: p for p in providers}
        self.enterContext(patch.object(main, "load_api_providers", return_value=providers))
        entries = main.available_models()["image"]
        for item in entries:
            pid, model = item["provider_id"], item["model"]
            item["cap"] = await main.model_capability(pid, model, OPERATION, protocol=by_id[pid]["protocol"])
        # Exercise the actual Smart Canvas picker with the API responses.
        choices = json.loads(subprocess.check_output(["node", "-e", """
            global.window = {};
            require('./static/js/smart-canvas/layer-decomposition.js');
            const entries = JSON.parse(require('fs').readFileSync(0, 'utf8'));
            const load = (pid, model) => entries.find(e => e.provider_id === pid && e.model === model).cap;
            const picker = window.SmartCanvasModules.layerDecomposition.create({capability:{load}});
            picker.supportedModels(entries).then(rows => console.log(JSON.stringify(rows)));
        """], input=json.dumps(entries), text=True, cwd=main.BASE_DIR))
        self.assertEqual({("gemini-cli", "auto"), ("relay", RELAY), ("gemini", BANANA),
                          ("apimart", "seedream-5-0-pro"), ("responses", RELAY)},
                         {(row["provider_id"], row["model"]) for row in choices})
        for row in choices:
            pid, model = row["provider_id"], row["model"]
            if pid != "apimart":
                self.assertTrue(row["requiresLayerPrompt"])
                self.assertEqual(["1K", "2K"], row["resolutionTiers"])
                self.assertEqual("2K", row["defaultResolution"])
            for tier in row["resolutionTiers"]:
                payload = main.LayerDecompositionRequest(
                    provider_id=pid, model=model, prompt="Split the shapes" if row["requiresLayerPrompt"] else "",
                    image={"url": "/assets/input/shapes.png", "kind": "image"},
                    resolution_tier=tier, catalog_revision=row["cap"]["catalog_revision"],
                )
                run = main._layer_decomposition_run(payload, provider=by_id[pid])
                self.assertEqual(model, run.settings["model"])
                self.assertEqual("regions" if pid == "apimart" else "prompt", run.settings["layer_decomposition_mode"])
        self.assertFalse(main.resolved_image_capability(CLI, "auto").supports_binary_mask)
        # A stale browser hint cannot revive a switch after a channel change.
        by_id["apimart"]["protocol"] = "codex"
        stale = await main.model_capability("apimart", "seedream-5-0-pro", OPERATION,
                                            protocol="apimart", base_url="https://api.apimart.ai")
        self.assertEqual("unknown", stale["support_state"])

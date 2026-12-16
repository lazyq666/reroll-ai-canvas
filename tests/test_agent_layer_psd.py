import tempfile
import unittest
from pathlib import Path

from PIL import Image

from infinite_canvas.layered_psd import LayeredPsdError, build_layer_run_psd
from tests.test_layered_psd import _parse_layer_records


class RunPsdTests(unittest.TestCase):
    def test_build_from_persisted_result_without_canvas_preserves_layer_bounds(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            Image.new("RGB", (20, 30), "white").save(root / "base.png")
            Image.new("RGBA", (5, 4), (255, 0, 0, 90)).save(root / "ink.png")
            result = {
                "manifest": {"manifest_version": 1, "canvas_width": 20, "canvas_height": 30},
                "base": {"url": "base.png"},
                "layers": [{"url": "ink.png", "name": "墨迹", "z_index": 4,
                            "absolute_bbox": [2, 3, 12, 11]}],
            }
            exported = build_layer_run_psd(result, resolve_media=root.joinpath)
            meta, layers = _parse_layer_records(exported.content)
            self.assertEqual((20, 30), (meta["width"], meta["height"]))
            self.assertEqual([(0, 0, 20, 30), (2, 3, 12, 11)], [row["bounds"] for row in layers])
            self.assertEqual("墨迹", layers[1]["name"])
            self.assertIn(-1, dict(layers[1]["channels"]))
            result["layers"][0]["absolute_bbox"][2] = 21
            with self.assertRaises(LayeredPsdError):
                build_layer_run_psd(result, resolve_media=root.joinpath)

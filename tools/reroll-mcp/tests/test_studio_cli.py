"""The distributed CLI must work with the Python standard library alone."""
import io
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest


ENTRY = Path(__file__).resolve().parents[1] / "reroll_cli.py"
sys.path.insert(0, str(ENTRY.parent))


class StudioCliTests(unittest.TestCase):
    def invoke(self, *args, language="en"):
        return subprocess.run([sys.executable, "-S", str(ENTRY), *args],
                              env={**os.environ, "REROLL_LANGUAGE": language}, capture_output=True, text=True)

    def test_bilingual_help_lists_the_coordinate_system_and_exports(self):
        for lang, label in [("en", "Repair"), ("zh", "修复")]:
            help_text = self.invoke("repair", "--help", language=lang).stdout
            self.assertIn(label, help_text)
            self.assertIn("0..1000", help_text)
            self.assertIn("--preview-mask", help_text)
            self.assertIn("--psd", help_text)
            self.assertIn("PSD", self.invoke("layers", "--help", language=lang).stdout)
            self.assertIn("--save-layers", self.invoke("result", "--help", language=lang).stdout)

    def test_conflicting_generation_overrides_rejected_before_connecting(self):
        for option in ("--ratio", "--background", "--resolution", "--size"):
            result = self.invoke("repair", "hand", "--image", "x.png", "--box", "0,0,50,50", option, "auto", "--json")
            self.assertEqual(2, result.returncode)
            self.assertEqual("usage_error", json.loads(result.stdout)["error"]["code"])

    def test_download_routes_are_bounded_to_the_authorized_service(self):
        from bridge import Bridge

        for kind in ("repair", "layer"):
            url = f"/api/agent/v1/{kind}-runs/abc-123/outputs/0"
            self.assertTrue(Bridge.valid_download_url(url))
            for forbidden in ("https://example.org" + url, url + "?token=x", url + "/../1", url + "#id"):
                self.assertFalse(Bridge.valid_download_url(forbidden))

    def test_rejects_truncated_psd_even_when_the_header_is_intact(self):
        from bridge import BridgeError
        from cli_studio import check_artifact

        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "incomplete.psd"
            header = struct.pack(">4sH6xHIIHH", b"8BPS", 1, 4, 60, 80, 8, 3)
            file.write_bytes(header + struct.pack(">III", 0, 0, 200) + bytes(100))
            with self.assertRaises(BridgeError):
                check_artifact(file, {"role": "psd", "width": 80, "height": 60}, [])

    def test_partial_file_is_removed_and_existing_preview_is_safe(self):
        from cli_studio import copy_unique

        class BrokenStream(io.BytesIO):
            def read(self, length):
                if self.tell():
                    raise OSError("interrupted")
                return super().read(length)

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "preview.png"
            path.write_bytes(b"existing")
            with self.assertRaises(OSError):
                copy_unique(BrokenStream(b"partial"), path)
            self.assertEqual([path], list(path.parent.iterdir()))
            saved = copy_unique(io.BytesIO(b"new"), path)
            self.assertEqual("preview (1).png", saved.name)
            self.assertEqual(b"existing", path.read_bytes())

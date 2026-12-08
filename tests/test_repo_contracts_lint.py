import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("lint_repo_contracts", ROOT / "scripts/lint_repo_contracts.py")
lint = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(lint)


class RepoContractsLintTests(unittest.TestCase):
    def test_release_version_validation_catches_mismatch_and_bad_format(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "static").mkdir()
            (root / "VERSION").write_text("2026.12.07.1\n", encoding="utf-8")
            (root / "static/update-notes.json").write_text(json.dumps({"version": "2026.12.07.1"}), encoding="utf-8")
            self.assertEqual([], lint.check_release_version(root))

            (root / "static/update-notes.json").write_text(json.dumps({"version": "2026.12.07.2"}), encoding="utf-8")
            self.assertTrue(any("!=" in msg for msg in lint.check_release_version(root)))

            (root / "VERSION").write_text("v1.0.0\n", encoding="utf-8")
            self.assertTrue(any("invalid VERSION format" in msg for msg in lint.check_release_version(root)))

    def test_raw_z_index_ratchet_blocks_new_files_with_magic_layers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            css_dir = root / "static/css"
            css_dir.mkdir(parents=True)
            (css_dir / "feature.css").write_text(".overlay { z-index: 999; }\n", encoding="utf-8")
            failures = lint.check_raw_z_index_ratchet(root)
            self.assertEqual(1, len(failures))
            self.assertIn("feature.css", failures[0])

            (css_dir / "feature.css").write_text(".overlay { z-index: var(--ui-layer-popover); }\n", encoding="utf-8")
            self.assertEqual([], lint.check_raw_z_index_ratchet(root))

    def test_adr_integrity_catches_duplicate_numbers_and_missing_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            adr_dir = root / "docs/adr"
            adr_dir.mkdir(parents=True)
            (adr_dir / "0001-first.md").write_text("# ADR-0001\n- Status: Accepted\n", encoding="utf-8")
            (adr_dir / "0001-second.md").write_text("# ADR-0001\nNo status header\n", encoding="utf-8")
            failures = lint.check_adr_integrity(root)
            self.assertTrue(any("duplicate ADR number 0001" in msg for msg in failures))
            self.assertTrue(any("missing '- Status:' header" in msg for msg in failures))

    def test_smart_canvas_terminology_rejects_banned_synonyms(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            i18n_dir = root / "static/js/i18n"
            i18n_dir.mkdir(parents=True)
            (i18n_dir / "smart-canvas.js").write_text(
                '"smart.group": { zh: "编组", en: "Group" },\n'
                '"smart.smartGroup": { zh: "智能分组", en: "Smart Group" },\n'
                '"smart.frame": { zh: "分区", en: "Frame" },\n'
                '"smart.frameDefault": { zh: "分区", en: "Frame" },\n',
                encoding="utf-8",
            )
            failures = lint.check_smart_canvas_terminology(root)
            self.assertTrue(any("智能分组" in msg for msg in failures))

    def test_current_repo_code_contracts_pass(self):
        self.assertEqual([], lint.check_release_version(ROOT))
        self.assertEqual([], lint.check_ui_adapter_boundary(ROOT))
        self.assertEqual([], lint.check_layout_constants_sync(ROOT))
        self.assertEqual([], lint.check_raw_z_index_ratchet(ROOT))
        self.assertEqual([], lint.check_architecture_boundaries(ROOT))
        self.assertEqual([], lint.check_smart_canvas_terminology(ROOT))

    def test_pinned_webawesome_dist_is_not_ignored_by_gitignore(self):
        result = subprocess.run(
            ["git", "check-ignore", "static/vendor/webawesome/3.10.0/package/dist/webawesome.js"],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        self.assertEqual(1, result.returncode, f"pinned vendor dist must not be gitignored: {result.stdout}")

    def test_validate_i18n_allows_classifier_signals_and_passes(self):
        result = subprocess.run(
            ["node", "static/js/i18n/validate-i18n.js"],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        self.assertEqual(0, result.returncode, result.stderr)


if __name__ == "__main__":
    unittest.main()

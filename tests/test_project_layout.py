import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class ProjectLayoutTests(unittest.TestCase):
    def test_python_runtime_is_contained_by_backend(self):
        self.assertEqual([], list(ROOT.glob("*.py")))
        self.assertTrue((ROOT / "backend" / "launcher.py").is_file())
        self.assertTrue((ROOT / "backend" / "main.py").is_file())
        self.assertTrue(
            (ROOT / "backend" / "infinite_canvas" / "__init__.py").is_file()
        )

    def test_optional_browser_and_photoshop_plugins_are_removed(self):
        self.assertEqual({"reroll-mcp"}, {path.name for path in (ROOT / "tools").iterdir() if path.name != ".DS_Store"})
        self.assertTrue((ROOT / "tools" / "reroll-mcp" / "pyproject.toml").is_file())
        self.assertTrue(
            (
                ROOT
                / "backend"
                / "scripts"
                / "admin"
                / "manage_users.py"
            ).is_file()
        )

    def test_workflows_separate_resources_from_workspace_data(self):
        self.assertFalse((ROOT / "workflows").exists())
        self.assertTrue(
            (ROOT / "resources" / "video-model-capabilities.json").is_file()
        )

    def test_assets_and_output_have_no_legacy_mapping_api(self):
        server = (ROOT / "backend" / "main.py").read_text(encoding="utf-8")
        self.assertNotIn('app.mount("/output"', server)
        self.assertNotIn('"/api/storage-settings"', server)
        self.assertNotIn("STORAGE_SETTINGS_FILE", server)
        self.assertNotIn("_retarget_storage_dirs_for_assets", server)

    def test_docs_are_classified_and_indexed(self):
        self.assertFalse((ROOT / "docs" / "roadmap.md").exists())
        self.assertFalse((ROOT / "docs" / "reference").exists())
        self.assertFalse((ROOT / "docs" / "specifications").exists())
        self.assertFalse((ROOT / "docs" / "design-system").exists())
        self.assertFalse(
            (ROOT / "docs" / "V1-realtime-smart-canvas-requirements-brief.md").exists()
        )

    def test_ui_component_workbench_is_a_direct_non_product_route(self):
        server = (ROOT / "backend" / "main.py").read_text(encoding="utf-8")
        shell = (ROOT / "static" / "index.html").read_text(encoding="utf-8")

        self.assertTrue((ROOT / "static" / "ui-component-library.html").is_file())
        self.assertTrue((ROOT / "static" / "js" / "ui-component-library").is_dir())
        self.assertIn('@app.get("/ui-component-library")', server)
        self.assertNotIn("ui-component-library-entry", shell)

    def test_workspace_data_boundary_is_separated_in_code(self):
        pkg = ROOT / "backend" / "infinite_canvas"
        for module_name in (
            "workspace_storage.py",
            "instance_state.py",
            "device_state.py",
            "device_cache.py",
        ):
            with self.subTest(module=module_name):
                self.assertTrue((pkg / module_name).is_file())


if __name__ == "__main__":
    unittest.main()

import re
import unittest
from pathlib import Path

from tests.test_component_registration import ComponentEntryInventory
from tests.css_rule_test_support import css_declarations


ROOT = Path(__file__).resolve().parents[1]


class ModalDialogRadiusContractTests(unittest.TestCase):
    def assert_rule_uses_medium_radius(self, relative_path: str, selector: str):
        source = (ROOT / relative_path).read_text(encoding="utf-8")
        if relative_path.endswith(".css"):
            self.assertEqual(css_declarations(source, selector).get("border-radius"),
                             "var(--ui-radius-m)", f"{relative_path}: {selector}")
            return
        pattern = rf"{re.escape(selector)}\s*\{{[^}}]*border-radius:\s*var\(--ui-radius-m\)"
        self.assertRegex(source, pattern, f"{relative_path}: {selector}")

    def test_shared_dialog_components_use_medium_radius(self):
        dialog_styles = (
            ROOT / "static/js/infinite-canvas-ui/dialog/styles.js"
        ).read_text(encoding="utf-8")
        self.assertRegex(
            dialog_styles,
            r':host\(ic-dialog\) \[part~="dialog"\],\s*'
            r':host\(ic-confirmation-dialog\) \[part~="dialog"\]\s*\{[^}]*border-radius:\s*var\(--ui-radius-m\)',
        )
        self.assert_rule_uses_medium_radius(
            "static/js/infinite-canvas-ui/ai-processor-dialog/styles.js",
            "ic-ai-processor-dialog::part(dialog)",
        )

    def test_modal_task_surfaces_use_medium_radius(self):
        rules = (
            (
                "static/js/infinite-canvas-ui/prompt-template-library.js",
                ".task-surface",
            ),
            (
                "static/js/infinite-canvas-ui/nodes/prompt-focus-surface.js",
                '[part="surface"]',
            ),
            ("static/css/design-token-explorer.css", ".token-diff-dialog"),
            ("static/css/smart-canvas.css", ".prompt-node-focus-dialog.image-node"),
            ("static/css/smart-canvas.css", ".reference-viewer"),
            ("static/css/smart-canvas.css", ".log-panel"),
            ("static/css/smart-canvas.css", ".shortcut-modal"),
            ("static/css/smart-canvas.css", ".smart-context-result-panel"),
            ("static/css/smart-canvas.css", ".asset-dialog"),
            ("static/css/smart-canvas.css", ".image-edit-dialog::part(dialog)"),
        )
        for relative_path, selector in rules:
            with self.subTest(path=relative_path, selector=selector):
                self.assert_rule_uses_medium_radius(relative_path, selector)

        # API task dialogs use the registered component's adopted stylesheet.
        page = (ROOT / "static/api-settings.html").read_text(encoding="utf-8")
        for dialog_id in ("providerChooser", "capability-editor-dialog", "apiTransferDialog"):
            with self.subTest(api_dialog=dialog_id):
                self.assertRegex(page, rf'<ic-dialog\b[^>]*\bid="{dialog_id}"')
        entry = ComponentEntryInventory(ROOT).inspect("static/api-settings.html", page)
        owner_path = "static/js/infinite-canvas-ui/dialog/dialog.js"
        self.assertIn(owner_path, entry["scripts"])
        self.assertIn("ic-dialog", entry["definitions"])
        owner = (ROOT / owner_path).read_text(encoding="utf-8")
        self.assertIn("define('ic-dialog', IcDialog)", owner)
        self.assertRegex(owner, r"import \{ DIALOG_STYLES, ensureDialogStyles \} from './styles\.js\?v=asset-[a-f0-9]+'")
        self.assertIn("return [engineStyles(super.styles), DIALOG_STYLES", owner)
        styles = (ROOT / "static/js/infinite-canvas-ui/dialog/styles.js").read_text(encoding="utf-8")
        adopted = styles.split("export const DIALOG_STYLES = css`", 1)[1].split("`;", 1)[0]
        self.assertRegex(
            adopted,
            r':host\(ic-dialog\) \[part~="dialog"\],\s*'
            r':host\(ic-confirmation-dialog\) \[part~="dialog"\]\s*\{[^}]*border-radius:\s*var\(--ui-radius-m\)',
        )


if __name__ == "__main__":
    unittest.main()

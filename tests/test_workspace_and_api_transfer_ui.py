import re
import unittest
from html.parser import HTMLParser
from pathlib import Path

from tests.test_component_registration import ComponentEntryInventory


ROOT = Path(__file__).resolve().parents[1]


class WorkspaceAndApiTransferUiTests(unittest.TestCase):
    def test_preferences_exposes_workspace_connect_and_migration(self):
        script = (ROOT / "static/js/preferences.js").read_text(
            encoding="utf-8"
        )
        page = (ROOT / "static/index.html").read_text(
            encoding="utf-8"
        )
        translations = (ROOT / "static/js/i18n/preferences.js").read_text(
            encoding="utf-8"
        )
        self.assertIn("/api/workspace-storage-settings", script)
        self.assertIn('tr("preferences.workspaceDirectory")', script)
        self.assertIn("workspace_directory: workspaceDirectory", script)
        self.assertNotIn('id="workspaceDataDir"', script)
        self.assertNotIn('id="workspaceAssetsDir"', script)
        self.assertNotIn("工作区父目录", script)
        self.assertNotIn("当前 data", script)
        self.assertNotIn("当前 assets", script)
        self.assertIn('tr("preferences.open")', script)
        self.assertIn('tr("preferences.move")', script)
        self.assertIn('zh: "工作区目录"', translations)
        self.assertIn('zh: "打开已有工作区"', translations)
        self.assertIn('zh: "更换位置"', translations)
        self.assertIn('id="preferences-entry"', page)
        self.assertRegex(
            page,
            r"/static/js/preferences\.js\?v=[^\"']+",
        )

    def test_model_management_exposes_encrypted_export_and_import(self):
        page = (ROOT / "static/api-settings.html").read_text(
            encoding="utf-8"
        )
        script = (ROOT / "static/js/available-model-management.js").read_text(
            encoding="utf-8"
        )
        self.assertIn("导出备份", page)
        self.assertIn("导入备份", page)
        self.assertIn("/api/providers/export-encrypted", script)
        self.assertIn("/api/providers/import-encrypted", script)
        self.assertIn("FormData", script)
        self.assertIn("cache: 'no-store'", script)
        self.assertIn("tr('api.noProvidersAdded')", script)
        self.assertIn("tf('api.updatedProviders'", script)
        self.assertIn("refreshModels();", script)
        self.assertIn("await window.ModelCapabilityEditor?.refresh();", script)
        self.assertRegex(
            page,
            r'<ic-input[^>]+id="apiTransferPassword"[^>]+type="password"',
        )
        self.assertIn('id="apiImportConfirmation"', page)
        self.assertNotIn("window.prompt", script)
        self.assertRegex(
            page,
            r"/static/js/available-model-management\.js\?v=[^\"']+",
        )
        legacy_page = (ROOT / "static/available-model-management.html").read_text(encoding="utf-8")
        self.assertIn('content="0;url=/static/api-settings.html"', legacy_page)
        self.assertNotIn('id="apiTransferDialog"', legacy_page)

    def test_model_backup_actions_use_public_menu(self):
        page = (ROOT / "static/api-settings.html").read_text(
            encoding="utf-8"
        )
        transfer_actions = page.split('<ic-menu id="providerBackupMenu"', 1)[1].split('</ic-menu>', 1)[0]
        self.assertEqual(transfer_actions.count('<ic-button'), 1)
        self.assertIn('slot="trigger" hierarchy="quiet"', transfer_actions)
        self.assertEqual(transfer_actions.count('<ic-menu-item'), 2)
        self.assertIn('data-i18n-label="api.exportEncrypted"', transfer_actions)
        self.assertIn('data-i18n-label="api.importEncrypted"', transfer_actions)

    def test_api_primary_actions_use_semantic_foreground_pairing(self):
        page = (ROOT / "static/api-settings.html").read_text(encoding="utf-8")

        class Buttons(HTMLParser):
            def handle_starttag(self, tag, attrs):
                if tag == "ic-button":
                    buttons.append(dict(attrs))

        buttons = []
        Buttons().feed(page)
        # Check the active actions, so silently demoting one to secondary fails.
        primary_actions = {
            "onclick": ("openProviderChooser()", "startJimengLogin()",
                        "refreshCodexStatus()", "refreshGeminiCliStatus()"),
            "id": ("manualModelSubmit", "capability-apply", "api-transfer-submit"),
        }
        for attribute, actions in primary_actions.items():
            for action in actions:
                with self.subTest(action=action):
                    matches = [button for button in buttons if button.get(attribute) == action]
                    self.assertEqual(len(matches), 1)
                    self.assertEqual(matches[0].get("hierarchy"), "primary")
                    self.assertEqual(matches[0].get("tone", "neutral"), "neutral")
                    self.assertNotIn("ghost", matches[0])

        entry = ComponentEntryInventory(ROOT).inspect("static/api-settings.html", page)
        owner_path = "static/js/infinite-canvas-ui/actions/button.js"
        self.assertIn(owner_path, entry["scripts"])
        self.assertIn("ic-button", entry["definitions"])
        owner = (ROOT / owner_path).read_text(encoding="utf-8")
        self.assertIn("define('ic-button', IcButton)", owner)
        self.assertIn("this.tone = 'neutral'", owner)
        self.assertRegex(owner, r"import \{ BUTTON_STYLES \} from './styles\.js\?v=asset-[a-f0-9]+'")
        self.assertIn("return [engineStyles(super.styles), CONTROL_DENSITY_STYLES, BUTTON_STYLES]", owner)
        self.assertIn("this.hierarchy === 'secondary' ? 'outlined' : 'accent'", owner)
        styles = (ROOT / "static/js/infinite-canvas-ui/actions/styles.js").read_text(encoding="utf-8")
        button_styles = styles.split("export const BUTTON_STYLES = css`", 1)[1].split("`;", 1)[0]
        primary_rule = re.search(
            r":host\(\[hierarchy='primary'\]\[tone='neutral'\]\)\s*\{([^}]+)\}",
            button_styles,
        )
        self.assertIsNotNone(primary_rule)
        self.assertIn("--wa-color-fill-loud: var(--ui-color-action-primary)", primary_rule[1])
        self.assertIn("--wa-color-on-loud: var(--ui-color-text-on-action-primary)", primary_rule[1])
        self.assertNotIn("--ui-color-border-selected", primary_rule[1])

        # The live action groups retain wrapping in their current layout owner.
        layout = (ROOT / "static/css/model-providers.css").read_text(encoding="utf-8")
        self.assertRegex(page, r'href="/static/css/model-providers\.css\?v=asset-[a-f0-9]+"')
        for selector in (".models-actions-toolbar", ".model-inline-actions"):
            with self.subTest(selector=selector):
                self.assertIn(selector[1:], page)
                self.assertRegex(layout, re.escape(selector) + r"[^{}]*\{[^}]*flex-wrap:\s*wrap")


if __name__ == "__main__":
    unittest.main()

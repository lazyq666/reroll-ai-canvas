import json
import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
PAGE = ROOT / "static" / "api-settings.html"
STYLE = ROOT / "static" / "css" / "api-settings.css"
SCRIPT = ROOT / "static" / "js" / "api-settings.js"
ICONS = ROOT / "static" / "js" / "infinite-canvas-ui" / "icon.js"
I18N = ROOT / "static" / "js" / "i18n" / "api-settings.js"
BACKEND = ROOT / "backend" / "main.py"
PREVIEW = ROOT / "tests" / "api_settings_browser_app.cjs"


class ApiSettingsRunningHubCliContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.page = PAGE.read_text(encoding="utf-8")
        cls.style = STYLE.read_text(encoding="utf-8")
        cls.script = SCRIPT.read_text(encoding="utf-8")
        cls.icons = ICONS.read_text(encoding="utf-8")
        cls.i18n = I18N.read_text(encoding="utf-8")
        cls.backend = BACKEND.read_text(encoding="utf-8")
        cls.preview = PREVIEW.read_text(encoding="utf-8")

    def source_between(self, start, end):
        first = self.script.index(start)
        return self.script[first:self.script.index(end, first)]

    def style_rule(self, selector):
        match = re.search(rf'{re.escape(selector)}\s*\{{([^}}]*)\}}', self.style)
        self.assertIsNotNone(match, f'missing style rule: {selector}')
        return match.group(1)

    def test_cli_layout_is_in_the_single_api_entry(self):
        self.assertRegex(self.page, r'/static/css/api-settings\.css\?v=[^"\']+')
        self.assertIn('.jimeng-cli-panel {', self.style)
        for retired in ('api-settings-t18.css', 'api-settings-t19.css'):
            self.assertNotIn(retired, self.page)
            self.assertFalse((ROOT / 'static/css' / retired).exists())
        self.assertNotIn('.jimeng-help-dialog::part(dialog)', self.style)
        self.assertNotRegex(self.style, r'#[0-9a-fA-F]{3,8}\b')
        self.assertNotIn('--wa-', self.style)
        self.assertNotRegex(self.style, r'box-shadow:(?!\s*none\b)\s*[^;]+;')
        self.assertNotRegex(self.style, r"#[0-9a-fA-F]{3,8}\b|(?:rgb|rgba|hsl|hsla)\(")
        self.assertNotRegex(self.style, r"var\(\s*--ui-palette-")

    def test_cli_status_actions_and_help_dialogs_keep_existing_behavior(self):
        for panel_id, status_id in (
            ('jimengCliPanel', 'jimengCliStatus'),
            ('codexCliPanel', 'codexCliStatus'),
            ('geminiCliPanel', 'geminiCliStatus'),
        ):
            self.assertRegex(self.page, rf'<ic-card id="{panel_id}"[^>]+tone="plain"')
            self.assertIn(f'<ic-badge id="{status_id}" kind="status" tone="neutral"', self.page)
        for dialog_id in ('jimengHelpOverlay', 'codexHelpOverlay', 'geminiCliHelpOverlay'):
            self.assertRegex(self.page, rf'<ic-dialog id="{dialog_id}"[^>]+dismiss-policy="explicit"')
        for endpoint in (
            '/api/jimeng/status', '/api/jimeng/credit', '/api/jimeng/help',
            '/api/codex/status', '/api/codex/help',
            '/api/gemini-cli/status', '/api/gemini-cli/help',
        ):
            self.assertIn(endpoint, self.script)
        self.assertIn("jimengHelpCommand?.value === '__root__' ? ''", self.script)
        self.assertIn("codexHelpCommand?.value === '__root__' ? ''", self.script)
        self.assertIn("geminiCliHelpCommand?.value === '__root__' ? ''", self.script)

    def test_orphaned_icon_and_workflow_state_is_removed(self):
        for orphan in (
            'refreshIcons', 'rhWorkflowExpanded', 'rhWorkflowGroupKey',
            'renderRhWorkflowEditorNodeList', 'toggleRhWorkflowEditorGroup',
            'focusRhWorkflowEditorGroup', 'data-lucide',
        ):
            self.assertNotIn(orphan, self.script)
        self.assertNotRegex(self.script, r'document\.createElement\(["\'](?:button|input|select|textarea)["\']\)')
        self.assertNotRegex(self.script, r'<wa-[a-z]')
        self.assertNotIn('--wa-', self.script)
        provider_visibility = self.source_between(
            "document.body.classList.toggle('show-jimeng'",
            'const deleteBtn = document.getElementById',
        )
        self.assertNotIn('.style.display', provider_visibility)

        for selector in (
            '.rh-workflow-editor-side {',
            '.rh-workflow-editor-canvas {',
            '.rh-preview-media {',
            '.rh-preview-run {',
            '.rh-preview-status {',
        ):
            self.assertNotIn(selector, self.style)

    def test_semantic_icons_and_i18n_cover_the_workflow_editor(self):
        for icon in ('app', 'audio', 'fit', 'image', 'lock', 'play', 'random', 'video', 'workflow', 'zoom-in', 'zoom-out'):
            self.assertRegex(self.icons, rf"(?:'{re.escape(icon)}'|\b{re.escape(icon)})\s*:")
        self.assertIn('"api.workflowCanvasZoom"', self.i18n)
        self.assertIn('工作流画布缩放', self.i18n)

        for element_id in (
            'jimengCliPanel', 'codexCliPanel', 'geminiCliPanel',
        ):
            tag = re.search(rf'<ic-[^>]+id="{element_id}"[^>]*>', self.page)
            self.assertIsNotNone(tag, f'missing API settings element: {element_id}')
            self.assertIn('data-i18n-label=', tag.group(0))
        for class_name in ('jimeng-actions',):
            for tag in re.findall(rf'<ic-[^>]+class="[^"]*{class_name}[^"]*"[^>]*>', self.page):
                self.assertIn('data-i18n-label=', tag)

    def test_narrow_and_theme_layouts_are_token_driven(self):
        for breakpoint in ('@media (max-width: 40rem)',):
            self.assertIn(breakpoint, self.style)
        self.assertIn('var(--ui-color-', self.style)
        self.assertIn('var(--ui-space-', self.style)
        self.assertIn('var(--ui-radius-', self.style)
        self.assertNotIn('rgba(', self.style)
        module_tokens_end = self.style.index('\n}', self.style.index(':root {')) + 2
        token_consumers = self.style[module_tokens_end:]
        for literal in ('18rem', '12rem', '34rem', '30rem', '28rem', '24rem'):
            self.assertNotIn(literal, token_consumers)

    def test_backend_routes_and_static_page_permission_contract_are_unchanged(self):
        for route in (
            '@app.get("/api/codex/status")',
            '@app.post("/api/codex/help")',
            '@app.get("/api/gemini-cli/status")',
            '@app.post("/api/gemini-cli/help")',
            '@app.get("/api/jimeng/status")',
            '@app.post("/api/jimeng/help")',
        ):
            self.assertIn(route, self.backend)
        auth = (ROOT / 'backend' / 'infinite_canvas' / 'auth_system.py').read_text(encoding='utf-8')
        self.assertIn('"/static/api-settings.html"', auth)

    def test_browser_fixture_covers_cli_states(self):
        self.assertIn("/api/jimeng/status", self.preview)
        self.assertIn("/api/codex/status", self.preview)
        self.assertIn("/api/gemini-cli/status", self.preview)



if __name__ == '__main__':
    unittest.main()

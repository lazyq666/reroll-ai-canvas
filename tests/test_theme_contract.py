import subprocess
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


class ThemeContractTests(unittest.TestCase):
    def test_classic_preview_compatibility_is_isolated_from_production(self):
        sys.path.insert(0, str(ROOT / 'scripts'))
        from sync_frontend_assets import AssetGraph
        from style_contracts import inventory

        name = 'static/css/live-catalog-classic-compat.css'
        manifest = json.loads((ROOT / 'static/design-system/live-catalog/manifest.json').read_text())
        consumers = [key for key, context in manifest['contexts'].items()
                     if any(url.split('?', 1)[0] == '/' + name for url in context.get('stylesheets', []))]
        self.assertEqual(['context.325489be2ad0447c'], consumers)
        self.assertEqual('static/canvas.html', manifest['contexts'][consumers[0]]['sourceEntry'])

        graph = AssetGraph(ROOT)
        for entry in ROOT.glob('static/*.html'):
            # The component catalog owns the fixture manifest intentionally.
            if entry.name == 'ui-component-library.html':
                continue
            seen, pending = set(), [entry.relative_to(ROOT).as_posix()]
            while pending:
                current = pending.pop()
                if current in seen:
                    continue
                seen.add(current)
                pending.extend(graph.edges.get(current, set()) - seen)
            self.assertNotIn(name, seen, entry.name)

        source = (ROOT / name).read_text()
        self.assertNotIn('theme-dark', source)
        self.assertNotIn('!important', source)
        self.assertEqual([], [f for f in inventory(ROOT)[3] if f['file'] == name])

    def test_runtime_theme_preference_and_frame_contract(self):
        result = subprocess.run(['node', 'tests/theme_contract_test.cjs'], cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)

    def test_one_blocking_bootstrap_precedes_styles_on_all_migrated_entries(self):
        for name in ('prompt-optimization-settings', 'canvas-list', 'online', 'lab', 'api-settings', 'index', 'smart-canvas', 'setup', 'workspace-handoff'):
            with self.subTest(name=name):
                source = (ROOT / f'static/{name}.html').read_text()
                self.assertEqual(1, source.count('/static/js/theme.js'))
                self.assertLess(source.index('/static/js/theme.js'), source.index('rel="stylesheet"'))
                self.assertNotIn("localStorage.getItem('studio_theme')", source)
                self.assertNotIn('theme-dark', source)
                self.assertNotIn('/static/css/theme.css', source)
        self.assertFalse((ROOT / 'static/css/theme.css').exists())

    def test_layer_order_places_project_tokens_after_vendor_theme(self):
        source = (ROOT / 'static/css/design-tokens.css').read_text()
        order = source.split('@layer ', 1)[1].split(';', 1)[0].split(', ')
        self.assertLess(order.index('vendor'), order.index('tokens'))
        self.assertEqual(3, (ROOT / 'static/css/webawesome-engine.css').read_text().count('layer(vendor)'))
        self.assertLess(order.index('tokens'), order.index('utilities'))
        self.assertLess(order.index('utilities'), order.index('pages'))
        self.assertNotIn(':root[data-ui-scope="api-settings"]', source)
        foundation = (ROOT / 'static/css/foundation.css').read_text()
        self.assertIn('clip-path: inset(50%);', foundation)
        for name in ('studio-shell', 'ui-component-library', 'design-token-explorer', 'account-management', 'available-model-management', 'api-settings-t18'):
            self.assertNotIn('.visually-hidden {', (ROOT / f'static/css/{name}.css').read_text())

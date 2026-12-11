import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from sync_frontend_assets import AssetGraph


class ComponentRegistrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.graph = AssetGraph(ROOT)

    def reachable(self, entry):
        seen, pending = set(), [entry]
        while pending:
            item = pending.pop()
            if item in seen:
                continue
            seen.add(item)
            pending.extend(self.graph.edges.get(item, set()) - seen)
        return seen

    def test_business_and_catalog_owners_are_not_eager_core_dependencies(self):
        seen = self.reachable('static/js/infinite-canvas-ui/core.js')
        for owner in ('ai-processor-dialog.js', 'workspace-asset-library.js', 'nodes.js', 'prompt-template-library.js', 'generation-pending.js', 'navigation-command/pagination.js', 'containers-data/list.js', 'file-media-input/media-slot.js'):
            self.assertNotIn('static/js/infinite-canvas-ui/' + owner, seen)

    def test_catalog_only_registrations_are_unreachable_from_production(self):
        fixtures = { 'static/js/infinite-canvas-ui/' + owner for owner in ('navigation-command/nav-disclosure.js', 'navigation-command/breadcrumb.js', 'navigation-command/pagination.js', 'containers-data/list.js', 'file-media-input/media-slot.js', 'click-spark-reference.js') }
        for page in ROOT.glob('static/*.html'):
            if page.name == 'ui-component-library.html':
                continue
            self.assertFalse(fixtures & self.reachable(page.relative_to(ROOT).as_posix()), page.name)

    def test_registration_dependencies_have_no_cycles(self):
        prefix = 'static/js/infinite-canvas-ui/'
        done = set()
        def visit(name, stack):
            self.assertNotIn(name, stack, ' -> '.join(stack + [name]))
            if name in done:
                return
            for child in self.graph.edges.get(name, set()):
                if child.startswith(prefix):
                    visit(child, stack + [name])
            done.add(name)
        visit(prefix + 'core.js', [])
        for name in self.graph.edges:
            if name.startswith(prefix):
                visit(name, [])

    @unittest.skipUnless(os.environ.get('IC_RUN_BROWSER_TESTS') == '1', 'requires installed Chrome')
    def test_lazy_concurrent_upgrades_new_frames_and_semantic_variants(self):
        result = subprocess.run(['node','tests/component_registration_browser.cjs'], cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertGreaterEqual(json.loads(result.stdout)['checks'], 15)

import ast
import json
import posixpath
import re
from html.parser import HTMLParser
from urllib.parse import urlsplit
import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from sync_frontend_assets import AssetGraph
from style_contracts import js_literals


class EntryHTML(HTMLParser):
    """Only parsed DOM and executable script bodies, never comments/escaped examples."""
    def __init__(self, source):
        super().__init__(convert_charrefs=True)
        self.tags, self.scripts, self.inline = set(), [], []
        self.script = False
        self.feed(source)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag.startswith("ic-"):
            self.tags.add(tag)
        if tag == "script":
            self.script = attrs.get("type", "").lower() in ("", "module", "text/javascript", "application/javascript")
            if self.script and attrs.get("src"):
                self.scripts.append(attrs["src"])

    def handle_endtag(self, tag):
        if tag == "script":
            self.script = False

    def handle_data(self, data):
        if self.script:
            self.inline.append(data)


class ComponentEntryInventory:
    def __init__(self, root):
        self.root = root
        self.graph = AssetGraph(root)
        self.definitions = {}
        self.uses = {}
        self.executable_edges = {}
        for name, source in self.graph.sources.items():
            if not name.endswith((".js", ".mjs")):
                continue
            code, literals = js_literals(source)
            documentation = [(offset, offset + len(text)) for offset, text in literals
                             if re.search(r"\.textContent\s*=\s*[\"'`]$", code[max(0, offset-80):offset])]
            self.executable_edges[name] = {
                target for match, target in self.graph.refs.get(name, [])
                if target.endswith((".js", ".mjs"))
                and code[match.start():match.end()].strip()
                and not any(start <= match.start() < end for start, end in documentation)
            }
            self.definitions[name] = set(re.findall(r"(?:customElements\.)?define\(\s*[\"'](ic-[\w-]+)[\"']", code))
            self.uses[name] = self.script_tags(source)
        # These three tags are defined by the adjacent IMAGE_EDIT_FIELDS.forEach,
        # not direct calls. Read that exact executable table, not a global tag list.
        owner = "static/js/smart-canvas/image-edit-controls.js"
        table = re.search(r"const IMAGE_EDIT_FIELDS = \[(.*?)\];", self.graph.sources[owner], re.S)[1]
        assert re.search(r"IMAGE_EDIT_FIELDS\.forEach\(.*?define\(name, constructor\)", self.graph.sources[owner], re.S)
        self.definitions[owner].update(re.findall(r"[\"'](ic-[\w-]+)[\"']", table))
        self.known = set().union(*self.definitions.values())

    @staticmethod
    def script_tags(source):
        code, literals = js_literals(source)
        tags = set(re.findall(r"(?:createElement|whenDefined)\(\s*[\"'](ic-[\w-]+)[\"']", code))
        for offset, text in literals:
            if "<ic-" not in text:
                continue
            # Direct textContent examples are documentation, not executable DOM.
            if re.search(r"\.textContent\s*=\s*[\"'`]$", code[max(0, offset-80):offset]):
                continue
            tags.update(EntryHTML(text).tags)
        return tags

    @staticmethod
    def local_script(owner, url):
        parsed = urlsplit(url)
        if parsed.scheme or parsed.netloc:
            return None
        url = parsed.path
        if url.startswith("/static/"):
            return url.lstrip("/")
        return posixpath.normpath(posixpath.join(posixpath.dirname(owner), url))

    def inspect(self, owner, html):
        dom = EntryHTML(html)
        pending = [self.local_script(owner, url) for url in dom.scripts]
        used, seen, defined = set(dom.tags), set(), set()
        for script in dom.inline:
            used.update(self.script_tags(script))
            executable, _ = js_literals(script)
            # AssetGraph already owns literal and dynamic import URL resolution.
            for match, target in self.graph.refs.get(owner.split("::")[0], []):
                if match["path"] in executable and target.endswith((".js", ".mjs")):
                    pending.append(target)
        while pending:
            name = pending.pop()
            if name is None or name in seen:
                continue
            seen.add(name)
            defined.update(self.definitions.get(name, set()))
            used.update(self.uses.get(name, set()))
            pending.extend(self.executable_edges.get(name, ()))
        return {"tags": sorted(used), "unknown": sorted(used - self.known), "definitions": sorted(defined), "missing": sorted(used - defined), "scripts": sorted(seen)}

    def entries(self):
        for page in sorted(set(self.root.glob("static/*.html")) | set(self.root.glob("static/design-system/**/*.html"))):
            yield page.relative_to(self.root).as_posix(), page.read_text()
        name = "backend/infinite_canvas/app.py"
        for function in ast.parse((self.root / name).read_text()).body:
            if not isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            # Each actual HTML function is an independent entry, so another
            # route importing an owner cannot hide this route missing it.
            strings = [node.value for node in ast.walk(function) if isinstance(node, ast.Constant) and isinstance(node.value, str)]
            if any("<!doctype html>" in value.lower() for value in strings):
                yield name + "::" + function.name, "\n".join(strings)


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

    def test_every_executable_entry_reaches_owners_for_its_markup(self):
        inventory = ComponentEntryInventory(ROOT)
        results = {name: inventory.inspect(name, html) for name, html in inventory.entries()}
        self.assertGreater(len(results), 50)
        unknown = {name: row["unknown"] for name, row in results.items() if row["unknown"]}
        self.assertEqual({}, unknown, json.dumps(unknown, indent=2))
        missing = {name: row["missing"] for name, row in results.items() if row["missing"]}
        self.assertEqual({}, missing, json.dumps(missing, indent=2))

    def test_entry_inventory_ignores_comments_and_escaped_documentation(self):
        inventory = ComponentEntryInventory(ROOT)
        html = "<!-- <ic-pagination> --> <pre>&lt;ic-list&gt;</pre><script>/* document.createElement('ic-breadcrumb') */</script>"
        self.assertEqual([], inventory.inspect("static/test.html", html)["tags"])
        self.assertEqual(["ic-card"], inventory.inspect("static/test.html", "<ic-card>Actual DOM</ic-card>")["missing"])

    def test_unknown_ic_tags_fail_even_when_no_owner_has_ever_defined_them(self):
        inventory = ComponentEntryInventory(ROOT)
        html = '<ic-unknown-fixture></ic-unknown-fixture><script>document.body.innerHTML = `<ic-unknown-runtime></ic-unknown-runtime>`;</script>'
        result = inventory.inspect("static/test.html", html)
        self.assertEqual(["ic-unknown-fixture", "ic-unknown-runtime"], result["unknown"])
        self.assertEqual(result["unknown"], result["missing"])
        examples = '<!-- <ic-unknown-comment> --><pre>&lt;ic-unknown-example&gt;</pre><script>output.textContent = `<ic-unknown-doc></ic-unknown-doc>`;</script>'
        self.assertEqual([], inventory.inspect("static/test.html", examples)["unknown"])

    def test_entry_cannot_borrow_an_owner_from_a_comment_or_another_page(self):
        inventory = ComponentEntryInventory(ROOT)
        owner = "static/canvas-list.html"
        comment = '<ic-card>Actual card</ic-card><script>/* import("/static/js/infinite-canvas-ui/containers-data.js") */</script>'
        self.assertEqual(["ic-card"], inventory.inspect(owner, comment)["missing"])
        # Its real entry already has this dependency, but the independent input
        # must explicitly load it. Import edges are not inferred from all HTML.
        actual = '<ic-card>Actual card</ic-card><script type="module" src="/static/js/infinite-canvas-ui/containers-data.js"></script>'
        self.assertEqual([], inventory.inspect(owner, actual)["missing"])
        self.assertIn("static/js/infinite-canvas-ui/selection-adjustment/select.js",
                      inventory.inspect("static/smart-canvas.html", (ROOT / "static/smart-canvas.html").read_text())["scripts"])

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
    def test_actual_runtime_and_reference_entries(self):
        result = subprocess.run(["node", "tests/component_entry_browser.cjs"], cwd=ROOT, env={**os.environ, "ASSET_TEST_PYTHON": sys.executable}, capture_output=True, text=True, timeout=120)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)

    @unittest.skipUnless(os.environ.get('IC_RUN_BROWSER_TESTS') == '1', 'requires installed Chrome')
    def test_owner_cascade_states_and_density_configuration(self):
        result = subprocess.run(['node', 'tests/component_style_browser.cjs'], cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertGreaterEqual(json.loads(result.stdout)['checks'], 20)

    @unittest.skipUnless(os.environ.get('IC_RUN_BROWSER_TESTS') == '1', 'requires installed Chrome')
    def test_lazy_concurrent_upgrades_new_frames_and_semantic_variants(self):
        result = subprocess.run(['node','tests/component_registration_browser.cjs'], cwd=ROOT, capture_output=True, text=True, timeout=120)
        self.assertEqual(0, result.returncode, result.stdout + result.stderr)
        self.assertGreaterEqual(json.loads(result.stdout)['checks'], 15)

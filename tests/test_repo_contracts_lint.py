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

            self.assertIn("--ui-z-*", failures[0])
            (css_dir / "feature.css").write_text(".overlay { z-index: var(--ui-z-popover); }\n", encoding="utf-8")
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
        self.assertEqual([], lint.check_style_ratchet(ROOT))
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


class StyleRatchetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.style = lint._style_contracts()
        self.write("static/css/design-tokens.css", ":root { --ui-color-text: #fff; --ui-space-2: .5rem; --ui-z-popover: 50; }")

    def write(self, name, source):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(source, encoding="utf-8")

    def errors(self):
        return lint.check_style_ratchet(self.root)

    def save_stock(self):
        findings = self.style.inventory(self.root)[3]
        self.write(self.style.BASELINE, json.dumps({"entries": self.style.baseline_entries(findings)}))

    def test_each_prohibited_kind_in_css_and_component_css_has_source_location(self):
        examples = {
            "hardcoded-color": "color: #123abc",
            "off-grid-spacing": "padding-inline: 7px",
            "important": "display: none !important",
            "raw-z-index": "z-index: 99",
            "undefined-var": "border-color: var(--ui-does-not-exist)",
            "ui-token-override": "--ui-color-text: currentColor",
        }
        for rule, declaration in examples.items():
            for name, source in (
                ("static/css/new.css", f"/* ignored */\n.example {{ {declaration}; }}"),
                ("static/js/infinite-canvas-ui/new.js", f"// ignored\nthis.shadowRoot.innerHTML = `<style>.example {{ {declaration}; }}</style>`;"),
            ):
                with self.subTest(rule=rule, name=name):
                    self.write(name, source)
                    failures = self.errors()
                    self.assertEqual(1, len(failures), failures)
                    self.assertIn(f"{name}:2:", failures[0])
                    self.assertIn(rule, failures[0])
                    self.assertIn(declaration, failures[0])
                    (self.root / name).unlink()

    def test_deleting_stock_does_not_allow_another_selector_value_or_file(self):
        self.write("static/css/old.css", ".old { color: #123abc; }")
        self.save_stock()
        self.assertEqual([], self.errors())
        for name, source in (
            ("static/css/old.css", ".new { color: #123abc; }"),
            ("static/css/old.css", ".old { color: #abcdef; }"),
            ("static/css/new.css", ".old { color: #123abc; }"),
        ):
            with self.subTest(name=name, source=source):
                (self.root / "static/css/old.css").unlink(missing_ok=True)
                self.write(name, source)
                self.assertEqual(2, len(self.errors()))
                self.assertTrue(any('excess-allowance' in error for error in self.errors()))
                (self.root / name).unlink()

    def test_duplicate_stock_is_counted_and_line_motion_is_allowed(self):
        rule = ".old { padding: 3px; }"
        self.write("static/css/old.css", rule)
        self.save_stock()
        self.write("static/css/old.css", "/* heading */\n\n" + rule)
        self.assertEqual([], self.errors())
        self.write("static/css/old.css", rule + "\n" + rule)
        self.assertEqual(1, len(self.errors()))

    def test_stale_identity_must_be_pruned_even_without_new_debt(self):
        self.write("static/css/old.css", ".old { color: red; }")
        self.save_stock()
        (self.root / "static/css/old.css").unlink()
        self.assertEqual(1, len(self.errors()))
        self.assertIn("excess-allowance: 1", self.errors()[0])
        self.save_stock()
        self.assertEqual([], self.errors())

    def test_stale_multiplicity_cannot_be_banked(self):
        self.write("static/css/old.css", ".old { color: red; } .old { color: red; }")
        self.save_stock()
        self.write("static/css/old.css", ".old { color: red; }")
        self.assertEqual(1, len(self.errors()))
        self.assertIn("excess-allowance: 1", self.errors()[0])
        self.save_stock()
        self.assertEqual([], self.errors())

    def test_cssom_append_and_asi_boundaries(self):
        self.write("static/js/new.js", "el.style.cssText += 'color: red'\nel.style.zIndex = 999\nfoo()")
        findings = self.style.inventory(self.root)[3]
        self.assertEqual([('hardcoded-color', 'red'), ('raw-z-index', '999')],
                         [(f['rule'], f['value']) for f in findings])
        self.assertEqual(2, self.style.metrics(self.root)['inline_style']['cssom_writes'])

    def test_cssom_multiline_expressions_and_ignored_examples(self):
        source = """
// el.style.cssText += 'color: red'; el.style.zIndex = 999
const example = "el.style.zIndex = 999";
el.style.color = ready
    ? 'red'
    : 'currentColor'
foo()
el.style.width = measure(
    node,
    options
) + 'px'
foo()
el.style.zIndex = base
    + offset
foo()
Object . assign (
    el.style,
    { color: 'blue', zIndex: 20 }
)
el.style.setProperty (
    'color',
    'green'
)
"""
        self.write("static/js/new.js", source)
        findings = self.style.inventory(self.root)[3]
        self.assertEqual(4, len(findings), findings)
        self.assertEqual(['red', 'green', 'blue', '20'], [f['value'] for f in findings])
        records = self.style.inventory(self.root)[2]['static/js/new.js']
        self.assertIn('base\n    + offset', [value for _, prop, value, _ in records if prop == 'z-index'])
        self.assertEqual(5, self.style.metrics(self.root)['inline_style']['cssom_writes'])

    def test_metrics_scope_buckets_partition_all_findings(self):
        for name, source in {
            'static/css/new.css': '.x { color:red; }',
            'static/js/infinite-canvas-ui/new.js': "const css = `.x { color:red; }`;",
            'static/page.html': '<style>.x { color:red; }</style>',
            'static/js/page.js': "Object.assign(el.style, { color:'red' });",
            'tests/example.html': '<style>.x { color:red; }</style>',
            'scripts/example.cjs': "el.style.zIndex = 999\nfoo()",
            'backend/example.py': 'page = "<style>.x { color:red; }</style>"',
        }.items():
            self.write(name, source)
        metrics = self.style.metrics(self.root)
        from collections import Counter
        total = Counter()
        for bucket in metrics['by_scope'].values():
            total.update(bucket)
        self.assertEqual(metrics['findings'], dict(total))
        self.assertEqual({'hardcoded-color': 2}, metrics['by_scope']['other_static'])
        self.assertEqual(1, metrics['inline_style']['cssom_writes'])

    def test_metrics_count_pseudo_selector_stylesheets_not_css_text(self):
        self.write('static/js/infinite-canvas-ui/input.js', '''
const stylesheet = document.createElement('style');
stylesheet.textContent = `
ic-input::part(base) {
    color: currentColor;
}
`;
el.style.cssText += 'content: "{literal}"; color: red;';
''')
        metrics = self.style.metrics(self.root)
        self.assertEqual(3, metrics['ic_css_lines'])
        self.assertEqual(1, metrics['part_selectors'])
        self.assertEqual(1, metrics['inline_style']['cssom_writes'])
        self.assertEqual({'hardcoded-color': 1}, metrics['findings'])

    def test_comments_selectors_strings_and_nonspacing_lengths_are_not_violations(self):
        self.write("static/js/infinite-canvas-ui/new.js", '''
// const css = `.fake {color:#fff !important;gap:3px;z-index:999}`;
/* <style>.bad { color:red; }</style> */
const id = '#abcdef';
const message = 'color: red; gap: 3px; z-index: 100';
const regex = /["'`{}]color:#fff/;
const componentStyles = `#abcdef { content: "color:red !important var(--quoted-text)"; background: url('#fff');
  width: 7px; border-width: 1px; font-size: 13px; margin: 4px .5rem 0 auto;
  gap: 2em; color: currentColor; background-color: transparent; }
  :host { --local-width: 7px; width:var(--local-width); }`;
''')
        self.assertEqual([], self.errors())

    def test_injected_styles_and_inline_css_cannot_hide_violations(self):
        cases = (
            "const node = document.createElement('style'); node.textContent = '.x { color: red; }';",
            "const css = `.x { color: red; }`; sheet.replaceSync(css);",
            "sheet.insertRule('.x { color: red; }');",
            "el.style.color = 'red';",
            "el.style.cssText = 'color: red';",
            "el.setAttribute('style', 'color: red');",
            "el.innerHTML = `<div style=\"color: red\"></div>`;",
            "const style = 'color: red'; el.innerHTML = `<div style=\"${style}\"></div>`;",
            "el.style.color = selected ? 'red' : 'currentColor';",
            "Object.assign(el.style, { color: 'red', display: 'block' });",
        )
        for source in cases:
            with self.subTest(source=source):
                self.write("static/js/new.js", source)
                self.assertEqual(1, len(self.errors()), self.errors())

    def test_cssom_custom_property_and_priority_are_checked(self):
        self.write("static/js/new.js", "el.style.setProperty('--ui-color-text', 'currentColor');\nel.style.setProperty('display', 'none', 'important');")
        failures = self.errors()
        self.assertEqual(2, len(failures), failures)
        self.assertIn('ui-token-override', failures[0])
        self.assertIn('important', failures[1])

    def test_escaped_browser_injection_uses_physical_source_locations(self):
        self.write("static/js/infinite-canvas-ui/new.js", r'''const stylesheet = document.createElement('style');
stylesheet.textContent = ".x {\n color: red;\n}";
el.innerHTML = "<span style=\"padding:3px\"></span>";
''')
        failures = self.errors()
        self.assertEqual(2, len(failures), failures)
        self.assertIn('new.js:2:', failures[0])
        self.assertIn('new.js:3:', failures[1])
        self.assertEqual(1, self.style.metrics(self.root)['ic_css_lines'])

    def test_dynamic_ui_override_and_numeric_z_index_cannot_bypass_ratchet(self):
        self.write("static/js/new.js", "el.style.setProperty('--ui-color-text', computeColor());\nel.style.zIndex = 999;\nObject.assign(el.style, { zIndex: 99 });")
        failures = self.errors()
        self.assertEqual(3, len(failures), failures)
        self.assertEqual(2, sum('raw-z-index' in failure for failure in failures))

    def test_css_color_functions_keep_variable_channels_and_check_fallback_literals(self):
        self.write("static/css/new.css", ".x { --channels: 0 0 0; color:rgb(var(--channels)); background:var(--optional, #fff); }")
        failures = self.errors()
        self.assertEqual(1, len(failures), failures)
        self.assertIn('hardcoded-color', failures[0])

    def test_scoped_defaults_runtime_definitions_and_optional_fallbacks(self):
        self.write("static/js/new.js", '''
el.style.setProperty('--runtime', computedValue);
CSS.registerProperty({ name:'--registered', syntax:'<length>', initialValue:'0px', inherits:true });
const style = `--preview-token: var(${token.name})`;
el.innerHTML = `<span ${ready ? `style="--local:var(--ui-color-${index})"` : ''}></span>
<style>:host { --scoped: var(--ui-space-2); width:var(--scoped); height:var(--registered);
color:var(--runtime); background:var(--local); gap:var(--preview-token);
padding:var(--optional, var(--ui-space-2)); margin:var(--optional-empty,); }</style>`;
''')
        self.assertEqual([], self.errors())

    def test_undefined_nested_fallback_is_still_checked(self):
        self.write("static/css/new.css", ".x { color:var(--optional, var(--missing)); }")
        failures = self.errors()
        self.assertEqual(1, len(failures))
        self.assertIn('--missing', failures[0])

    def test_unrelated_demo_cannot_define_a_production_property(self):
        self.write("static/css/new.css", ".x { color: var(--demo-only); }")
        self.write("tests/fixture.html", "<style>:root { --demo-only: currentColor; }</style>")
        self.assertEqual(1, len(self.errors()))
        self.write("static/page.html", '<link href="/static/css/new.css"><script src="/static/js/runtime.js"></script>')
        self.write("static/js/runtime.js", "document.documentElement.style.setProperty('--demo-only', value);")
        self.assertEqual([], self.errors())

    def test_undefined_references_inside_tokens_are_checked(self):
        self.write("static/css/design-tokens.css", ":root { --ui-color-text: var(--missing); }")
        self.assertEqual(1, len(self.errors()))

    def test_token_file_exemption_is_for_token_definitions_only(self):
        self.write("static/css/design-tokens.css", ":root { --ui-color-text: #fff; } .feature { color: red; }")
        self.assertEqual(1, len(self.errors()))

    def test_catalog_runtime_styles_are_checked_but_evidence_quotes_are_not(self):
        self.write(self.style.CATALOG_FILE, json.dumps({
            'contexts': {'legacy': {'inlineStyles': ['.legacy { color: red; }']}},
            'candidates': [{'evidence': {'source': '.quote { color: blue; }'},
                            'fixture': {'markup': '<div style="padding:3px"></div>'}}],
        }))
        failures = self.errors()
        self.assertEqual(2, len(failures), failures)
        self.assertTrue(all(self.style.CATALOG_FILE + ':1:' in item for item in failures))

    def test_style_only_html_fixture_and_python_response_are_covered(self):
        self.write('tests/browser_app.py', 'page = """<style>\n.example { color:red; }\n</style>"""')
        self.assertEqual(1, len(self.errors()))
        self.assertIn('tests/browser_app.py:2:', self.errors()[0])

    def test_ic_css_metrics_count_styles_not_javascript_or_inline_attributes(self):
        self.write("static/js/infinite-canvas-ui/new.js", "// JavaScript\nconst styles = `\n.x { display:block; }\n`;\nel.innerHTML = `<div style=\"display:none\"></div>`;\n")
        self.assertEqual(1, self.style.metrics(self.root)['ic_css_lines'])


if __name__ == "__main__":
    unittest.main()

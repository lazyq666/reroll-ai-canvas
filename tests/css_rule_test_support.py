"""Read exact selector declarations without requiring one-rule-per-selector formatting.

This uses the existing CSS lexer, expands native nesting, and keeps conditional
rules separate. It does not simulate selector matching, inheritance, or layout;
those remain browser assertions.
"""

import importlib.util
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "css_rule_test_lexer", Path(__file__).resolve().parents[1] / "scripts/style_contracts.py"
)
_lexer = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_lexer)
declarations, js_parts, normal = _lexer.declarations, _lexer.js_parts, _lexer.normal


def selector_declarations(source):
    for _, prop, value, context in declarations(source):
        parents = [""]
        conditional = False
        for part in context.split(" / "):
            if part.startswith("@"):
                conditional = True
                break
            children = [item.strip() for _, item in js_parts(part)]
            parents = [
                normal(child.replace("&", parent) if "&" in child else
                       f"{parent} {child}" if parent else child)
                for parent in parents for child in children
            ]
        if not conditional:
            for selector in parents:
                yield selector, prop, value


def css_declarations(source, selector):
    values = {}
    for candidate, prop, value in selector_declarations(source):
        if candidate == normal(selector):
            if prop not in values or "!important" not in values[prop] or "!important" in value:
                values[prop] = value
    return values


def css_selector_names(source):
    return {selector for selector, _, _ in selector_declarations(source)}

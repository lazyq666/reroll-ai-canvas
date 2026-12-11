#!/usr/bin/env python3
"""Dependency-free first-party style inventory and declaration-identity ratchet.

Scope: static CSS/HTML/JS (including prototypes/catalogs), browser fixtures in
tests and scripts (HTML/JS, Python *_app.py), and backend HTML strings. The live
catalog's executable JSON style/markup fields are included; evidence quotations
and Python unit-test assertion strings are not. Pinned vendor trees are not ours.
This is a small lexical scanner, not a JavaScript evaluator: it reads stylesheet
strings, style attributes and literal CSSOM writes without treating JS comments,
ordinary strings, selectors or SVG paths as declarations. Dynamic CSS values
remain runtime concerns. CSS line counts are physical source lines occupied by
extracted stylesheet text, not all lines of a component's JavaScript file.

Spacing means margin/padding/gap/scroll-margin/scroll-padding lengths on a 4px
grid (rem uses the token foundation's 16px root); geometry, borders, type sizes,
percentages, em and viewport units are deliberately not spacing-grid rules.
Fallback custom properties are optional; their nested fallback references are
still checked. Definitions come from the consumer's load graph, never unrelated
test fixtures. The JSON baseline records individual declarations and occurrence
counts, so removing one cannot finance a different violation. Line/column are
diagnostic only and do not invalidate stock when preceding source is edited.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
import tokenize
import io

BASELINE = 'scripts/style-contracts-baseline.json'
TOKEN_FILE = 'static/css/design-tokens.css'
CATALOG_FILE = 'static/design-system/live-catalog/manifest.json'
SUFFIXES = {'.css', '.html', '.js', '.mjs', '.cjs'}
PROPERTY = re.compile(r'(?:--[\w-]+|[a-zA-Z][\w-]*)\s*:')
SPACE_PROPERTY = re.compile(r'^(?:(?:scroll-)?(?:margin|padding)(?:-(?:top|right|bottom|left|block|inline)(?:-start|-end)?)?|(?:row-|column-)?gap)$')
LENGTH = re.compile(r'(?<![\w.-])(-?(?:\d+(?:\.\d*)?|\.\d+))(px|rem)\b', re.I)
COLOR = re.compile(r'(?<![\w-])(?:\#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{4}|[\da-f]{3})(?![\w-])|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\()', re.I)
# CSS named colors are recognized only in color-bearing declarations. Structural
# keywords (transparent/currentColor/inherit) remain semantic, not literals.
NAMED_COLORS = set(('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen').split())
COLOR_PROPERTY = re.compile(r'(?:color|background|border|outline|shadow|fill|stroke|filter|decoration|caret|accent|column-rule|mask)')


def blank(text):
    return re.sub(r'[^\n]', ' ', text)


def normal(text):
    return re.sub(r'\s+', ' ', text).strip()


def css_clean(text):
    # Preserve offsets and keep comment-like text inside quoted CSS strings.
    return re.sub(
        r'''/\*.*?\*/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*' '''.strip(),
        lambda m: blank(m[0]) if m[0].startswith('/*') else m[0], text, flags=re.S)


def js_literals(source):
    """Yield (offset, text) while masking JS comments and template expressions."""
    out = []
    chars = list(source)

    def walk(start, stop=None):
        i, depth = start, 0
        while i < len(source):
            if source.startswith('//', i) or source.startswith('/*', i):
                end = source.find('\n' if source[i + 1] == '/' else '*/', i + 2)
                end = len(source) if end < 0 else end + (0 if source[i + 1] == '/' else 2)
                chars[i:end] = blank(source[i:end])
                i = end
                continue
            ch = source[i]
            if ch == '/' and (not source[:i].rstrip() or source[:i].rstrip()[-1] in '=(:,[!&|?;{}'
                              or re.search(r'\b(?:return|case)\s*$', source[:i])):
                # RegExp literals can contain quotes, braces and comment markers.
                end, in_class = i + 1, False
                while end < len(source) and source[end] != '\n':
                    if source[end] == '\\':
                        end += 2
                        continue
                    if source[end] == '[':
                        in_class = True
                    elif source[end] == ']':
                        in_class = False
                    elif source[end] == '/' and not in_class:
                        end += 1
                        while end < len(source) and source[end].isalpha():
                            end += 1
                        chars[i:end] = blank(source[i:end])
                        i = end
                        break
                    end += 1
                if i == end:
                    continue
            if ch in "\"'`":
                quote, begin = ch, i + 1
                i += 1
                expressions = []
                while i < len(source):
                    if source[i] == '\\':
                        i += 2
                        continue
                    if source[i] == quote:
                        break
                    if quote == '`' and source.startswith('${', i):
                        end = walk(i + 2, '}')
                        expressions.append((i, end))
                        i = end
                        continue
                    i += 1
                value = list(source[begin:i])
                for expr_start, expr_end in expressions:
                    value[expr_start - begin:expr_end - begin] = blank(source[expr_start:expr_end])
                    value[expr_start - begin] = '$'
                # Common string escapes in injected CSS/HTML. Preserve source
                # offsets (including each two-character escape) for diagnostics.
                value = re.sub(r'''(?<!\\)\\([nrt"'`])''',
                               lambda m: ' ' + {'n': '\n', 'r': '\r', 't': '\t'}.get(m[1], m[1]),
                               ''.join(value))
                out.append((begin, value))
                i += 1
                continue
            if stop:
                if ch == '{':
                    depth += 1
                elif ch == '}':
                    if depth == 0:
                        return i + 1
                    depth -= 1
            i += 1
        return i

    walk(0)
    return ''.join(chars), sorted(out)


def js_parts(text, delimiter=','):
    """Split a JS argument/object list without splitting functions or strings."""
    start, depth, quote, i = 0, 0, None, 0
    while i < len(text):
        char = text[i]
        if quote:
            if char == '\\':
                i += 2
                continue
            if char == quote:
                quote = None
        elif char in "\"'`":
            quote = char
        elif char in '([{':
            depth += 1
        elif char in ')]}':
            if depth == 0:
                yield start, text[start:i]
                return
            depth -= 1
        elif char == delimiter and depth == 0:
            yield start, text[start:i]
            start = i + 1
        i += 1
    yield start, text[start:]


def js_expression(text):
    """Read an assignment RHS, including legal continuation across newlines.

    Comments have already been masked by js_literals. Newlines terminate only
    at depth zero when neither side can continue the expression. In particular
    `999\nfoo()` is two statements; calls/indexes/operators can legally continue.
    """
    depth, quote, i = 0, None, 0
    while i < len(text):
        ch = text[i]
        if quote:
            if ch == '\\':
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in "\"'`":
            quote = ch
        elif ch in '([{':
            depth += 1
        elif ch in ')]}':
            if not depth:
                return text[:i]
            depth -= 1
        elif not depth:
            if ch in ';,':
                return text[:i]
            if ch == '\n':
                left, right = text[:i].rstrip(), text[i + 1:].lstrip()
                if (left and right and left[-1] not in '=+-*/%&|^!~?:,.<>('
                        and right[0] not in '([.+-*/%&|^?:,<>'
                        and not re.match(r'(?:in|instanceof)\b', right)):
                    return text[:i]
        i += 1
    return text


def executable_js(code, literals):
    executable = list(code)
    for offset, value in literals:
        executable[offset:offset + len(value)] = blank(code[offset:offset + len(value)])
    return ''.join(executable)


STYLE_ASSIGNMENT = re.compile(r'\.style\.([a-zA-Z][\w]*)\s*(?:\+=|=(?!=))\s*')
STYLE_PROPERTY = re.compile(r'\.style\.setProperty\s*\(\s*')
STYLE_OBJECT = re.compile(r'\bObject\s*\.\s*assign\s*\(\s*[^,;]+?\.style\s*,\s*\{')


def cssom_write_count(source, suffix):
    """Count executable write sites (Object.assign is one operation)."""
    if suffix == '.html':
        return sum(cssom_write_count(m[1], '.js') for m in
                   re.finditer(r'<script\b[^>]*>(.*?)</script\s*>', source, re.S | re.I))
    if suffix not in {'.js', '.mjs', '.cjs'}:
        return 0
    code, literals = js_literals(source)
    executable = executable_js(code, literals)
    return sum(len(list(pattern.finditer(executable)))
               for pattern in (STYLE_ASSIGNMENT, STYLE_PROPERTY, STYLE_OBJECT))


def cssom_writes(code, literals):
    # Search executable JS only; quoted examples and regular expressions cannot
    # masquerade as setters. Each literal arm of a conditional is checked.
    executable = executable_js(code, literals)
    writes, definitions = [], set()

    def record(start, expression, prop):
        prop = re.sub(r'[A-Z]', lambda m: '-' + m[0].lower(), prop) if not prop.startswith('--') else prop
        values = [(pos, value) for pos, value in literals if start <= pos < start + len(expression)]
        if prop.startswith('--'):
            definitions.add(prop)
        if not values:
            values = [(start, expression.strip())]
        for pos, value in values:
            writes.append((pos, prop, value, 'CSSOM'))

    for match in STYLE_ASSIGNMENT.finditer(executable):
        if match[1] == 'cssText':
            continue
        expression = js_expression(code[match.end():])
        record(match.end(), expression, match[1])
    for match in STYLE_PROPERTY.finditer(executable):
        arguments = list(js_parts(code[match.end():]))
        if len(arguments) < 2:
            continue
        prop = re.fullmatch(r'''\s*['"]([\w-]+)['"]\s*''', arguments[0][1])
        if prop:
            start, value = arguments[1]
            record(match.end() + start, value, prop[1])
            if len(arguments) > 2 and arguments[2][1].strip().strip('"\'') == 'important':
                pos, name, value, context = writes[-1]
                writes[-1] = (pos, name, value + ' !important', context)
    for match in STYLE_OBJECT.finditer(executable):
        for start, entry in js_parts(code[match.end():]):
            pair = re.match(r'''\s*['"]?([\w-]+)['"]?\s*:\s*''', entry)
            if pair:
                record(match.end() + start + pair.end(), entry[pair.end():], pair[1])
    return writes, definitions


def html_regions(text, offset=0):
    text = re.sub(r'<!--.*?-->', lambda m: blank(m[0]), text, flags=re.S)
    regions = []
    for match in re.finditer(r'<style\b[^>]*>(.*?)</style\s*>', text, re.S | re.I):
        regions.append((offset + match.start(1), match[1], False, 'stylesheet'))
    for match in re.finditer(r'''\bstyle\s*=\s*(["'])(.*?)\1''', text, re.S | re.I):
        # Also accept attribute fragments interpolated into an outer template.
        start = text.rfind('<', 0, match.start())
        selector = normal(text[start:match.start()]) if start >= 0 else 'style attribute'
        regions.append((offset + match.start(2), match[2], True, selector))
    return regions


def extract(source, suffix):
    """Return stylesheet regions, literal CSSOM declarations and runtime names."""
    if suffix == '.css':
        return [(0, source, False, 'stylesheet')], [], set()
    if suffix == '.json':
        # This catalog is executable fixture input: sandbox-runtime loads only
        # contexts.inlineStyles and fixture.markup, not evidence/code quotations.
        data = json.loads(source)
        regions = []
        positions = defaultdict(list)
        for match in re.finditer(r'"(?:\\.|[^"\\])*"', source):
            positions[json.loads(match[0])].append(match.start() + 1)
        for context in data.get('contexts', {}).values():
            for css in context.get('inlineStyles', []):
                regions.append((positions[css][0], css, False, 'catalog stylesheet'))
        for candidate in data.get('candidates', []):
            markup = candidate.get('fixture', {}).get('markup', '')
            if markup:
                for start, css, inline, selector in html_regions(markup):
                    raw_offset = len(json.dumps(markup[:start], ensure_ascii=False)[1:-1])
                    regions.append((positions[markup][0] + raw_offset, css, inline, selector))
        return regions, [], set()
    if suffix == '.py':
        regions = []
        lines = source.splitlines(keepends=True)
        try:
            for token in tokenize.generate_tokens(io.StringIO(source).readline):
                if token.type == tokenize.STRING:
                    offset = sum(map(len, lines[:token.start[0] - 1])) + token.start[1]
                    regions.extend(html_regions(token.string, offset))
        except tokenize.TokenError:
            pass
        return regions, [], set()
    if suffix == '.html':
        regions, writes, names = html_regions(source), [], set()
        for script in re.finditer(r'<script\b[^>]*>(.*?)</script\s*>', source, re.S | re.I):
            nested, assignments, definitions = extract(script[1], '.js')
            regions.extend((start + script.start(1), css, inline, context) for start, css, inline, context in nested)
            writes.extend((start + script.start(1), prop, value, context) for start, prop, value, context in assignments)
            names.update(definitions)
        return regions, writes, names
    code, literals = js_literals(source)
    writes, names = cssom_writes(code, literals)
    regions = []
    style_objects = set(re.findall(r'''\b([\w$]+)\s*=\s*document\.createElement\(\s*["']style["']\s*\)''', code))
    # Definitions set at runtime are real even when their values are computed.
    names.update(re.findall(r'''\bregisterProperty\(\s*\{\s*name\s*:\s*['"](--[\w-]+)['"]''', code))
    for start, value in literals:
        prefix = code[max(0, start - 220):start - 1]
        embedded = html_regions(value, start)
        regions.extend(embedded)
        if embedded:
            continue
        assignment = re.search(r'([\w$.]+)\s*(?:\+=|=)\s*$', prefix)
        target = assignment[1] if assignment else ''
        if target.endswith('.cssText') or re.search(r'''\.setAttribute\(\s*["']style["']\s*,\s*$''', prefix):
            regions.append((start, value, True, target or 'setAttribute(style)'))
            continue
        # A selector such as ic-input::part(base) starts with a property-like
        # colon. Explicit stylesheet sinks must win over that inline heuristic.
        stylesheet = bool(
            re.search(r'\bcss\s*$', prefix)
            or re.search(r'\.(?:insertRule|replaceSync|replace)\(\s*$', prefix)
            or (target and re.search(r'(?:css|styles?)', target, re.I) and '{' in value)
            or (target.endswith('.textContent') and target.rsplit('.', 1)[0] in style_objects)
        )
        if stylesheet:
            regions.append((start, value, False, 'stylesheet'))
            continue
        if target and re.search(r'(?:css|style)', target, re.I) and PROPERTY.match(value.lstrip()):
            regions.append((start, value, True, target))
            continue
    return sorted(set(regions)), writes, names


def declarations(text, offset=0, inline=False, context='stylesheet'):
    """Split CSS at top-level delimiters, preserving strings/functions/locations."""
    text = css_clean(text)
    stack, begin, parens, quote = [], 0, 0, None
    i = 0
    while i <= len(text):
        ch = text[i] if i < len(text) else ';'
        if quote:
            if ch == '\\':
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch in "\"'":
            quote = ch
        elif ch in '([':
            parens += 1
        elif ch in ')]':
            parens = max(0, parens - 1)
        elif parens == 0 and ch in '{};':
            segment = text[begin:i]
            if ch == '{':
                stack.append(normal(segment))
            else:
                match = PROPERTY.match(segment.lstrip())
                if match and (stack or inline):
                    lead = len(segment) - len(segment.lstrip())
                    prop = match[0].rstrip(':').strip()
                    value = segment[lead + match.end():].strip()
                    yield (offset + begin + lead, prop, value, ' / '.join(stack) if stack else context)
                if ch == '}' and stack:
                    stack.pop()
            begin = i + 1
        i += 1


def var_refs(value):
    """Each var's own fallback flag, including vars nested inside fallbacks."""
    for match in re.finditer(r'\bvar\(\s*(--[\w-]+)', value):
        tail = value[match.end():].lstrip()
        if tail.startswith((',', ')')):
            yield match[1], tail.startswith(',')


def without_strings_urls(value):
    return re.sub(r'''"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|url\([^)]*\)''',
                  lambda m: blank(m[0]), value, flags=re.I)


def without_strings_urls_vars(value):
    value = without_strings_urls(value)
    # Mask custom-property identifiers, not their fallbacks.
    return re.sub(r'--[\w-]+', lambda m: blank(m[0]), value)


def source_files(root):
    for base in ('static', 'tests', 'backend', 'scripts'):
        for path in sorted((root / base).rglob('*')):
            if not path.is_file() or 'vendor' in path.relative_to(root).parts:
                continue
            if (path.suffix in SUFFIXES or (base == 'backend' and path.suffix == '.py')
                    or (base == 'tests' and path.name.endswith('_app.py'))
                    or path.relative_to(root).as_posix() == CATALOG_FILE):
                yield path


def inventory(root):
    sources, records, definitions, regions = {}, {}, {}, {}
    for path in source_files(root):
        name = path.relative_to(root).as_posix()
        source = path.read_text(encoding='utf-8')
        sources[name] = source
        chunks, writes, dynamic = extract(source, path.suffix)
        regions[name] = chunks
        records[name] = []
        for start, css, inline, context in chunks:
            for pos, prop, value, selector in declarations(css, 0, inline, context):
                if path.suffix == '.json':
                    pos = len(json.dumps(css[:pos], ensure_ascii=False)[1:-1])
                records[name].append((start + pos, prop, value, selector))
        records[name].extend(writes)
        definitions[name] = {prop for _, prop, _, _ in records[name] if prop.startswith('--')} | dynamic
        for _, css, _, _ in chunks:
            definitions[name].update(re.findall(r'@property\s+(--[\w-]+)', css_clean(css)))

    # Literal imports/HTML/link injection form the same local asset edges as the
    # asset generator. HTML roots allow a component to inherit page definitions;
    # fixture definitions never flow back into production consumers.
    edges = {name: set() for name in sources}
    for name, source in sources.items():
        for m in re.finditer(r'''["'`]([^"'`\s<>]+\.(?:css|[cm]?js|html))(?:\?[^"'`\s<>]*)?["'`]''', source):
            url = m[1]
            if '://' in url:
                continue
            target = (root / url.lstrip('/') if url.startswith('/') else root / Path(name).parent / url).resolve()
            if target.is_relative_to(root.resolve()):
                rel = target.relative_to(root.resolve()).as_posix()
                if rel in sources:
                    edges[name].add(rel)
    closures = {}
    def closure(name):
        if name not in closures:
            seen, pending = set(), [name]
            while pending:
                item = pending.pop()
                if item in seen:
                    continue
                seen.add(item)
                pending.extend(edges[item] - seen)
            closures[name] = seen
        return closures[name]
    available = {name: set().union(*(definitions[item] for item in closure(name))) for name in sources}
    for name in sources:
        if name.endswith('.html') or name.startswith('backend/'):
            for child in closure(name):
                if name.startswith('static/') and child.startswith('static/'):
                    available[child].update(available[name])
    # All product CSS/IC modules share the token foundation contract. Standalone
    # browser fixtures can opt into tokens by loading that file explicitly.
    tokens = definitions.get(TOKEN_FILE, set())
    for name in sources:
        if name.startswith('static/'):
            available[name].update(tokens)

    findings = []
    for name, items in records.items():
        for offset, prop, value, selector in items:
            visual = without_strings_urls_vars(value)
            rules = []
            colors = [m[0].lower() for m in COLOR.finditer(visual)
                      if m[0].startswith('#') or not re.match(r'\s*(?:var\(|from\b)', visual[m.end():])]
            if COLOR_PROPERTY.search(prop) or prop.startswith('--'):
                colors.extend(word for word in re.findall(r'(?<![\w-])[a-z]+(?![\w-])', visual.lower()) if word in NAMED_COLORS)
            rules.extend(('hardcoded-color', color) for color in colors)
            if SPACE_PROPERTY.fullmatch(prop):
                for m in LENGTH.finditer(visual):
                    pixels = float(m[1]) * (16 if m[2].lower() == 'rem' else 1)
                    if abs(pixels / 4 - round(pixels / 4)) > 1e-8:
                        rules.append(('off-grid-spacing', m[0]))
            if re.search(r'!\s*important\b', visual, re.I):
                rules.append(('important', '!important'))
            if prop == 'z-index' and re.fullmatch(r'\+?\d+(?:\s*!\s*important)?', value) and int(re.match(r'\+?\d+', value)[0]) > 10:
                rules.append(('raw-z-index', value))
            if prop.startswith('--ui-'):
                rules.append(('ui-token-override', prop))
            if name == TOKEN_FILE and prop.startswith('--ui-'):
                rules = []
            for var, fallback in var_refs(without_strings_urls(value)):
                if not fallback and var not in available[name]:
                    rules.append(('undefined-var', var))
            for rule, detail in rules:
                findings.append(dict(file=name, line=sources[name].count('\n', 0, offset) + 1,
                                     column=offset - sources[name].rfind('\n', 0, offset),
                                     selector=normal(selector), property=prop, value=normal(value), rule=rule, detail=detail))
    return sources, regions, records, findings


def key(finding):
    return tuple(finding[field] for field in ('file', 'selector', 'property', 'value', 'rule', 'detail'))


def baseline_entries(findings):
    return [dict(zip(('file', 'selector', 'property', 'value', 'rule', 'detail'), identity), count=count)
            for identity, count in sorted(Counter(key(item) for item in findings).items())]


def check(root, rules=None):
    _, _, _, findings = inventory(root)
    path = root / BASELINE
    stock = json.loads(path.read_text(encoding='utf-8')) if path.is_file() else {'entries': []}
    remaining = Counter({key(item): item['count'] for item in stock['entries']})
    failures = []
    for item in findings:
        identity = key(item)
        if remaining[identity] > 0:
            remaining[identity] -= 1
        elif rules is None or item['rule'] in rules:
            hint = ' Use --ui-z-* tokens from static/css/design-tokens.css.' if item['rule'] == 'raw-z-index' else ''
            failures.append(f"{item['file']}:{item['line']}:{item['column']}: {item['rule']}: "
                            f"{item['selector']} {{ {item['property']}: {item['value']} }} ({item['detail']}).{hint}")
    for identity, count in sorted(remaining.items()):
        if count > 0 and (rules is None or identity[4] in rules):
            name, selector, prop, value, rule, detail = identity
            failures.append(f"{BASELINE}: excess-allowance: {count} unused occurrence(s): "
                            f"{name}: {rule}: {selector} {{ {prop}: {value} }} ({detail}). "
                            "Prune this identity/count; retired debt cannot be banked.")
    return failures


def metrics(root):
    sources, regions, records, findings = inventory(root)
    css = {name: text for name, text in sources.items() if Path(name).parent.as_posix() == 'static/css'}
    def size(items):
        return dict(files=len(items), bytes=sum(len(t.encode()) for t in items.values()), lines=sum(t.count('\n') for t in items.values()))
    css_lines = set()
    for name, chunks in regions.items():
        if name.startswith('static/js/infinite-canvas-ui/'):
            for offset, text, inline, _ in chunks:
                if not inline:
                    css_lines.update((name, sources[name].count('\n', 0, offset + line.start()) + 1)
                                     for line in re.finditer(r'[^\n]+', text) if line[0].strip())
    inline = Counter()
    classes, part, native = Counter(), 0, 0
    for name, source in sources.items():
        if not name.startswith('static/'):
            continue
        if name == CATALOG_FILE:
            source = '\n'.join(candidate.get('fixture', {}).get('markup', '')
                               for candidate in json.loads(source).get('candidates', []))
        inline['attributes'] += len(re.findall(r'''\bstyle\s*=\s*["']''', source))
        inline['cssom_writes'] += cssom_write_count(source, Path(name).suffix)
        native += len(re.findall(r'<button\b', source, re.I))
        for _, text, is_inline, _ in regions[name]:
            if not is_inline:
                clean = css_clean(text)
                for selector in re.findall(r'([^{};]+)\{', clean):
                    part += len(re.findall(r'::part\(', selector))
                    classes.update(re.findall(r'(?<![\w-])\.([a-zA-Z_][\w-]*)', selector))
    groups = Counter(item['rule'] for item in findings)
    def scope(name):
        for label, prefix in [('css', 'static/css/'), ('ic', 'static/js/infinite-canvas-ui/'),
                              ('catalog_snapshot', CATALOG_FILE), ('tests', 'tests/'),
                              ('scripts', 'scripts/'), ('other_static', 'static/'), ('backend', 'backend/')]:
            if name.startswith(prefix):
                return label
        raise ValueError(f"Unbucketed style source: {name}")
    by_scope = {label: dict(Counter(f['rule'] for f in findings if scope(f['file']) == label))
                for label in ('css', 'ic', 'catalog_snapshot', 'tests', 'scripts', 'other_static', 'backend')}
    literal_z = Counter()
    for name, items in records.items():
        for _, prop, value, _ in items:
            if prop == 'z-index' and re.fullmatch(r'[-+]?\d+(?:\s*!\s*important)?', value):
                literal_z['all'] += 1
                literal_z['above_10'] += int(re.match(r'[-+]?\d+', value)[0]) > 10
    asset_targets = ('static/css/account-ui.css', 'static/music-create-prototype.html',
                     'static/css/music-create-prototype.css', 'static/js/music-create-prototype.js',
                     'static/vendor/js/tailwindcss-cdn.js', 'static/js/infinite-canvas-ui/empty-states.js')
    return dict(css_total=size(css), css_non_token=size({k:v for k,v in css.items() if k != TOKEN_FILE}),
                tokens=size({k:v for k,v in css.items() if k == TOKEN_FILE}), ic_css_lines=len(css_lines),
                findings=dict(groups), by_scope=by_scope, inline_style=dict(inline),
                literal_z_index=dict(literal_z),
                audited_assets={name: (root / name).stat().st_size if (root / name).is_file() else 0 for name in asset_targets},
                duplicate_classes=dict(names=sum(v > 1 for v in classes.values()), excess_occurrences=sum(v - 1 for v in classes.values() if v > 1)),
                part_selectors=part, native_button_tags=native,
                undefined_references=[f for f in findings if f['rule'] == 'undefined-var'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--metrics', action='store_true')
    args = parser.parse_args()
    if args.metrics:
        print(json.dumps(metrics(args.root.resolve()), ensure_ascii=False, indent=2))
    else:
        errors = check(args.root.resolve())
        print('\n'.join(errors) if errors else 'Style contracts passed.')
        raise SystemExit(bool(errors))

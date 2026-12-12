#!/usr/bin/env python3
"""Enforce repository architecture, design-token, terminology, version, and doc contracts."""

from __future__ import annotations

import datetime
import importlib.util
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

RAW_Z_INDEX_BASELINE: dict[str, int] = {
    "static/css/canvas-list.css": 1,
    "static/css/smart-canvas.css": 25,
    "static/css/studio-entry-motion.css": 1,
    "static/css/ui-component-library.css": 4,
}

FORBIDDEN_LEGACY_DOC_SURFACES = (
    "docs/map",
    "docs/handoffs",
    "docs/governance",
    "docs/reference",
    "docs/specifications",
    "docs/design-system",
    "docs/active/infinite-canvas-ui-tasks",
    "docs/roadmap.md",
    "docs/project-structure.md",
    "docs/evidence",
)

BANNED_SMART_CANVAS_ZH_TERMS = (
    "智能分组",
    "循环节点",
    "画布框",
)

REQUIRED_SMART_CANVAS_ZH_TERMS = {
    "smart.group": "编组",
    "smart.smartGroup": "编组",
    "smart.frame": "分区",
    "smart.frameDefault": "分区",
}

MARKDOWN_LINK_RE = re.compile(r"(?<!!)\[[^\]]+\]\(([^)]+)\)")
VERSION_RE = re.compile(r"^(\d{4})\.(\d{2})\.(\d{2})\.([1-9]\d*)$")
ADR_FILENAME_RE = re.compile(r"^(\d{4})-[a-z0-9-]+\.md$")
ADR_STATUS_RE = re.compile(r"(?im)^-\s*(?:status|状态)\s*[:：]\s*\S+")
RAW_Z_INDEX_RE = re.compile(r"z-index\s*:\s*(-?\d+)")


def _load_script_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load module {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check_release_version(root: Path = ROOT) -> list[str]:
    failures: list[str] = []
    version_file = root / "VERSION"
    notes_file = root / "static/update-notes.json"
    if not version_file.is_file():
        return ["missing root VERSION file"]
    current = version_file.read_text(encoding="utf-8").strip()
    match = VERSION_RE.fullmatch(current)
    if not match:
        failures.append(f"invalid VERSION format (expected YYYY.MM.DD.N): {current!r}")
    else:
        try:
            datetime.date(int(match.group(1)), int(match.group(2)), int(match.group(3)))
        except ValueError as exc:
            failures.append(f"invalid calendar date in VERSION {current!r}: {exc}")
    if not notes_file.is_file():
        failures.append("missing static/update-notes.json")
    else:
        try:
            notes = json.loads(notes_file.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            failures.append(f"invalid JSON in static/update-notes.json: {exc}")
        else:
            if notes.get("version") != current:
                failures.append(
                    f"VERSION ({current!r}) != static/update-notes.json version ({notes.get('version')!r})"
                )
    return failures


def check_ui_adapter_boundary(root: Path = ROOT) -> list[str]:
    script = root / "scripts/audit_infinite_canvas_ui_boundary.py"
    if not script.is_file():
        return ["missing scripts/audit_infinite_canvas_ui_boundary.py"]
    module = _load_script_module("audit_infinite_canvas_ui_boundary", script)
    report = module.audit_boundary()
    usages = report.get("directVendorUsages", [])
    return [
        f"direct Web Awesome token outside UI adapter: {item['file']}:{item['line']} ({item['token']})"
        for item in usages
    ]


def check_layout_constants_sync(root: Path = ROOT) -> list[str]:
    script = root / "scripts/sync_smart_canvas_layout_constants.py"
    if not script.is_file():
        return ["missing scripts/sync_smart_canvas_layout_constants.py"]
    module = _load_script_module("sync_smart_canvas_layout_constants", script)
    try:
        ok = module.sync(check=True)
    except Exception as exc:
        return [f"smart canvas layout constants check failed: {exc}"]
    if not ok:
        return [
            "static/js/smart-canvas/node-geometry.js is out of sync with layout-constants.json; "
            "run python3 scripts/sync_smart_canvas_layout_constants.py"
        ]
    return []


def check_raw_z_index_ratchet(root: Path = ROOT) -> list[str]:
    failures: list[str] = []
    css_root = root / "static/css"
    if not css_root.is_dir():
        return failures
    for path in sorted(css_root.rglob("*.css")):
        if path.name in {"design-tokens.css", "webawesome-engine.css"}:
            continue
        rel = path.relative_to(root).as_posix()
        text = re.sub(r"/\*.*?\*/", "", path.read_text(encoding="utf-8", errors="replace"), flags=re.S)
        raw_values = [int(value) for value in RAW_Z_INDEX_RE.findall(text) if int(value) > 10]
        limit = RAW_Z_INDEX_BASELINE.get(rel, 0)
        if len(raw_values) > limit:
            failures.append(
                f"raw z-index > 10 ratchet exceeded in {rel}: found {len(raw_values)} (max {limit}); "
                "use --ui-layer-* tokens from static/css/design-tokens.css"
            )
    return failures


def check_architecture_boundaries(root: Path = ROOT) -> list[str]:
    failures: list[str] = []
    root_py = sorted(p.name for p in root.glob("*.py"))
    if root_py:
        failures.append(f"Python runtime files must live under backend/ or scripts/, not repo root: {root_py}")
    if (root / "workflows").exists():
        failures.append("root workflows/ directory is retired; keep bundled workflows under resources/workflows/")
    tools_dir = root / "tools"
    if tools_dir.is_dir():
        tool_entries = {p.name for p in tools_dir.iterdir() if p.name != ".DS_Store"}
        if tool_entries != {"reroll-mcp"}:
            failures.append(f"unexpected entries under tools/ (only reroll-mcp is supported): {sorted(tool_entries)}")
    main_py = root / "backend/main.py"
    if main_py.is_file():
        server = main_py.read_text(encoding="utf-8")
        for legacy in (
            'app.mount("/output"',
            '"/api/storage-settings"',
            '"/api/asset-library',
            '"/api/local-assets',
            '"/api/shared-folders',
            "STORAGE_SETTINGS_FILE",
            "ASSET_LIBRARY_PATH",
            "_retarget_storage_dirs_for_assets",
        ):
            if legacy in server:
                failures.append(f"retired legacy storage surface reintroduced in backend/main.py: {legacy}")
    for retired_static in (
        "static/asset-manager.html",
        "static/js/asset-manager.js",
        "static/css/asset-manager.css",
    ):
        if (root / retired_static).exists():
            failures.append(f"retired asset-manager file reintroduced: {retired_static}")
    index_html = root / "static/index.html"
    if index_html.is_file() and "ui-component-library-entry" in index_html.read_text(encoding="utf-8"):
        failures.append("ui-component-library must stay a direct admin route, not linked from static/index.html")
    launcher_py = root / "backend/launcher.py"
    if launcher_py.is_file():
        launcher = launcher_py.read_text(encoding="utf-8")
        if 'or "0.0.0.0"' not in launcher:
            failures.append("backend/launcher.py must default INFINITE_CANVAS_HOST to 0.0.0.0 (LAN access by default)")
    return failures


def check_smart_canvas_terminology(root: Path = ROOT) -> list[str]:
    failures: list[str] = []
    i18n_file = root / "static/js/i18n/smart-canvas.js"
    if not i18n_file.is_file():
        return failures
    source = i18n_file.read_text(encoding="utf-8")
    for key, expected in REQUIRED_SMART_CANVAS_ZH_TERMS.items():
        match = re.search(rf'"{re.escape(key)}":\s*\{{\s*zh:\s*"([^"]*)"', source)
        if not match or match.group(1) != expected:
            actual = match.group(1) if match else "<missing>"
            failures.append(f"canonical UI term drift for {key}: expected {expected!r}, got {actual!r}")
    for m in re.finditer(r'"([^"]+)":\s*\{\s*zh:\s*"([^"]*)"', source):
        key, zh_val = m.groups()
        for banned in BANNED_SMART_CANVAS_ZH_TERMS:
            if banned in zh_val:
                failures.append(f"disallowed UI synonym {banned!r} in {i18n_file.relative_to(root)} key {key!r}")
    return failures


def check_adr_integrity(root: Path = ROOT) -> list[str]:
    failures: list[str] = []
    adr_dir = root / "docs/adr"
    if not adr_dir.is_dir():
        return failures
    seen_numbers: dict[str, list[str]] = {}
    for path in sorted(adr_dir.glob("*.md")):
        if path.name == "README.md":
            continue
        match = ADR_FILENAME_RE.fullmatch(path.name)
        if not match:
            failures.append(f"ADR filename must match NNNN-kebab-case.md: docs/adr/{path.name}")
            continue
        seen_numbers.setdefault(match.group(1), []).append(path.name)
        text = path.read_text(encoding="utf-8")
        if not ADR_STATUS_RE.search(text):
            failures.append(f"ADR missing '- Status:' header: docs/adr/{path.name}")
    for number, names in sorted(seen_numbers.items()):
        if len(names) > 1:
            failures.append(f"duplicate ADR number {number}: {', '.join(names)}")
    return failures


def check_markdown_links_and_surfaces(root: Path = ROOT) -> list[str]:
    failures: list[str] = []
    for rel in FORBIDDEN_LEGACY_DOC_SURFACES:
        if (root / rel).exists():
            failures.append(f"forbidden legacy documentation surface exists: {rel}")

    completed = subprocess.run(
        ["git", "ls-files", "-z", "*.md"],
        cwd=root,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    if completed.returncode == 0:
        md_files = [
            root / item.decode("utf-8")
            for item in completed.stdout.split(b"\0")
            if item and not item.decode("utf-8").startswith("static/vendor/")
        ]
    else:
        md_files = [
            p for p in sorted(root.rglob("*.md"))
            if ".git" not in p.parts and "node_modules" not in p.parts and not p.relative_to(root).as_posix().startswith("static/vendor/")
        ]

    for doc in md_files:
        if not doc.is_file():
            continue
        text = re.sub(r"```.*?```", "", doc.read_text(encoding="utf-8", errors="replace"), flags=re.S)
        for match in MARKDOWN_LINK_RE.finditer(text):
            raw = match.group(1).strip().split("#", 1)[0].strip()
            if not raw or raw.startswith("#") or "://" in raw or raw.startswith("mailto:"):
                continue
            target = (doc.parent / raw).resolve()
            if not target.exists():
                failures.append(f"broken relative markdown link: {doc.relative_to(root).as_posix()} -> {match.group(1)}")
    return failures


def run_all_checks(root: Path = ROOT) -> list[str]:
    checks = (
        check_release_version,
        check_ui_adapter_boundary,
        check_layout_constants_sync,
        check_raw_z_index_ratchet,
        check_architecture_boundaries,
        check_smart_canvas_terminology,
        check_adr_integrity,
        check_markdown_links_and_surfaces,
    )
    failures: list[str] = []
    for fn in checks:
        failures.extend(fn(root))
    return failures


def main() -> int:
    failures = run_all_checks(ROOT)
    if failures:
        print("Repository contract lint failed:", file=sys.stderr)
        for item in failures:
            print(f"- {item}", file=sys.stderr)
        return 1
    print("Repository contract lint passed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

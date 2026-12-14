"""Validate a release pair and derive native versions from YYYY.MM.DD.N."""

import argparse
import datetime
import json
import re
import subprocess
from pathlib import Path
from zoneinfo import ZoneInfo


def version(value):
    match = re.fullmatch(r"(\d{4})\.(\d{2})\.(\d{2})\.([1-9]\d?)", value, re.ASCII)
    if not match or not 2000 <= int(match[1]) <= 2255:
        raise ValueError("invalid release version (expected YYYY.MM.DD.N, year 2000-2255, N 1-99)")
    parts = tuple(map(int, match.groups()))
    try:
        datetime.date(*parts[:3])
    except ValueError as error:
        raise ValueError(f"invalid release version date: {value}") from error
    return parts


def release_sequence(value):
    year, month, day, seq = version(value)
    return year * 1_000_000 + month * 10_000 + day * 100 + seq


def semver_mapped(value):
    year, month, day, seq = version(value)
    return f"{year - 2000}.{month}.{day * 100 + seq}"


def mac_bundle_version(value):
    year, month, day, seq = version(value)
    return f"{year}.{month * 100 + day}.{seq}"


def read_version(root):
    value = (root / "VERSION").read_text(encoding="utf-8").removesuffix("\n")
    version(value)
    return value


def validate_release(root):
    current = read_version(root)
    notes = json.loads((root / "static/update-notes.json").read_text(encoding="utf-8"))
    if notes.get("version") != current:
        raise ValueError("VERSION/update-notes mismatch")
    return current


def verify(root, base):
    current = validate_release(root)
    if not base or set(base) == {"0"}:
        raise ValueError("previous main identity is required")
    previous = subprocess.check_output(
        ["git", "show", f"{base}:VERSION"], cwd=root, text=True
    ).removesuffix("\n")
    if version(current) <= version(previous):
        raise ValueError("candidate version must exceed previous main")


def next_version(current, now=None):
    """Compute the next strictly increasing Asia/Shanghai YYYY.MM.DD.N version."""
    year, month, day, seq = version(current)
    zone = ZoneInfo("Asia/Shanghai")
    now = now or datetime.datetime.now(zone)
    today = (now.astimezone(zone) if now.tzinfo else now).date()
    if today > datetime.date(year, month, day):
        candidate = f"{today:%Y.%m.%d}.1"
    else:
        candidate = f"{year:04d}.{month:02d}.{day:02d}.{seq + 1}"
    version(candidate)
    return candidate


def prepare(root, value):
    """Explicit pre-commit generation; never called by snapshot verification."""
    if version(value) <= version(read_version(root)):
        raise ValueError("prepared version must increase")
    notes_path = root / "static/update-notes.json"
    notes = json.loads(notes_path.read_text(encoding="utf-8"))
    notes["version"] = value
    notes["updated_at"] = datetime.datetime.now(ZoneInfo("Asia/Shanghai")).isoformat(timespec="seconds")
    (root / "VERSION").write_text(value + "\n", encoding="utf-8")
    notes_path.write_text(json.dumps(notes, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return value


def prepare_next(root, now=None):
    """Advance VERSION and static/update-notes.json to the next valid release version."""
    return prepare(root, next_version(read_version(root), now=now))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument("--base")
    action.add_argument("--check", action="store_true", help="Validate the release pair and print VERSION")
    action.add_argument("--prepare", metavar="YYYY.MM.DD.N")
    action.add_argument("--next", action="store_true")
    args = parser.parse_args()
    try:
        if args.next:
            print(prepare_next(Path.cwd()))
        elif args.prepare is not None:
            print(prepare(Path.cwd(), args.prepare))
        elif args.check:
            print(validate_release(Path.cwd()))
        else:
            verify(Path.cwd(), args.base)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.error(str(error))

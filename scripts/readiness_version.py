"""Validate the release pair against an explicitly identified previous main."""
import argparse
import datetime
import json
import re
import subprocess
from zoneinfo import ZoneInfo
from pathlib import Path


def version(value):
    match = re.fullmatch(r"(\d{4})\.(\d{2})\.(\d{2})\.([1-9]\d*)", value.strip())
    if not match:
        raise ValueError("invalid release version")
    parts = tuple(map(int, match.groups()))
    datetime.date(*parts[:3])
    return parts


def verify(root, base):
    current = (root / 'VERSION').read_text().strip()
    if json.loads((root / 'static/update-notes.json').read_text())['version'] != current:
        raise ValueError('VERSION/update-notes mismatch')
    if not base or set(base) == {'0'}:
        raise ValueError('previous main identity is required')
    previous = subprocess.check_output(['git', 'show', f'{base}:VERSION'], cwd=root, text=True).strip()
    if version(current) <= version(previous):
        raise ValueError('candidate version must exceed previous main')


def next_version(current, now=None):
    """Compute the next strictly increasing Asia/Shanghai YYYY.MM.DD.N version."""
    parts = version(current)
    today = (now or datetime.datetime.now(ZoneInfo('Asia/Shanghai'))).date()
    today_parts = (today.year, today.month, today.day)
    if today_parts > parts[:3]:
        return f"{today.year:04d}.{today.month:02d}.{today.day:02d}.1"
    return f"{parts[0]:04d}.{parts[1]:02d}.{parts[2]:02d}.{parts[3] + 1}"


def prepare(root, value):
    """Explicit pre-commit generation; never called by snapshot verification."""
    if version(value) <= version((root / 'VERSION').read_text()):
        raise ValueError('prepared version must increase')
    notes_path = root / 'static/update-notes.json'
    notes = json.loads(notes_path.read_text())
    notes['version'] = value
    notes['updated_at'] = datetime.datetime.now(ZoneInfo('Asia/Shanghai')).isoformat(timespec='seconds')
    (root / 'VERSION').write_text(value + '\n')
    notes_path.write_text(json.dumps(notes, ensure_ascii=False, indent=2) + '\n')
    return value


def prepare_next(root, now=None):
    """Advance VERSION and static/update-notes.json to the next valid release version."""
    current = (root / 'VERSION').read_text().strip()
    return prepare(root, next_version(current, now=now))


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--base')
    action.add_argument('--prepare', metavar='YYYY.MM.DD.N')
    action.add_argument('--next', action='store_true')
    args = parser.parse_args()
    if args.next:
        print(prepare_next(Path.cwd()))
    elif args.prepare:
        print(prepare(Path.cwd(), args.prepare))
    else:
        verify(Path.cwd(), args.base)

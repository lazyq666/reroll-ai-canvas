"""Build and check portable desktop project files, without the native shell or Python."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import unicodedata
import zlib
from contextlib import contextmanager
from pathlib import Path

import build_desktop_backend as backend
from readiness_version import read_version, release_sequence


PRODUCT = "reroll-desktop"
MAX_APP_TREE_BYTES = 2 * 1024 * 1024
MAX_APP_BUNDLE_BYTES = 64 * 1024 * 1024
MAX_UNPACKED_APP_BYTES = 128 * 1024 * 1024
DIGEST = re.compile(r"[0-9a-f]{64}")
OMITTED_TOOL_DIRS = {"build", "dist", "tests"}
IS_WINDOWS = os.name == "nt"


def tree_name(value: str) -> str:
    return f"Reroll_{value}_app-tree.json"


def full_name(value: str) -> str:
    return f"Reroll_{value}_app-bundle.tar.gz"


def delta_name(previous: str, value: str) -> str:
    return f"Reroll_{previous}_to_{value}_app-delta.tar.gz"


def canonical_json_bytes(data) -> bytes:
    # Match app-overlay.mjs, including ASCII escapes and Unicode code point order.
    # The LF terminates a tree file, never the files array used for its digest.
    return json.dumps(data, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")


def compute_tree_sha256(files: list[dict]) -> str:
    ordered = sorted(files, key=lambda entry: entry["path"])
    return hashlib.sha256(canonical_json_bytes(ordered)).hexdigest()


def regular_file(path: Path, limit: int) -> os.stat_result:
    info = path.lstat()
    if backend.is_link(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError(f"Expected an unlinked regular file: {path}")
    if info.st_size > limit:
        raise ValueError(f"File exceeds byte limit: {path}")
    return info


@contextmanager
def _open_asset(path: Path, limit: int):
    backend.physical_path(path.parent)
    before = regular_file(path, limit)
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(path, flags), "rb") as stream:
        opened = os.fstat(stream.fileno())
        if not os.path.samestat(opened, before) or opened.st_nlink != 1 or opened.st_size != before.st_size:
            raise ValueError(f"Asset replaced while opening: {path}")
        yield stream, opened.st_size
        after = os.fstat(stream.fileno())
        if after.st_size != opened.st_size or after.st_mtime_ns != opened.st_mtime_ns or after.st_nlink != 1:
            raise ValueError(f"Asset changed while reading: {path}")


def read_asset(path: Path, limit: int) -> bytes:
    with _open_asset(path, limit) as (stream, size):
        data = stream.read(size + 1)
        if len(data) != size:
            raise ValueError(f"Asset size changed: {path}")
        return data


def _check_path(name: str, paths: dict, *, directory: bool = False) -> None:
    if (not isinstance(name, str) or not name or re.search(r'[\x00-\x1f\x7f-\x9f\\:*?"<>|\ud800-\udfff]', name)):
        raise ValueError(f"Invalid app path: {name!r}")
    parts = name.split("/")
    if len(parts) > 64 or len(name.encode("utf-8")) > 4096:
        raise ValueError(f"App path too long: {name!r}")
    for index, part in enumerate(parts):
        if (not part or part.endswith((".", " ")) or backend.excluded(Path(part))
                or part.lower() == ".reroll-desktop-compat.json"
                or re.fullmatch(r"(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?", part, re.I)):
            raise ValueError(f"Unsafe app path: {name!r}")
        prefix = "/".join(parts[:index + 1])
        key = unicodedata.normalize("NFC", prefix).casefold()
        is_dir = directory or index < len(parts) - 1
        if key in paths and (not is_dir or paths[key] != (prefix, True)):
            raise ValueError(f"Duplicate or conflicting app path: {name!r}")
        paths[key] = (prefix, is_dir)
    if not directory and not (
        name in backend.PROJECT_FILES or (parts[0] in backend.PROJECT_DIRS and len(parts) > 1)
        or (name.startswith(backend.OPTIONAL_TOOLS + "/") and parts[2] not in OMITTED_TOOL_DIRS)
    ):
        raise ValueError(f"Unexpected project file: {name}")


def _tree(value: str, files: list[dict]) -> dict:
    if not isinstance(value, str) or not isinstance(files, list):
        raise ValueError("Invalid app tree version or files")
    sequence = release_sequence(value)
    paths = {}
    total = 0
    previous = ""
    for entry in files:
        if (not isinstance(entry, dict) or set(entry) != {"path", "size", "mode", "sha256"}
                or entry["mode"] not in ("0644", "0755") or type(entry["size"]) is not int
                or not 0 <= entry["size"] <= MAX_APP_BUNDLE_BYTES
                or not isinstance(entry["sha256"], str) or not DIGEST.fullmatch(entry["sha256"])):
            raise ValueError("Invalid app tree entry")
        name = entry["path"]
        _check_path(name, paths)
        if name <= previous:
            raise ValueError("Expected sorted app paths")
        previous = name
        total += entry["size"]
        if total > MAX_UNPACKED_APP_BYTES:
            raise ValueError("Unpacked app exceeds byte limit")
        if name == "VERSION" and (entry["size"], entry["sha256"]) not in {
            (len(data), hashlib.sha256(data).hexdigest())
            for data in (value.encode() + ending for ending in (b"", b"\n", b"\r\n"))
        }:
            raise ValueError("VERSION file does not match app tree version")
    if not set(backend.PROJECT_FILES).issubset(entry["path"] for entry in files):
        raise ValueError("Missing required project files")
    tree = {
        "schema_version": 1, "product": PRODUCT, "version": value, "release_sequence": sequence,
        "tree_sha256": compute_tree_sha256(files), "file_count": len(files), "unpacked_bytes": total, "files": files,
    }
    if len(canonical_json_bytes(tree)) + 1 > MAX_APP_TREE_BYTES:
        raise ValueError("App tree exceeds byte limit")
    return tree


def load_tree(path: Path, version: str | None = None) -> dict:
    raw = read_asset(path, MAX_APP_TREE_BYTES)
    tree = json.loads(raw.decode("utf-8"))
    if not isinstance(tree, dict) or (version is not None and tree.get("version") != version):
        raise ValueError("Unexpected app tree version")
    expected = _tree(tree.get("version"), tree.get("files"))
    if raw != canonical_json_bytes(expected) + b"\n":
        raise ValueError("Noncanonical or inconsistent app tree")
    return expected


def _windows_modes(root: Path) -> dict:
    # NTFS checkouts lack the Git executable bit. Keep the POSIX release digest
    # on Windows without hard-coding a second list of executable entry points.
    if not (root / ".git").exists():
        return {}
    index = subprocess.check_output(
        ["git", "ls-files", "--stage", "-z", "--", *backend.PROJECT_FILES,
         *backend.PROJECT_DIRS, backend.OPTIONAL_TOOLS], cwd=root,
    )
    return {line.split(b"\t", 1)[1].decode("utf-8"): "0755"
            for line in index.split(b"\0") if line.startswith(b"100755 ")}


def _check_inputs(root: Path) -> None:
    """Check size and link counts before copy_project can read or flatten a linked file."""
    backend.physical_path(root / "tools")
    tools = root / backend.OPTIONAL_TOOLS
    pending = [root / name for name in (*backend.PROJECT_FILES, *backend.PROJECT_DIRS)]
    if os.path.lexists(tools):
        pending.append(tools)
    total = 0
    while pending:
        path = pending.pop()
        info = path.lstat()
        if backend.is_link(info):
            raise ValueError(f"Linked app source: {path}")
        if stat.S_ISDIR(info.st_mode):
            pending.extend(child for child in path.iterdir() if not backend.excluded(child)
                           and not (path == tools and child.name in OMITTED_TOOL_DIRS))
        else:
            total += regular_file(path, MAX_APP_BUNDLE_BYTES).st_size
            if total > MAX_UNPACKED_APP_BYTES:
                raise ValueError("Unpacked app exceeds byte limit")


@contextmanager
def project_snapshot(root: Path, *, expected_tree: dict | None = None):
    """Let the backend builder alone select files, then hash the exact staged bytes."""
    root = backend.physical_path(root)
    _check_inputs(root)
    with tempfile.TemporaryDirectory(prefix="reroll-project-") as directory:
        project = Path(directory).resolve()
        backend.copy_project(root, project)
        modes = {}
        if IS_WINDOWS:
            modes = (_windows_modes(root) if expected_tree is None else
                     {entry["path"]: entry["mode"] for entry in expected_tree["files"]})
        files = []
        for path in project.rglob("*"):
            if path.is_dir():
                continue
            name = path.relative_to(project).as_posix()
            info = regular_file(path, MAX_APP_BUNDLE_BYTES)
            # On Windows, _wstat synthesizes 0o111 for .bat/.cmd/.exe files; only Git/manifest modes apply there.
            mode = modes.get(name, "0644") if IS_WINDOWS else ("0755" if info.st_mode & 0o111 else "0644")
            files.append({"path": name, "size": info.st_size, "mode": mode, "sha256": backend.sha256_file(path)})
        files.sort(key=lambda entry: entry["path"])
        yield project, _tree(read_version(project), files)


def _write_tree(output: Path, tree: dict) -> None:
    output = backend.physical_path(output)
    output.mkdir(parents=True, exist_ok=True)
    path = output / tree_name(tree["version"])
    if os.path.lexists(path):
        if load_tree(path) != tree:
            raise ValueError(f"Stale app tree: {path}")
    else:
        with path.open("xb") as stream:
            stream.write(canonical_json_bytes(tree) + b"\n")


def build_tree(root: Path, output: Path | None = None, *, expected_tree: dict | None = None) -> dict:
    with project_snapshot(root, expected_tree=expected_tree) as (_, tree):
        if output is not None:
            _write_tree(output, tree)
        return tree


def asset_record(path: Path, limit: int) -> dict:
    with _open_asset(path, limit) as (stream, size):
        if not size:
            raise ValueError(f"Empty asset: {path}")
        return {"name": path.name, "size": size, "sha256": hashlib.file_digest(stream, "sha256").hexdigest()}


def difference(tree: dict, base: dict) -> tuple[list[dict], dict]:
    if base["release_sequence"] >= tree["release_sequence"]:
        raise ValueError("Expected an older app tree for the delta")
    previous = {entry["path"]: entry for entry in base["files"]}
    changed = [entry for entry in tree["files"] if previous.pop(entry["path"], None) != entry]
    return changed, {
        "base_version": base["version"], "base_release_sequence": base["release_sequence"],
        "base_tree_sha256": base["tree_sha256"], "changed_count": len(changed), "deleted_count": len(previous),
    }


def _write_archive(project: Path, path: Path, files: list[dict]) -> dict:
    # Never import timestamps, owners, extended attributes or links from the host.
    with tempfile.TemporaryDirectory(dir=path.parent) as stage:
        temp = Path(stage) / path.name
        with temp.open("xb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0,
                                                   compresslevel=9) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as archive:
                for entry in files:
                    member = tarfile.TarInfo(entry["path"])
                    # A truncated ustar fallback can end in a dot, space or
                    # slash. Use a safe ASCII name and keep the full PAX path.
                    if len(member.name) > 100 or not member.name.isascii():
                        member.pax_headers["path"] = member.name
                        member.name = "pax-" + hashlib.sha256(member.name.encode("utf-8")).hexdigest()
                    member.mode = int(entry["mode"], 8)
                    member.size = entry["size"]
                    member.uid = member.gid = member.mtime = 0
                    with (project / entry["path"]).open("rb") as source:
                        archive.addfile(member, source)
        record = asset_record(temp, MAX_APP_BUNDLE_BYTES)
        if os.path.lexists(path):
            regular_file(path, MAX_APP_BUNDLE_BYTES)
        temp.replace(path)
    return record


def build_full(root: Path, output: Path) -> dict:
    with project_snapshot(root) as (project, tree):
        _write_tree(output, tree)
        return _write_archive(project, output / full_name(tree["version"]), tree["files"])


def build_delta(root: Path, output: Path, base_tree: Path, base_version: str | None = None) -> dict:
    base = load_tree(base_tree, base_version)
    with project_snapshot(root) as (project, tree):
        files, metadata = difference(tree, base)
        _write_tree(output, tree)
        path = output / delta_name(base["version"], tree["version"])
        return {**metadata, **_write_archive(project, path, files)}


def verify_bundle(path: Path, tree: dict, *, base: dict | None = None, changed_count: int | None = None) -> None:
    """Verify files without extracting paths. A signed delta can be checked without the old checkout."""
    files = tree["files"] if base is None else difference(tree, base)[0]
    expected = {entry["path"]: entry for entry in files}
    # Bound the decompressed tar itself as well as the sum of its payloads.
    # Allow header, padding, optional extended path headers and end records.
    overhead = min(32 * 1024 * 1024, len(files) * 2048 + MAX_APP_TREE_BYTES + tarfile.RECORDSIZE)
    limit = sum(entry["size"] for entry in files) + overhead
    paths, directories = {}, set()
    try:
        with _open_asset(path, MAX_APP_BUNDLE_BYTES) as (raw, _), gzip.GzipFile(fileobj=raw, mode="rb") as compressed:
            data = compressed.read(limit + 1)
        if len(data) > limit or len(data) % tarfile.BLOCKSIZE:
            raise ValueError("Invalid or oversized app archive")
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
            for member in archive:
                name = member.name
                if (member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE)
                        or member.mode not in (0o644, 0o755)
                        or member.linkname or member.sparse is not None or set(member.pax_headers) - {"path"}):
                    raise ValueError(f"Unsupported app archive entry: {name}")
                _check_path(name, paths, directory=member.isdir())
                if member.isdir():
                    if member.size or name in directories or not any(f["path"].startswith(name + "/") for f in files):
                        raise ValueError(f"Unexpected app directory: {name}")
                    directories.add(name)
                    continue
                entry = expected.pop(name, None)
                if not entry or member.mode != int(entry["mode"], 8) or member.size != entry["size"]:
                    raise ValueError(f"Unexpected app file or metadata: {name}")
                content = memoryview(data)[member.offset_data:member.offset_data + member.size]
                if len(content) != member.size or hashlib.sha256(content).hexdigest() != entry["sha256"]:
                    raise ValueError(f"App file digest mismatch: {name}")
                if any(memoryview(data)[member.offset_data + member.size:archive.offset]):
                    raise ValueError(f"Invalid app file padding: {name}")
            tail = memoryview(data)[archive.offset:]
            if not 2 * tarfile.BLOCKSIZE <= len(tail) <= 2 * tarfile.BLOCKSIZE + 65536 or any(tail):
                raise ValueError("Invalid trailing app archive data")
    except (tarfile.TarError, EOFError, gzip.BadGzipFile, zlib.error) as error:
        raise ValueError(f"Invalid compressed app archive: {path}") from error
    if expected and (changed_count is None or base is not None):
        raise ValueError("App archive is missing files")
    if changed_count is not None and len(files) - len(expected) != changed_count:
        raise ValueError("Delta file count mismatch")


def previous_release(pages: list, value: str) -> dict | None:
    """Pick by release sequence before inspecting assets. Never skip an intervening release."""
    upper = release_sequence(value)
    selected = None
    highest = 0
    for page in pages:
        for release in page:
            tag = release.get("tag_name")
            if (release.get("draft") is not False or release.get("prerelease") is not False
                    or not isinstance(tag, str) or not tag.startswith("desktop-v")):
                continue
            try:
                sequence = release_sequence(tag.removeprefix("desktop-v"))
            except ValueError:
                continue
            if highest < sequence < upper:
                highest, selected = sequence, release
    return selected


def fetch_base_tree(pages: list, value: str, repository: str, output: Path) -> bool:
    """Download only the adjacent release's tree via the repository asset API."""
    backend.physical_path(output.parent)
    if os.path.lexists(output):
        raise ValueError(f"Refusing to reuse a previous tree: {output}")
    release = previous_release(pages, value)
    if not release:
        return False
    previous = release["tag_name"].removeprefix("desktop-v")
    matches = [asset for asset in release.get("assets", []) if asset.get("name") == tree_name(previous)]
    if len(matches) != 1:
        return False
    asset = matches[0]
    if (asset.get("state") != "uploaded" or type(asset.get("id")) is not int or asset["id"] <= 0
            or type(asset.get("size")) is not int or not 0 < asset["size"] <= MAX_APP_TREE_BYTES):
        return False
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        path = Path(temp) / tree_name(previous)
        try:
            with path.open("xb") as stream:
                subprocess.run(["gh", "api", "-H", "Accept: application/octet-stream",
                                f"repos/{repository}/releases/assets/{asset['id']}"], stdout=stream, check=True)
            record = asset_record(path, MAX_APP_TREE_BYTES)
            if (record["size"] != asset["size"] or
                    asset.get("digest") not in (None, "sha256:" + record["sha256"])):
                return False
            load_tree(path, previous)
        except (ValueError, RecursionError, subprocess.CalledProcessError):
            return False
        path.rename(output)
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("build-tree", "build-full", "build-delta"):
        build = commands.add_parser(action)
        build.add_argument("--root", type=Path, default=Path.cwd())
        build.add_argument("--output", type=Path, required=True, help="Asset output directory")
        if action == "build-delta":
            build.add_argument("--base-tree", type=Path, required=True)
            build.add_argument("--base-version")
    verify = commands.add_parser("verify-bundle")
    verify.add_argument("--tree", type=Path, required=True)
    verify.add_argument("--archive", type=Path, required=True)
    verify.add_argument("--version")
    verify.add_argument("--base-tree", type=Path)
    fetch = commands.add_parser("fetch-base", help="Read paginated gh api --slurp release metadata on stdin")
    fetch.add_argument("--repository", required=True)
    fetch.add_argument("--version", required=True)
    fetch.add_argument("--output", type=Path, required=True, help="Destination file, created only for a valid tree")
    args = parser.parse_args()
    try:
        if args.action == "build-tree":
            tree = build_tree(args.root, args.output)
            result = {k: v for k, v in tree.items() if k != "files"}
        elif args.action == "build-full":
            result = build_full(args.root, args.output)
        elif args.action == "build-delta":
            result = build_delta(args.root, args.output, args.base_tree, args.base_version)
        elif args.action == "verify-bundle":
            tree = load_tree(args.tree, args.version)
            base = load_tree(args.base_tree) if args.base_tree else None
            verify_bundle(args.archive, tree, base=base)
            result = asset_record(args.archive, MAX_APP_BUNDLE_BYTES)
        else:
            found = fetch_base_tree(json.load(sys.stdin), args.version, args.repository, args.output)
            result = {"valid_previous_tree": found}
        print(json.dumps(result, sort_keys=True))
    except (backend.BuildError, OSError, ValueError, TypeError, RecursionError, subprocess.SubprocessError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()

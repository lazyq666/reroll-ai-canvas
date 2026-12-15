"""Build and verify signed desktop releases from the two native bundle jobs."""

from __future__ import annotations

import argparse
import base64
import datetime
import hashlib
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

import build_desktop_backend as backend
import desktop_app_bundle as bundle
from readiness_version import read_version, release_sequence, validate_release, version


MAC = "aarch64-apple-darwin"
WINDOWS = "x86_64-pc-windows-msvc"
PRODUCT = bundle.PRODUCT
PROTOCOL = 1
RUNTIME_LAYOUT = 1
COMPAT_FILE = ".reroll-desktop-compat.json"
BUILD_RECORD = "artifact-manifest.json"
MANIFEST = "release-manifest.json"
SIGNATURE = MANIFEST + ".sig"
DEFAULT_KEY_ID = "prod-2026-12"
# Match the desktop downloader's limits before publishing a signed release.
MAX_INSTALLER_BYTES = 2 * 1024 ** 3
MAX_MANIFEST_BYTES = 256 * 1024
MAX_SIGNATURE_BYTES = 4096


def installer_names(value: str) -> dict:
    version(value)
    return {
        MAC: {"dmg": f"Reroll_{value}_aarch64.dmg", "app_archive": "Reroll.app.tar.gz"},
        WINDOWS: {"nsis": f"Reroll_{value}_x64-setup.exe", "msi": f"Reroll_{value}_x64.msi"},
    }


def json_bytes(data: dict) -> bytes:
    return (json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode("utf-8")


def runtime_compat_hash(provenance: dict, layout_version: int = RUNTIME_LAYOUT) -> str:
    fields = ("python_target", "python_release", "python_sha256", "python_version", "lock_sha256")
    runtime = {field: provenance[field] for field in fields}
    runtime["layout_version"] = layout_version
    return hashlib.sha256(json_bytes(runtime)).hexdigest()


def _shell_files(desktop: Path, config: dict, platform: str) -> dict:
    files = {}
    # The desktop project uses positive file globs, plus a platform-specific native icon.
    for pattern in [*config["files"], config[platform]["icon"]]:
        for path in desktop.glob(pattern):
            relative = path.relative_to(desktop)
            if (not path.is_file() or path.name in {COMPAT_FILE, ".DS_Store"} or
                    {"test", "tests", "__tests__", "docs"}.intersection(relative.parts) or
                    re.search(r"\.(test|spec)\.|\.(md|mdx|rst)$", path.name, re.I)):
                continue
            content = path.read_bytes()
            if path.suffix.lower() in {".js", ".mjs", ".cjs", ".json", ".html", ".css", ".svg", ".txt", ".ts"}:
                content = content.replace(b"\r\n", b"\n").replace(b"\r", b"\n")
            files[relative.as_posix()] = hashlib.sha256(content).hexdigest()
    return files


def shell_hash(root: Path, target: str) -> str:
    """Fingerprint shipped shell inputs, independent of checkout paths and injected versions."""
    platform = {MAC: "mac", WINDOWS: "win"}[target]
    desktop = root / "desktop"
    package = json.loads((desktop / "package.json").read_text(encoding="utf-8"))
    locked = json.loads((desktop / "package-lock.json").read_text(encoding="utf-8"))["packages"]
    config = package["build"]
    for key in ("linux", "dmg", "nsis", "msi", "win" if platform == "mac" else "mac",
                "publish", "artifactName", "buildNumber", "buildVersion"):
        config.pop(key, None)
    for key in ("bundleShortVersion", "bundleVersion", "artifactName"):
        config[platform].pop(key, None)
    config.get("directories", {}).pop("output", None)
    config["extraResources"] = [
        item for item in config.get("extraResources", [])
        if not (isinstance(item, dict) and item.get("to") == f"backend-runtime/{COMPAT_FILE}")
    ]
    extra = config.pop("extraMetadata", {})
    for key in ("version", "shortVersionWindows", "shortVersion"):
        extra.pop(key, None)
    if extra:
        config["extraMetadata"] = extra
    data = {
        "target": target,
        "files": _shell_files(desktop, config, platform),
        "config": config,
        "metadata": {key: package[key] for key in ("name", "main", "type", "productName", "dependencies")
                     if key in package},
        "electron": locked["node_modules/electron"]["version"],
        "electron_requested": package.get("devDependencies", {}).get("electron"),
        "production": {name: entry for name, entry in locked.items() if name and not entry.get("dev")},
    }
    return hashlib.sha256(json_bytes(data)).hexdigest()


def compatibility(root: Path, target: str, *, tree: dict | None = None) -> dict:
    if tree is None:
        tree = bundle.build_tree(root)
    value = tree["version"]
    return {
        "schema_version": 1, "product": PRODUCT, "version": value,
        "release_sequence": release_sequence(value), "target": target,
        "shell_hash": shell_hash(root, target),
        "runtime_compat_hash": runtime_compat_hash(backend.provenance(root, target)),
        "app_tree_sha256": tree["tree_sha256"], "protocol_version": PROTOCOL,
    }


def verify_runtime_metadata(root: Path, runtime: Path, target: str) -> dict:
    """Compare packaged files with this checkout and the native runtime lock."""
    runtime = backend.physical_path(runtime)
    for name in ("VERSION", "requirements.lock.txt", COMPAT_FILE):
        try:
            bundle.regular_file(runtime / name, bundle.MAX_APP_BUNDLE_BYTES)
        except (OSError, ValueError) as error:
            raise backend.BuildError(f"Missing or invalid embedded {name}: {runtime}") from error
    tree = bundle.build_tree(root)
    expected = compatibility(root, target, tree=tree)
    if read_version(runtime) != expected["version"]:
        raise backend.BuildError(f"Embedded VERSION mismatch: {runtime}")
    provenance = backend.provenance(runtime, target)
    if backend.read_manifest(runtime) != provenance or runtime_compat_hash(provenance) != expected["runtime_compat_hash"]:
        raise backend.BuildError(f"Embedded runtime does not match dependency lock: {runtime}")
    actual = json.loads(bundle.read_asset(runtime / COMPAT_FILE, 16384).decode("utf-8"))
    if json_bytes(actual) != json_bytes(expected):
        raise backend.BuildError(f"Embedded {COMPAT_FILE} mismatch: {runtime}")
    try:
        installed = bundle.build_tree(runtime, expected_tree=tree)
    except (OSError, ValueError) as error:
        raise backend.BuildError(f"Invalid embedded project: {runtime}") from error
    if installed != tree:
        raise backend.BuildError(f"Embedded project differs from app_tree_sha256: {runtime}")
    return actual


def asset_record(path: Path) -> dict:
    try:
        return bundle.asset_record(path, MAX_INSTALLER_BYTES)
    except FileNotFoundError as error:
        raise ValueError(f"Missing installer: {path}") from error


def release_compat(root: Path, records: dict | None = None, *, tree: dict | None = None) -> dict:
    if tree is None:
        tree = bundle.build_tree(root)
    compat = {"protocol_min": PROTOCOL, "protocol_max": PROTOCOL, "shell_hash": {}, "runtime_compat_hash": {}}
    for target in (MAC, WINDOWS):
        expected = compatibility(root, target, tree=tree)
        if records is not None and json_bytes(records[target].get("compat")) != json_bytes(expected):
            raise ValueError(f"Embedded compat differs from release source for {target}")
        for key in ("shell_hash", "runtime_compat_hash"):
            compat[key][target] = expected[key]
    return compat


def _signed_delta(delta: dict, tree: dict) -> dict:
    """A recipient may have the signed release but no copy of the previous tree."""
    if not isinstance(delta, dict) or not isinstance(delta.get("base_version"), str):
        raise ValueError("Invalid delta base version")
    sequence = release_sequence(delta["base_version"])
    # Even an empty file needs more than 100 JSON bytes in the previous tree.
    max_files = bundle.MAX_APP_TREE_BYTES // 100
    if (sequence >= tree["release_sequence"] or delta.get("base_release_sequence") != sequence
            or not isinstance(delta.get("base_tree_sha256"), str) or not bundle.DIGEST.fullmatch(delta["base_tree_sha256"])
            or type(delta.get("changed_count")) is not int or not 0 <= delta["changed_count"] <= tree["file_count"]
            or type(delta.get("deleted_count")) is not int or not 0 <= delta["deleted_count"] <= max_files):
        raise ValueError("Invalid signed delta metadata")
    return {
        "base_version": delta["base_version"], "base_release_sequence": sequence,
        "base_tree_sha256": delta["base_tree_sha256"], "changed_count": delta["changed_count"],
        "deleted_count": delta["deleted_count"],
    }


def app_bundles(directory: Path, value: str, base_tree: Path | None, *, signed_delta: dict | None = None) -> dict:
    """Derive asset records from checked bytes, never from names supplied by a manifest."""
    tree_path = directory / bundle.tree_name(value)
    tree = bundle.load_tree(tree_path, value)
    full = directory / bundle.full_name(value)
    bundle.verify_bundle(full, tree)
    assets = {
        "format": "tar.gz", "tree_sha256": tree["tree_sha256"], "file_count": tree["file_count"],
        "unpacked_bytes": tree["unpacked_bytes"], "tree": bundle.asset_record(tree_path, bundle.MAX_APP_TREE_BYTES),
        "full": bundle.asset_record(full, bundle.MAX_APP_BUNDLE_BYTES),
    }
    if base_tree is not None or signed_delta is not None:
        base = bundle.load_tree(base_tree) if base_tree is not None else None
        metadata = bundle.difference(tree, base)[1] if base is not None else _signed_delta(signed_delta, tree)
        archive = directory / bundle.delta_name(metadata["base_version"], value)
        bundle.verify_bundle(archive, tree, base=base, changed_count=metadata["changed_count"])
        assets["delta"] = {**metadata, **bundle.asset_record(archive, bundle.MAX_APP_BUNDLE_BYTES)}
    return assets


def _bundle_names(assets: dict) -> set[str]:
    return {assets[key]["name"] for key in ("tree", "full", "delta") if assets.get(key)}


def assemble(root: Path, artifacts: Path, output: Path, *, bundles: Path | None = None,
             base_tree: Path | None = None) -> None:
    """Match both native builds and the portable assets to the same release checkout."""
    value = validate_release(root)
    names = installer_names(value)
    records, sources, installers = {}, {}, {}
    backend.scan_tree(artifacts, allow_relative_links=False)
    files = {path for path in artifacts.rglob("*") if not path.is_dir()}
    for path in sorted(p for p in files if p.name == BUILD_RECORD):
        record = json.loads(bundle.read_asset(path, MAX_MANIFEST_BYTES).decode("utf-8"))
        target = record["target"]
        if (record.get("format") != 1 or record.get("profile") != "release" or
                target not in names or target in records):
            raise ValueError(f"Unexpected desktop build record: {path}")
        records[target] = record
        installers[target] = {}
        files.remove(path)
        for kind, name in names[target].items():
            source = path.parent / name
            asset = asset_record(source)
            if record["artifacts"].get(name) != {"bytes": asset["size"], "sha256": asset["sha256"]}:
                raise ValueError(f"Installer differs from verified build: {name}")
            installers[target][kind] = asset
            sources[name] = source
            files.remove(source)
    if files or set(records) != set(names):
        raise ValueError("Expected exactly two platform build records and four installers")

    tree = bundle.build_tree(root)
    compat = release_compat(root, records, tree=tree)
    with tempfile.TemporaryDirectory(prefix="reroll-release-assets-") as temporary:
        if bundles is None:
            bundles = Path(temporary)
            bundle.build_full(root, bundles)
            if base_tree is not None:
                bundle.build_delta(root, bundles, base_tree)
        assets = app_bundles(bundles, value, base_tree)
        if assets["tree_sha256"] != tree["tree_sha256"]:
            raise ValueError("Portable project differs from native builds")
        if {p.name for p in bundles.iterdir()} != _bundle_names(assets):
            raise ValueError("Unexpected portable release assets")
        sources.update({name: bundles / name for name in _bundle_names(assets)})
        notes = json.loads((root / "static/update-notes.json").read_text(encoding="utf-8"))
        manifest = {
            "schema_version": 1, "product": PRODUCT, "channel": "stable", "version": value,
            "release_sequence": release_sequence(value), "tag": f"desktop-v{value}",
            "published_at": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "notes": notes["items"][0]["text"], "compat": compat, "installers": installers, "app_bundles": assets,
        }
        backend.physical_path(output).mkdir(parents=True)
        for name, source in sources.items():
            shutil.copyfile(source, output / name)
        (output / MANIFEST).write_bytes(json_bytes(manifest))


def validate_manifest(raw: bytes, directory: Path, *, base_tree: Path | None = None, signing: bool = False) -> dict:
    # Decode explicitly: json.loads(bytes) would silently accept a UTF-8 BOM or UTF-16.
    manifest = json.loads(raw.decode("utf-8"))
    value = manifest["version"]
    sequence = release_sequence(value)
    if (type(manifest["schema_version"]) is not int or manifest["schema_version"] != 1 or
            manifest["product"] != PRODUCT or manifest["channel"] != "stable" or
            manifest["tag"] != f"desktop-v{value}" or not isinstance(manifest["notes"], str) or
            type(manifest["release_sequence"]) is not int or manifest["release_sequence"] != sequence):
        raise ValueError("Invalid release manifest identity or version")
    datetime.datetime.strptime(manifest["published_at"], "%Y-%m-%dT%H:%M:%SZ")
    compat = manifest["compat"]
    for field in ("protocol_min", "protocol_max"):
        if type(compat[field]) is not int or compat[field] != PROTOCOL:
            raise ValueError(f"Unsupported desktop protocol: {field}")
    expected = {}
    for target, formats in installer_names(value).items():
        for field in ("shell_hash", "runtime_compat_hash"):
            if not re.fullmatch(r"[0-9a-f]{64}", compat[field][target]):
                raise ValueError(f"Invalid {target} {field}")
        expected[target] = {kind: asset_record(directory / name) for kind, name in formats.items()}
    if json_bytes(manifest["installers"]) != json_bytes(expected):
        raise ValueError("Installer name, size or digest mismatch")
    assets = manifest.get("app_bundles")
    if not isinstance(assets, dict):
        raise ValueError("Missing app bundles")
    if signing and assets.get("delta") is not None and base_tree is None:
        raise ValueError("Signing a delta requires the previous --base-tree")
    try:
        checked = app_bundles(directory, value, base_tree, signed_delta=assets.get("delta"))
    except FileNotFoundError as error:
        raise ValueError("Missing app bundle asset") from error
    if "delta" in assets and "delta" not in checked:
        checked["delta"] = None
    if json_bytes(assets) != json_bytes(checked):
        raise ValueError("App bundle metadata, name, size or digest mismatch")
    allowed = {MANIFEST, SIGNATURE, "SHA256SUMS.txt", *_bundle_names(checked)}
    for formats in expected.values():
        allowed.update(asset["name"] for asset in formats.values())
    if any(path.name not in allowed for path in directory.iterdir()):
        raise ValueError("Unexpected unsigned release file")
    return manifest


def verify_release(directory: Path, public_key, key_id: str = DEFAULT_KEY_ID, *, base_tree: Path | None = None) -> dict:
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    if not isinstance(public_key, Ed25519PublicKey):
        raise ValueError("Expected an Ed25519 public key")
    raw = bundle.read_asset(directory / MANIFEST, MAX_MANIFEST_BYTES)
    envelope = json.loads(bundle.read_asset(directory / SIGNATURE, MAX_SIGNATURE_BYTES).decode("utf-8"))
    if not isinstance(envelope, dict):
        raise ValueError("Invalid signature envelope")
    encoded = envelope.pop("signature_base64", "")
    expected = {"schema_version": 1, "algorithm": "ed25519", "key_id": key_id}
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", key_id) or json_bytes(envelope) != json_bytes(expected):
        raise ValueError("Invalid signature envelope or untrusted key ID")
    signature = base64.b64decode(encoded, validate=True)
    if len(signature) != 64 or base64.b64encode(signature).decode("ascii") != encoded:
        raise ValueError("Invalid Ed25519 signature encoding")
    try:
        public_key.verify(signature, raw)
    except InvalidSignature as error:
        raise ValueError("Invalid Ed25519 signature") from error
    return validate_manifest(raw, directory, base_tree=base_tree)


def sign_release(root: Path, directory: Path, *, base_tree: Path | None = None) -> None:
    # Keep signing dependencies and production credentials out of the native builds.
    pem = os.environ.get("REROLL_UPDATE_SIGNING_PRIVATE_KEY")
    if not pem:
        raise ValueError("REROLL_UPDATE_SIGNING_PRIVATE_KEY is required")
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    key = serialization.load_pem_private_key(pem.encode("utf-8"), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise ValueError("Expected an Ed25519 PEM private key")
    key_id = os.environ.get("REROLL_UPDATE_SIGNING_KEY_ID") or DEFAULT_KEY_ID
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", key_id):
        raise ValueError("Invalid signing key ID")
    raw = bundle.read_asset(directory / MANIFEST, MAX_MANIFEST_BYTES)
    manifest = validate_manifest(raw, directory, base_tree=base_tree, signing=True)
    tree = bundle.build_tree(root)
    if (raw != json_bytes(manifest) or manifest["version"] != validate_release(root)
            or manifest["compat"] != release_compat(root, tree=tree)
            or manifest["app_bundles"]["tree_sha256"] != tree["tree_sha256"]):
        raise ValueError("Refusing to sign a manifest from a different checkout")
    envelope = {
        "schema_version": 1, "algorithm": "ed25519", "key_id": key_id,
        "signature_base64": base64.b64encode(key.sign(raw)).decode("ascii"),
    }
    with (directory / SIGNATURE).open("xb") as stream:
        stream.write(json_bytes(envelope))
    verify_release(directory, key.public_key(), key_id, base_tree=base_tree)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    build = commands.add_parser("assemble", help="Check both native builds and collect release files")
    build.add_argument("--artifacts", type=Path, required=True)
    build.add_argument("--output", type=Path, required=True)
    build.add_argument("--bundles", type=Path, help="Directory of prebuilt portable assets")
    sign = commands.add_parser("sign", help="Sign and self-verify using the release job's PEM")
    sign.add_argument("--directory", type=Path, required=True)
    verify = commands.add_parser("verify", help="Verify the raw manifest, signature and every release asset")
    verify.add_argument("--directory", type=Path, required=True)
    verify.add_argument("--public-key", type=Path, required=True)
    verify.add_argument("--key-id", default=DEFAULT_KEY_ID)
    for command in (build, sign, verify):
        command.add_argument("--base-tree", type=Path, help="Previous app tree, required to assemble and sign a delta")
    runtime = commands.add_parser("check-runtime", help="Verify installed metadata against this checkout")
    runtime.add_argument("--runtime", type=Path, required=True)
    runtime.add_argument("--target", choices=(MAC, WINDOWS), required=True)
    args = parser.parse_args()
    try:
        if args.action == "assemble":
            assemble(Path.cwd(), args.artifacts, args.output, bundles=args.bundles, base_tree=args.base_tree)
        elif args.action == "sign":
            sign_release(Path.cwd(), args.directory, base_tree=args.base_tree)
        elif args.action == "verify":
            from cryptography.hazmat.primitives import serialization

            key = serialization.load_pem_public_key(args.public_key.read_bytes())
            verify_release(args.directory, key, args.key_id, base_tree=args.base_tree)
        else:
            verify_runtime_metadata(backend.ROOT, args.runtime, args.target)
    except (backend.BuildError, OSError, ValueError, TypeError, KeyError, IndexError, ImportError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()

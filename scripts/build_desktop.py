"""Build, verify and archive native Electron installers for Reroll."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import plistlib
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

import desktop_release_manifest as release
from build_desktop_backend import (
    BuildError,
    DEFAULT_OUTPUT,
    ROOT,
    build_runtime,
    is_link,
    native_target,
    physical_path,
    runtime_lock,
    sha256_file,
    verify_runtime,
)
from readiness_version import mac_bundle_version, read_version, semver_mapped, validate_release


DESKTOP = ROOT / "desktop"
ARTIFACTS = DESKTOP / "dist/artifacts"
MAC = release.MAC
WINDOWS = release.WINDOWS
BUNDLE_TYPES = {MAC: ("app", "dmg"), WINDOWS: ("nsis", "msi")}
APP = "Reroll.app"
INVENTORY = f"{APP}.sha256.jsonl"
RELEASE_MANIFEST = release.BUILD_RECORD
APP_ID = "com.reroll.canvas"
RELEASE_NAME = re.compile(r"(?P<electron>electron-)?(?P<profile>release|debug)-"
                          r"(?P<target>aarch64-apple-darwin|x86_64-pc-windows-msvc)-[a-z0-9_]{8}")
INSTALLER_NAME = re.compile(r"Reroll_[\d.]+_(?:aarch64\.dmg|x64(?:-setup\.exe|(?:_en-US)?\.msi))")


def select_bundles(target: str, values: list[str] | None) -> tuple[str, ...]:
    allowed = BUNDLE_TYPES[target]
    if not values:
        return allowed
    choices = tuple(dict.fromkeys(value.lower() for word in values for value in word.split(",")))
    if not all(choice in allowed for choice in choices):
        raise BuildError(f"Choose bundles for {target}: {', '.join(allowed)}")
    return choices


def installed_runtime(app_or_exe: Path, target: str) -> Path:
    return installed_resources(app_or_exe, target) / "backend-runtime"


def installed_resources(app_or_exe: Path, target: str) -> Path:
    return app_or_exe / "Contents/Resources" if target == MAC else app_or_exe.parent / "resources"


def regular_file(path: Path) -> os.stat_result:
    info = path.lstat()
    if is_link(info) or not stat.S_ISREG(info.st_mode) or not info.st_size:
        raise BuildError(f"Expected a nonempty regular file: {path}")
    return info


def artifact_paths(bundle: Path, types: tuple[str, ...], value: str) -> list[Path]:
    names = release.installer_names(value)
    paths = []
    if "app" in types or "dmg" in types:
        app = physical_path(bundle / "mac-arm64" / APP)
        regular_file(physical_path(app / "Contents/MacOS") / "Reroll")
        paths.append(app)
    for kind, suffix in (("dmg", ".dmg"), ("nsis", ".exe"), ("msi", ".msi")):
        if kind in types:
            matches = list(bundle.glob(f"*{suffix}"))
            if len(matches) != 1:
                raise BuildError(f"Expected one new {kind} in {bundle}, found {len(matches)}")
            expected = names[MAC if kind == "dmg" else WINDOWS][kind]
            if matches[0].name != expected:
                raise BuildError(f"Expected {expected}, found {matches[0].name}")
            regular_file(matches[0])
            paths.append(matches[0])
    return paths


def app_inventory(root: Path) -> tuple[int, bytes]:
    """List paths, kinds, modes and bytes/content hashes without following links."""
    root = physical_path(root)
    device = root.stat().st_dev
    entries = {}
    size = 0
    pending = [root]
    while pending:
        entry = pending.pop()
        info = entry.lstat()
        name = entry.relative_to(root).as_posix()
        mode = f"{stat.S_IMODE(info.st_mode):04o}"
        if is_link(info):
            if not stat.S_ISLNK(info.st_mode):
                raise BuildError(f"Unexpected reparse point in {root}: {name}")
            raw = os.readlink(entry)
            link = Path(raw)
            relative = os.path.normpath(str(entry.parent.relative_to(root) / link))
            if link.anchor or relative == ".." or relative.startswith(f"..{os.sep}"):
                raise BuildError(f"Link leaves {root}: {name}")
            entries[name] = ["symlink", name, mode, raw]
            size += len(os.fsencode(raw))
        elif stat.S_ISDIR(info.st_mode):
            if info.st_dev != device or os.path.ismount(entry):
                raise BuildError(f"Unexpected mounted directory: {entry}")
            entries[name] = ["directory", name, mode]
            pending.extend(entry.iterdir())
        elif stat.S_ISREG(info.st_mode):
            entries[name] = ["file", name, mode, info.st_size, sha256_file(entry)]
            size += info.st_size
        else:
            raise BuildError(f"Unexpected entry in {root}: {name}")
    inventory = "".join(json.dumps(entries[name], separators=(",", ":")) + "\n" for name in sorted(entries))
    return size, inventory.encode("utf-8")


def artifact_record(path: Path) -> dict:
    if path.name == APP:
        size, inventory = app_inventory(path)
        return {"bytes": size, "sha256": hashlib.sha256(inventory).hexdigest()}
    return {"bytes": regular_file(path).st_size, "sha256": sha256_file(path)}


def executable(name: str) -> str:
    path = shutil.which(name)
    if not path:
        raise BuildError(f"{name} is required to build the desktop app")
    return str(Path(path).absolute())


def package_version(path: Path) -> str:
    return json.loads(path.read_text(encoding="utf-8"))["version"]


def electron_cli(node: str) -> Path:
    modules = DESKTOP / "node_modules"
    lock = json.loads((DESKTOP / "package-lock.json").read_text(encoding="utf-8"))["packages"]
    expected = {name: lock[f"node_modules/{name}"]["version"] for name in ("electron", "electron-builder")}
    if not all(
        (modules / name / "package.json").is_file()
        and package_version(modules / name / "package.json") == version
        for name, version in expected.items()
    ):
        npm = executable("npm.cmd" if os.name == "nt" else "npm")
        subprocess.run([npm, "ci", "--no-audit", "--no-fund"], cwd=DESKTOP, check=True)

    electron = modules / "electron"
    version_file = electron / "dist/version"
    if not version_file.is_file() or version_file.read_text(encoding="utf-8").strip() != expected["electron"]:
        subprocess.run([node, str(electron / "install.js")], cwd=DESKTOP, check=True)
    return modules / "electron-builder/cli.js"


def builder_config(target: str, profile: str, output: Path, compat_path: Path) -> dict:
    value = read_version(ROOT)
    names = release.installer_names(value)
    config = json.loads((DESKTOP / "package.json").read_text(encoding="utf-8"))["build"]
    config["directories"]["output"] = str(output)
    config["buildNumber"] = "0"
    metadata = config.setdefault("extraMetadata", {})
    metadata["version"] = semver_mapped(value)
    for kind in ("dmg", "nsis", "msi"):
        config[kind]["artifactName"] = names[MAC if kind == "dmg" else WINDOWS][kind]
    if target == MAC:
        bundle_version = mac_bundle_version(value)
        config["mac"].update(bundleShortVersion=bundle_version, bundleVersion=bundle_version)
    else:
        config["buildVersion"] = value
        metadata["shortVersionWindows"] = value
    if profile == "debug":
        config["compression"] = "store"
    config["files"].extend([
        "!**/{test,tests,__tests__,docs}/**/*", "!**/*.{spec,test}.*", "!**/*.{md,mdx,rst}",
        f"!**/{release.COMPAT_FILE}",
    ])
    # Explicit single-file resource. Never add files to the backend builder's owned runtime.
    config["extraResources"].append({
        "from": str(compat_path), "to": f"backend-runtime/{release.COMPAT_FILE}",
    })
    return config


def package_app(target: str, profile: str, bundles: tuple[str, ...], output: Path) -> None:
    compat = release.compatibility(ROOT, target)
    node = executable("node")
    cli = electron_cli(node)
    platform = ["--mac", "--arm64"] if target == MAC else ["--win", "--x64"]
    kinds = ["dir" if kind == "app" else kind for kind in bundles]
    # JSON preserves string "0" through builder's CLI and AppInfo's CI-number fallback.
    with tempfile.TemporaryDirectory(prefix="reroll-builder-") as tmp:
        compat_path = Path(tmp).resolve() / release.COMPAT_FILE
        compat_path.write_bytes(release.json_bytes(compat))
        config = builder_config(target, profile, output, compat_path)
        config_path = compat_path.with_name("builder.json")
        config_path.write_bytes(release.json_bytes(config))
        command = [node, str(cli), platform[0], *kinds, platform[1], "--publish", "never",
                   "--config", str(config_path)]
        env = os.environ.copy()
        env["USE_HARD_LINKS"] = "false"
        if target == MAC and config.get("mac", {}).get("identity") == "-":
            # Ad-hoc local signing ("-") uses no certificate secrets, but electron-builder skips
            # it on pull_request events unless CSC_FOR_PULL_REQUEST is enabled.
            env["CSC_FOR_PULL_REQUEST"] = "true"
            env["CSC_IDENTITY_AUTO_DISCOVERY"] = "false"
        subprocess.run(command, cwd=DESKTOP, env=env, check=True)


def verify_packaged_runtime(app_or_exe: Path, target: str, *, smoke_test: bool = True) -> dict:
    runtime = installed_runtime(app_or_exe, target)
    # Always check the packaged project bytes and embedded fingerprint, even
    # when the optional native startup test is disabled.
    compat = release.verify_runtime_metadata(ROOT, runtime, target)
    if not smoke_test:
        return compat
    resources = physical_path(installed_resources(app_or_exe, target))
    for relative in (
        "app.asar", "licenses/electron/LICENSE", "licenses/electron/LICENSES.chromium.html",
        "licenses/dns-packet/LICENSE", "licenses/ip-codec/LICENSE",
    ):
        location = resources / relative
        regular_file(physical_path(location.parent) / location.name)
    subprocess.run([
        sys.executable, "-B", str(ROOT / "scripts/build_desktop_backend.py"),
        "--verify-only", "--smoke-test", "--output", str(runtime),
    ], check=True)
    return compat


def verify_mac_app(app: Path, *, check_signature: bool = True, smoke_test: bool = False) -> dict:
    plist = physical_path(app / "Contents") / "Info.plist"
    regular_file(plist)
    info = plistlib.loads(plist.read_bytes())
    expected = mac_bundle_version(read_version(ROOT))
    for key in ("CFBundleShortVersionString", "CFBundleVersion"):
        if info.get(key) != expected:
            raise BuildError(f"Expected {key} {expected} in {plist}, found {info.get(key)!r}")
    if info.get("CFBundleIdentifier") != APP_ID:
        raise BuildError(f"Expected {APP_ID} in {plist}")
    if check_signature:
        subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)], check=True)
    return verify_packaged_runtime(app, MAC, smoke_test=smoke_test)


def verify_mac_image(image: Path, expected: tuple[int, bytes]) -> None:
    subprocess.run(["/usr/bin/hdiutil", "verify", str(image)], check=True)
    with tempfile.TemporaryDirectory(prefix="reroll-dmg-") as mount:
        subprocess.run([
            "/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-noautoopen",
            "-mountpoint", mount, str(image),
        ], check=True)
        try:
            if app_inventory(Path(mount) / APP) != expected:
                raise BuildError(f"The mounted app differs from the archived app: {image}")
            verify_mac_app(Path(mount) / APP)
        finally:
            subprocess.run(["/usr/bin/hdiutil", "detach", mount], check=True)


def legacy_artifacts(directory: Path, target: str, names: set[str]) -> bool:
    installers = names - {APP}
    if not installers or not all(INSTALLER_NAME.fullmatch(name) for name in installers):
        return False
    if target == MAC:
        if APP not in names or len(installers) != 1 or not next(iter(installers)).endswith(".dmg"):
            return False
        app = directory / APP
        app_inventory(app)
        plist = physical_path(app / "Contents") / "Info.plist"
        regular_file(plist)
        with plist.open("rb") as stream:
            info = plistlib.load(stream)
        resources = physical_path(app / "Contents/Resources")
        if info.get("CFBundleIdentifier") != APP_ID or os.path.lexists(resources / "app.asar"):
            return False
        subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(app)],
                       capture_output=True, check=True)
    elif APP in names or not all(name.endswith(("-setup.exe", "_en-US.msi")) for name in names):
        return False
    for name in installers:
        regular_file(directory / name)
    return True


def generated_release(directory: Path, profile: str, target: str) -> bool:
    match = RELEASE_NAME.fullmatch(directory.name)
    if not match or match["profile"] != profile or match["target"] != target:
        return False
    try:
        physical_path(directory)
        if os.path.ismount(directory):
            return False
        entries = {entry.name for entry in directory.iterdir()}
        if ".DS_Store" in entries:
            regular_file(directory / ".DS_Store")
            entries.remove(".DS_Store")
        if not match["electron"]:
            return legacy_artifacts(directory, target, entries)
        manifest = directory / RELEASE_MANIFEST
        regular_file(manifest)
        data = json.loads(manifest.read_text(encoding="utf-8"))
        records = data["artifacts"]
        if data["format"] != 1 or data["target"] != target or data["profile"] != profile:
            return False
        if not records or set(records) != entries - {RELEASE_MANIFEST}:
            return False
        return all(
            (name in {APP, INVENTORY, f"{APP}.tar.gz"} or INSTALLER_NAME.fullmatch(name))
            and artifact_record(directory / name) == record
            for name, record in records.items()
        )
    except (BuildError, KeyError, OSError, ValueError, TypeError, subprocess.SubprocessError):
        return False


def publish_release(delivery: Path, artifacts: Path, profile: str, target: str) -> Path:
    physical_path(artifacts)
    suffix = delivery.parent.name.rsplit("-", 1)[-1]
    output = artifacts / f"electron-{profile}-{target}-{suffix}"
    if os.path.lexists(output):
        raise BuildError(f"Release destination already exists: {output}")
    delivery.rename(output)
    for entry in sorted(artifacts.iterdir()):
        if entry != output and generated_release(entry, profile, target):
            # Move only a recognized release into this run's private staging area.
            entry.rename(delivery.parent / entry.name)
            print(f"Retired previous generated release: {entry}", flush=True)
    return output


def build_desktop(target: str, profile: str, bundles: tuple[str, ...], *, skip_backend: bool, verify: bool) -> Path:
    value = validate_release(ROOT) if profile == "release" else read_version(ROOT)
    artifact_root = ARTIFACTS if profile == "release" else ARTIFACTS.with_name("debug")
    with runtime_lock(artifact_root) as artifacts, runtime_lock(DEFAULT_OUTPUT) as runtime:
        artifacts.mkdir(exist_ok=True)
        if skip_backend:
            if read_version(runtime) != value or (
                sha256_file(runtime / "requirements.lock.txt") != sha256_file(ROOT / "requirements.lock.txt")
            ):
                raise BuildError("The prepared backend does not match the project's version and dependency lock")
            verify_runtime(runtime)
        else:
            build_runtime(runtime, verify=True)

        with tempfile.TemporaryDirectory(prefix=".reroll-electron-build-", dir=artifacts.parent) as directory:
            stage = Path(directory)
            packaged = stage / "packaged"
            package_app(target, profile, bundles, packaged)
            delivery = stage / "delivery"
            delivery.mkdir()
            for entry in artifact_paths(packaged, bundles, value):
                entry.rename(delivery / entry.name)

            app = delivery / APP
            if target == MAC:
                compat = verify_mac_app(app, check_signature=verify, smoke_test=verify)
                app_data = app_inventory(app)
                (delivery / INVENTORY).write_bytes(app_data[1])
                if verify:
                    for image in delivery.glob("*.dmg"):
                        verify_mac_image(image, app_data)
                subprocess.run(
                    ["/usr/bin/tar", "-czf", str(delivery / f"{APP}.tar.gz"), "-C", str(delivery), APP],
                    env={**os.environ, "COPYFILE_DISABLE": "1"}, check=True,
                )
            else:
                exe = physical_path(packaged / "win-unpacked") / "Reroll.exe"
                regular_file(exe)
                compat = verify_packaged_runtime(exe, target, smoke_test=verify)

            records = {entry.name: artifact_record(entry) for entry in sorted(delivery.iterdir())}
            data = {"format": 1, "profile": profile, "target": target, "compat": compat, "artifacts": records}
            (delivery / RELEASE_MANIFEST).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
            output = publish_release(delivery, artifacts, profile, target)

    for name, record in records.items():
        if name != INVENTORY:
            print(f"{output / name}  {record['bytes']} bytes  SHA-256 {record['sha256']}", flush=True)
    if target == MAC:
        print(f"{output / INVENTORY}  (SHA-256 input for {APP})", flush=True)
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", type=str.lower, choices=("release", "debug"), default="release")
    parser.add_argument("--bundles", nargs="+", help="Native bundle types, separated by spaces or commas")
    parser.add_argument("--skip-backend", action="store_true", help="Reuse a prepared, verified backend runtime")
    parser.add_argument("--verify", action="store_true", help="Verify and start the backend in the packaged app")
    args = parser.parse_args()
    try:
        target = native_target()
        build_desktop(target, args.profile, select_bundles(target, args.bundles),
                      skip_backend=args.skip_backend, verify=args.verify)
    except (BuildError, OSError, ValueError, plistlib.InvalidFileException, subprocess.SubprocessError) as error:
        print(f"Desktop build: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

import hashlib
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build_desktop as desktop
import build_desktop_backend as backend
import desktop_app_bundle as bundle
import desktop_release_manifest as release


MAC = "aarch64-apple-darwin"
WINDOWS = "x86_64-pc-windows-msvc"
VERSION = "2026.01.02.3"


class DesktopBuildTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="reroll-package-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(os.path.realpath(directory.name))

    def write(self, relative, contents=b"fixture"):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)
        return path

    def record_release(self, relative, target=MAC):
        directory = self.root / relative
        records = {entry.name: desktop.artifact_record(entry) for entry in directory.iterdir()}
        manifest = {"format": 1, "target": target, "profile": "release", "artifacts": records}
        (directory / desktop.RELEASE_MANIFEST).write_text(json.dumps(manifest), encoding="utf-8")
        return directory

    def test_electron_config_packages_into_the_paths_resolved_by_host_manager(self):
        config = json.loads((desktop.DESKTOP / "package.json").read_text(encoding="utf-8"))["build"]
        self.assertEqual(config["appId"], "com.reroll.canvas")
        self.assertEqual(config["productName"], "Reroll")
        self.assertEqual(config["directories"]["buildResources"], "icons")
        self.assertIn("icons/32x32.png", config["files"])
        self.assertIn("icons/trayTemplate*.png", config["files"])
        self.assertIn({"from": "resources/backend-runtime", "to": "backend-runtime"}, config["extraResources"])
        self.assertEqual(config["mac"]["target"], [
            {"target": "dir", "arch": ["arm64"]}, {"target": "dmg", "arch": ["arm64"]},
        ])
        self.assertEqual(config["mac"]["identity"], "-")
        self.assertEqual(config["mac"]["icon"], "icons/icon.icns")
        self.assertFalse(config["mac"]["notarize"])
        self.assertEqual(config["mac"]["extendInfo"]["NSBonjourServices"], ["_reroll._tcp"])
        self.assertTrue(config["mac"]["extendInfo"]["NSLocalNetworkUsageDescription"])
        self.assertEqual(config["win"]["target"], [
            {"target": "nsis", "arch": ["x64"]}, {"target": "msi", "arch": ["x64"]},
        ])
        self.assertEqual(config["win"]["icon"], "icons/icon.ico")
        self.assertFalse(config["nsis"]["oneClick"])
        self.assertFalse(config["nsis"]["perMachine"])
        self.assertEqual(config["nsis"]["installerLanguages"], ["en_US", "zh_CN"])
        self.assertTrue(config["nsis"]["displayLanguageSelector"])
        self.assertFalse(config["nsis"]["runAfterFinish"])
        app = Path("Applications/Reroll.app")
        exe = Path("Programs/Reroll/Reroll.exe")
        self.assertEqual(backend.python_paths(desktop.installed_runtime(app, MAC), MAC)[0],
                         app / "Contents/Resources/backend-runtime/python/bin/python3")
        self.assertEqual(backend.python_paths(desktop.installed_runtime(exe, WINDOWS), WINDOWS)[0],
                         exe.parent / "resources/backend-runtime/python/python.exe")

    def test_platform_selection_rejects_unsupported_architectures(self):
        self.assertEqual(backend.native_target("Darwin", "arm64"), MAC)
        self.assertEqual(backend.native_target("Windows", "AMD64"), WINDOWS)
        with self.assertRaises(backend.BuildError):
            backend.native_target("Darwin", "x86_64")
        with self.assertRaises(backend.BuildError):
            desktop.select_bundles(MAC, ["nsis,app"])
        self.assertEqual(desktop.select_bundles(WINDOWS, ["MSI,nsis", "msi"]), ("msi", "nsis"))

    def test_artifacts_include_the_app_for_dmg_and_require_each_requested_package(self):
        self.write("mac-arm64/Reroll.app/Contents/MacOS/Reroll", b"abc")
        app = self.root / "mac-arm64/Reroll.app"
        with self.assertRaisesRegex(backend.BuildError, "one new dmg"):
            desktop.artifact_paths(self.root, ("dmg",), VERSION)
        dmg = self.write("Reroll_0.1.0_aarch64.dmg", b"image")
        with self.assertRaisesRegex(backend.BuildError, "2026.01.02.3"):
            desktop.artifact_paths(self.root, ("dmg",), VERSION)
        dmg = dmg.rename(self.root / "Reroll_2026.01.02.3_aarch64.dmg")
        self.assertEqual(desktop.artifact_paths(self.root, ("dmg",), VERSION), [app, dmg])
        self.assertEqual(desktop.artifact_record(app)["bytes"], 3)
        self.assertEqual(desktop.artifact_record(dmg), {"bytes": 5, "sha256": hashlib.sha256(b"image").hexdigest()})

    def test_artifacts_reject_old_or_ambiguous_windows_outputs(self):
        nsis = self.write("Reroll_2026.01.02.3_x64-setup.exe")
        msi = self.write("Reroll_2026.01.02.3_x64_en-US.msi")
        with self.assertRaisesRegex(backend.BuildError, "2026.01.02.3_x64.msi"):
            desktop.artifact_paths(self.root, ("nsis", "msi"), VERSION)
        msi = msi.rename(self.root / "Reroll_2026.01.02.3_x64.msi")
        self.assertEqual(desktop.artifact_paths(self.root, ("nsis", "msi"), VERSION), [nsis, msi])
        self.write("previous.exe")
        with self.assertRaisesRegex(backend.BuildError, "found 2"):
            desktop.artifact_paths(self.root, ("nsis", "msi"), VERSION)

    def source_files(self):
        self.write("VERSION", (VERSION + "\n").encode())
        for name in ("LICENSE", "THIRD_PARTY_NOTICES.md", "requirements.lock.txt",
                     "backend/main.py", "static/app.js", "resources/data.json"):
            self.write(name)
        for name in ("package.json", "package-lock.json"):
            self.write(f"desktop/{name}", (desktop.DESKTOP / name).read_bytes())

    def test_builder_receives_native_versions_and_explicit_hidden_resource(self):
        self.source_files()
        original = json.loads((desktop.DESKTOP / "package.json").read_bytes())["build"]
        for target, flag, arch in ((MAC, "--mac", "--arm64"), (WINDOWS, "--win", "--x64")):
            with self.subTest(target=target):
                def capture(command, *, cwd, check, env=None):
                    self.assertTrue(check)
                    self.assertEqual(cwd, desktop.DESKTOP)
                    self.assertIn(flag, command)
                    self.assertIn(arch, command)
                    if target == MAC:
                        self.assertEqual(env.get("CSC_FOR_PULL_REQUEST"), "true")
                        self.assertEqual(env.get("CSC_IDENTITY_AUTO_DISCOVERY"), "false")
                    config_file = Path(command[command.index("--config") + 1])
                    config = json.loads(config_file.read_bytes())
                    self.assertEqual(config["appId"], "com.reroll.canvas")
                    self.assertEqual(config["extraMetadata"]["version"], "26.1.203")
                    self.assertEqual(config["buildNumber"], "0")
                    self.assertEqual(config["dmg"]["artifactName"], "Reroll_2026.01.02.3_aarch64.dmg")
                    self.assertEqual(config["nsis"]["artifactName"], "Reroll_2026.01.02.3_x64-setup.exe")
                    self.assertEqual(config["msi"]["artifactName"], "Reroll_2026.01.02.3_x64.msi")
                    self.assertEqual(config["mac"]["extendInfo"], original["mac"]["extendInfo"])
                    self.assertEqual(config["win"], original["win"])
                    for kind in ("nsis", "msi"):
                        self.assertEqual({**config[kind], "artifactName": original[kind]["artifactName"]},
                                         original[kind])
                    if target == MAC:
                        self.assertEqual(config["mac"]["bundleVersion"], "2026.102.3")
                        self.assertEqual(config["mac"]["bundleShortVersion"], "2026.102.3")
                        self.assertNotIn("buildVersion", config)
                        self.assertNotIn("shortVersionWindows", config["extraMetadata"])
                    else:
                        self.assertEqual(config["buildVersion"], VERSION)
                        self.assertEqual(config["extraMetadata"]["shortVersionWindows"], VERSION)
                    resource, = [r for r in config["extraResources"]
                                 if r["to"] == "backend-runtime/.reroll-desktop-compat.json"]
                    raw = Path(resource["from"]).read_bytes()
                    self.assertNotIn(b"\r", raw)
                    compat = json.loads(raw)
                    self.assertEqual(compat, release.compatibility(self.root, target))
                    self.assertEqual(compat["app_tree_sha256"], bundle.build_tree(self.root)["tree_sha256"])

                with patch.object(desktop, "ROOT", self.root), patch.object(desktop, "executable", return_value="node"), \
                        patch.object(desktop, "electron_cli", return_value="cli.js"), \
                        patch.object(desktop.subprocess, "run", side_effect=capture) as run:
                    desktop.package_app(target, "release", desktop.BUNDLE_TYPES[target], self.root / "out")
                    run.assert_called_once()

    @unittest.skipUnless((desktop.DESKTOP / "node_modules/app-builder-lib").is_dir() and shutil.which("node"),
                         "Install desktop dependencies for the electron-builder integration check")
    def test_installed_builder_preserves_upgrade_code_and_uses_string_build_number(self):
        self.source_files()
        with patch.object(desktop, "ROOT", self.root):
            config = desktop.builder_config(WINDOWS, "release", self.root, self.root / release.COMPAT_FILE)
        path = self.write("builder.json", json.dumps(config).encode())
        check = """
            require("app-builder-lib")
            const {getConfig, validateConfiguration} = require("app-builder-lib/out/util/config/config")
            const {AppInfo} = require("app-builder-lib/out/appInfo")
            const MsiTarget = require("app-builder-lib/out/targets/MsiTarget").default
            async function run() {
                const config = await getConfig(process.cwd(), process.argv[1])
                await validateConfiguration(config, {isEnabled: false})
                const metadata = {...require("./package.json"), ...config.extraMetadata}
                const appInfo = new AppInfo({config, metadata}, null)
                const msi = new MsiTarget({config, appInfo, platformSpecificBuildOptions: config.win,
                                           getIconPath: async () => null}, ".")
                const {version, upgradeCode} = await msi.getBaseOptions({})
                console.log(JSON.stringify([appInfo.buildNumber, appInfo.version, appInfo.buildVersion,
                                            appInfo.shortVersionWindows, version, upgradeCode]))
            }
            run().catch(err => { console.error(err); process.exitCode = 1 })
        """
        output = subprocess.check_output(["node", "-e", check, str(path)], cwd=desktop.DESKTOP,
                                         env={**os.environ, "BUILD_NUMBER": "900"}, text=True, encoding="utf-8")
        self.assertEqual(json.loads(output.splitlines()[-1]), [
            "0", "26.1.203", VERSION, VERSION, "26.1.203.0", "4DE230FB-A001-5C88-A37C-7F2A4D189877",
        ])

    def mac_app(self):
        self.source_files()
        app = self.root / "Reroll.app"
        self.write("Reroll.app/Contents/Info.plist", plistlib.dumps({
            "CFBundleIdentifier": "com.reroll.canvas", "CFBundleShortVersionString": "2026.102.3",
            "CFBundleVersion": "2026.102.3",
        }))
        self.embed_runtime(app, MAC)
        return app

    def embed_runtime(self, app, target):
        runtime = desktop.installed_runtime(app, target)
        runtime.mkdir(parents=True)
        backend.copy_project(self.root, runtime)
        (runtime / backend.MANIFEST).write_bytes(json.dumps(backend.provenance(self.root, target)).encode())
        (runtime / release.COMPAT_FILE).write_bytes(release.json_bytes(release.compatibility(self.root, target)))
        return runtime

    def test_installed_tree_and_its_embedded_fingerprint_are_both_verified(self):
        app = self.mac_app()
        exe = self.root / "win-unpacked/Reroll.exe"
        self.embed_runtime(exe, WINDOWS)
        with patch.object(desktop, "ROOT", self.root):
            for target, artifact in ((MAC, app), (WINDOWS, exe)):
                runtime = desktop.installed_runtime(artifact, target)
                def check():
                    if target == MAC:
                        return desktop.verify_mac_app(app, check_signature=False)
                    return desktop.verify_packaged_runtime(exe, target, smoke_test=False)
                original = check()
                self.assertEqual(original["app_tree_sha256"], bundle.build_tree(self.root)["tree_sha256"])
                compat = runtime / release.COMPAT_FILE
                for value in (None, "a" * 64, "invalid"):
                    broken = original.copy()
                    if value is None:
                        broken.pop("app_tree_sha256")
                    else:
                        broken["app_tree_sha256"] = value
                    compat.write_bytes(release.json_bytes(broken))
                    with self.subTest(target=target, value=value), self.assertRaises(backend.BuildError):
                        check()
                compat.write_bytes(release.json_bytes(original))
                (runtime / "backend/main.py").write_bytes(b"tampered")
                with self.subTest(target=target), self.assertRaises(backend.BuildError):
                    check()

    def test_raw_app_detects_wrong_plist_and_inconsistent_runtime(self):
        app = self.mac_app()
        plist = app / "Contents/Info.plist"
        runtime = desktop.installed_runtime(app, MAC)
        with patch.object(desktop, "ROOT", self.root), patch.object(desktop.subprocess, "run"):
            desktop.verify_mac_app(app)
            for key in ("CFBundleVersion", "CFBundleShortVersionString"):
                old = plist.read_bytes()
                plist.write_bytes(plistlib.dumps({**plistlib.loads(old), key: "0.1.0"}))
                with self.assertRaisesRegex(backend.BuildError, key):
                    desktop.verify_mac_app(app)
                plist.write_bytes(old)
            for name, contents in (("VERSION", b"2026.01.02.4"), ("requirements.lock.txt", b"changed"),
                                   (release.COMPAT_FILE, b'{"version":"2026.01.02.3"}')):
                path = runtime / name
                old = path.read_bytes()
                path.write_bytes(contents)
                with self.assertRaises(backend.BuildError):
                    desktop.verify_mac_app(app)
                path.write_bytes(old)

    def test_mounted_dmg_rechecks_plist_even_when_inventory_matches_and_always_detaches(self):
        app = self.mac_app()
        plist = app / "Contents/Info.plist"
        plist.write_bytes(plistlib.dumps({**plistlib.loads(plist.read_bytes()), "CFBundleVersion": "0.1.0"}))

        def mount(command, **kwargs):
            if "attach" in command:
                shutil.copytree(app, Path(command[-2]) / app.name)

        with patch.object(desktop, "ROOT", self.root), patch.object(desktop.subprocess, "run", side_effect=mount) as run:
            with self.assertRaisesRegex(backend.BuildError, "CFBundleVersion"):
                desktop.verify_mac_image(self.root / "fixture.dmg", desktop.app_inventory(app))
            self.assertIn("detach", run.call_args.args[0])

    def test_app_inventory_tracks_permissions_bytes_and_links(self):
        binary = self.write("Reroll.app/执行 file", b"abc")
        app = binary.parent
        if os.name != "nt":
            (app / "alias").symlink_to(binary.name)
        size, inventory = desktop.app_inventory(app)
        expected_size = 3 + (len(os.fsencode(binary.name)) if os.name != "nt" else 0)
        self.assertEqual(size, expected_size)
        entries = [json.loads(line) for line in inventory.splitlines()]
        self.assertEqual([row[1] for row in entries], [".", "alias", binary.name] if os.name != "nt" else [".", binary.name])
        self.assertEqual(entries[-1][-2:], [3, hashlib.sha256(b"abc").hexdigest()])
        self.assertEqual(desktop.artifact_record(app)["sha256"], hashlib.sha256(inventory).hexdigest())
        if os.name != "nt":
            binary.chmod(0o755)
            self.assertNotEqual(desktop.app_inventory(app)[1], inventory)
            (app / "unsafe").symlink_to("../untouched")
            with self.assertRaisesRegex(backend.BuildError, "Link leaves"):
                desktop.app_inventory(app)

    def test_verified_release_retires_only_recognized_older_output(self):
        previous = f"artifacts/electron-release-{MAC}-previous"
        altered = f"artifacts/electron-release-{MAC}-userdata"
        foreign = f"artifacts/release-{MAC}-username"
        self.write(f"{previous}/Reroll_0.1.0_aarch64.dmg")
        self.record_release(previous)
        self.write(f"{altered}/Reroll_0.1.0_aarch64.dmg")
        self.record_release(altered)
        private = self.write(f"{altered}/notes.txt")
        foreign_file = self.write(f"{foreign}/personal.txt")
        incoming = self.write("stage-abcdef12/delivery/Reroll_0.1.0_aarch64.dmg")
        if os.name != "nt":
            linked = self.root / f"artifacts/electron-release-{MAC}-linked01"
            linked.symlink_to(foreign_file.parent, target_is_directory=True)
        output = desktop.publish_release(incoming.parent, self.root / "artifacts", "release", MAC)
        self.assertTrue((output / incoming.name).is_file())
        self.assertFalse((self.root / previous).exists())
        self.assertTrue((incoming.parent.parent / Path(previous).name / incoming.name).is_file())
        self.assertTrue(private.is_file())
        self.assertTrue(foreign_file.is_file())
        if os.name != "nt":
            self.assertTrue(linked.is_symlink())

    def test_packaged_verification_failure_keeps_older_installer_available(self):
        old = self.write(f"artifacts/electron-release-{WINDOWS}-previous/Reroll_0.1.0_x64-setup.exe")
        self.record_release(old.parent.relative_to(self.root), WINDOWS)

        def package(_target, _profile, _bundles, destination):
            for name in (f"Reroll_{backend.project_version(backend.ROOT)}_x64-setup.exe", "win-unpacked/Reroll.exe"):
                self.write((destination / name).relative_to(self.root), b"new")
            runtime = (destination / "win-unpacked/resources/backend-runtime").relative_to(self.root)
            for name in ("VERSION", "requirements.lock.txt"):
                self.write(runtime / name, (backend.ROOT / name).read_bytes())
            self.write(runtime / backend.MANIFEST, json.dumps(backend.provenance(backend.ROOT, WINDOWS)).encode())
            self.write(runtime / release.COMPAT_FILE, json.dumps(release.compatibility(backend.ROOT, WINDOWS)).encode())

        with patch.object(desktop, "ARTIFACTS", old.parent.parent), \
                patch.object(desktop, "DEFAULT_OUTPUT", self.root / "runtime"), \
                patch.object(desktop, "build_runtime"), \
                patch.object(desktop, "package_app", side_effect=package), \
                patch.object(desktop, "verify_packaged_runtime",
                             side_effect=backend.BuildError("failed verification")):
            with self.assertRaisesRegex(backend.BuildError, "failed verification"):
                desktop.build_desktop(WINDOWS, "release", ("nsis",), skip_backend=False, verify=True)
        self.assertEqual(list(old.parent.parent.iterdir()), [old.parent])
        self.assertEqual(old.read_bytes(), b"fixture")

    def test_verification_starts_backend_in_the_actual_app_resources(self):
        self.source_files()
        executable = self.root / "win-unpacked/Reroll.exe"
        self.embed_runtime(executable, WINDOWS)
        for relative in (
            "app.asar", "licenses/electron/LICENSE", "licenses/electron/LICENSES.chromium.html",
            "licenses/dns-packet/LICENSE", "licenses/ip-codec/LICENSE",
        ):
            self.write(f"win-unpacked/resources/{relative}")
        with patch.object(desktop, "ROOT", self.root), patch.object(desktop.subprocess, "run") as run:
            desktop.verify_packaged_runtime(executable, WINDOWS)
        command = run.call_args.args[0]
        self.assertEqual(command[0], sys.executable)
        self.assertEqual(command[-4:], [
            "--verify-only", "--smoke-test", "--output", str(executable.parent / "resources/backend-runtime"),
        ])
        self.assertTrue(run.call_args.kwargs["check"])

    def test_release_workflow_automates_github_release_on_main_version_updates(self):
        workflow = (desktop.ROOT / ".github/workflows/desktop-release.yml").read_text(encoding="utf-8")
        self.assertIn("branches: [main]", workflow)
        self.assertIn('- "VERSION"', workflow)
        self.assertIn("needs: [prepare, bundle]", workflow)
        self.assertIn("if: needs.prepare.outputs.should_publish == 'true'", workflow)
        before_release, publish = workflow.split("\n  release:\n")
        self.assertIn("pull_request:", before_release)
        self.assertIn("tests.test_desktop_release_manifest", before_release)
        self.assertIn("tests.test_desktop_app_bundle", before_release)
        self.assertLess(before_release.index("core.autocrlf false"), before_release.rindex("actions/checkout@"))
        self.assertIn("tests.test_readiness_version", before_release)
        self.assertNotIn("REROLL_UPDATE_SIGNING_PRIVATE_KEY", before_release)
        self.assertNotIn("contents: write", before_release)
        self.assertIn("github.ref_protected", publish)
        self.assertIn("github.ref == 'refs/heads/main'", publish)
        self.assertIn("github.repository == 'lazyq666/reroll-ai-canvas'", publish)
        self.assertIn("contents: write", publish)
        self.assertIn("scripts/readiness_version.py --check", before_release)
        self.assertIn("scripts/readiness_version.py --base", before_release)
        self.assertEqual(before_release.count("/artifact-manifest.json"), 2)
        self.assertEqual(workflow.count("secrets.REROLL_UPDATE_SIGNING_PRIVATE_KEY"), 1)
        self.assertIn("desktop_release_manifest.py assemble", publish)
        self.assertIn("desktop_release_manifest.py sign", publish)
        for command in ("build-tree", "build-full", "build-delta", "fetch-base"):
            self.assertIn(f"desktop_app_bundle.py {command}", publish)
        self.assertIn('gh api --paginate --slurp "repos/$GITHUB_REPOSITORY/releases?per_page=100"', publish)
        self.assertIn("--base-tree previous-app-tree.json", publish)
        self.assertIn("TRUSTED_UPDATE_PUBLIC_KEYS", publish)
        self.assertIn("desktop_release_manifest.py verify", publish)
        self.assertLess(publish.index("desktop_release_manifest.py verify"), publish.index("sha256sum "))
        sums = next(line for line in publish.splitlines() if "> SHA256SUMS.txt" in line)
        for pattern in ("*.tar.gz", "*_app-tree.json", "release-manifest.json.sig"):
            self.assertIn(pattern, sums)
        self.assertIn('gh release create "$RELEASE_TAG" release-files/*', publish)
        self.assertIn("cryptography==", before_release)
        self.assertIn("cryptography==", publish)
        self.assertIn("actions/download-artifact@", workflow)
        self.assertIn("SHA256SUMS.txt", workflow)
        self.assertIn("release-manifest.json.sig", publish)
        self.assertIn("gh release create", workflow)
        self.assertIn("--verify-tag", publish)
        self.assertIn("refs/tags/", before_release)
        self.assertIn("refs/tags/", publish)
        self.assertNotIn("--clobber", workflow)
        self.assertNotIn("gh release upload", workflow)

    def test_windows_installer_checks_are_isolated_and_upgrades_require_explicit_artifacts(self):
        script = (desktop.ROOT / "scripts/verify_desktop_windows.ps1").read_text(encoding="utf-8")
        self.assertLess(script.index("RUNNER_ENVIRONMENT"), script.index("Start-Process"))
        for expected in ("github-hosted", "WDAGUtilityAccount", "$VerifyUpgrade", "$LegacyArtifactsDir",
                         "$NextArtifactsDir", "0.1.0", "check-runtime", "--verify-only", "--smoke-test",
                         "/currentuser", "/a ", "/i ", "WIX_DOWNGRADE_DETECTED", "DisplayVersion",
                         "FileVersion", "ProductVersion", "com.reroll.canvas"):
            self.assertIn(expected, script)
        workflow = (desktop.ROOT / ".github/workflows/desktop-release.yml").read_text(encoding="utf-8")
        self.assertNotIn("-VerifyUpgrade", workflow)

    def test_macos_icon_icns_has_rgba_transparent_safe_margins(self):
        import struct
        import zlib

        raw = (desktop.DESKTOP / "icons/icon.icns").read_bytes()
        self.assertEqual(raw[:4], b"icns")
        chunks = {}
        offset = 8
        while offset + 8 <= len(raw):
            tag = raw[offset : offset + 4]
            length = struct.unpack(">I", raw[offset + 4 : offset + 8])[0]
            self.assertGreaterEqual(length, 8)
            chunks[tag] = raw[offset + 8 : offset + length]
            offset += length

        png_bytes = chunks.get(b"ic10") or chunks.get(b"ic09")
        self.assertIsNotNone(png_bytes, "icon.icns must include a 512px or 1024px PNG representation")
        self.assertEqual(png_bytes[:8], b"\x89PNG\r\n\x1a\n")

        width = height = bit_depth = color_type = None
        idat = bytearray()
        pos = 8
        while pos + 8 <= len(png_bytes):
            chunk_len = struct.unpack(">I", png_bytes[pos : pos + 4])[0]
            chunk_type = png_bytes[pos + 4 : pos + 8]
            chunk_data = png_bytes[pos + 8 : pos + 8 + chunk_len]
            if chunk_type == b"IHDR":
                width, height, bit_depth, color_type = struct.unpack(">IIBB", chunk_data[:10])
            elif chunk_type == b"IDAT":
                idat.extend(chunk_data)
            pos += 12 + chunk_len

        self.assertEqual(bit_depth, 8)
        self.assertEqual(color_type, 6, "macOS icon PNG must be RGBA with an alpha channel")
        self.assertGreaterEqual(width, 512)
        self.assertEqual(width, height)

        decompressed = zlib.decompress(bytes(idat))
        stride = width * 4
        prev = bytearray(stride)
        solid_left, solid_top, solid_right, solid_bottom = width, height, -1, -1
        corners = {}

        for y in range(height):
            row_start = y * (stride + 1)
            filter_type = decompressed[row_start]
            row = bytearray(decompressed[row_start + 1 : row_start + 1 + stride])
            if filter_type == 1:
                for i in range(4, stride):
                    row[i] = (row[i] + row[i - 4]) & 0xFF
            elif filter_type == 2:
                for i in range(stride):
                    row[i] = (row[i] + prev[i]) & 0xFF
            elif filter_type == 3:
                for i in range(stride):
                    left_val = row[i - 4] if i >= 4 else 0
                    row[i] = (row[i] + ((left_val + prev[i]) >> 1)) & 0xFF
            elif filter_type == 4:
                for i in range(stride):
                    a = row[i - 4] if i >= 4 else 0
                    b = prev[i]
                    c = prev[i - 4] if i >= 4 else 0
                    p = a + b - c
                    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                    pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                    row[i] = (row[i] + pr) & 0xFF
            else:
                self.assertEqual(filter_type, 0)
            prev = row

            if y in (0, height - 1):
                corners[(0, y)] = row[3]
                corners[(width - 1, y)] = row[(width - 1) * 4 + 3]

            alphas = row[3::4]
            if max(alphas) >= 250:
                if y < solid_top:
                    solid_top = y
                if y > solid_bottom:
                    solid_bottom = y
                for x, alpha in enumerate(alphas):
                    if alpha >= 250:
                        if x < solid_left:
                            solid_left = x
                        break
                for x in range(width - 1, -1, -1):
                    if alphas[x] >= 250:
                        if x > solid_right:
                            solid_right = x
                        break

        for corner, alpha in corners.items():
            self.assertEqual(alpha, 0, f"corner {corner} must be transparent")
        self.assertGreater(solid_right, solid_left)
        self.assertGreater(solid_bottom, solid_top)
        self.assertGreaterEqual(solid_left / width, 0.08)
        self.assertGreaterEqual(solid_top / height, 0.08)
        self.assertLessEqual((solid_right + 1) / width, 0.92)
        self.assertLessEqual((solid_bottom + 1) / height, 0.92)

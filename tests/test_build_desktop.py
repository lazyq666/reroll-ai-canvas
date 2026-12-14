import hashlib
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build_desktop as desktop
import build_desktop_backend as backend


MAC = "aarch64-apple-darwin"
WINDOWS = "x86_64-pc-windows-msvc"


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
            desktop.artifact_paths(self.root, ("dmg",))
        dmg = self.write("Reroll_0.1.0_aarch64.dmg", b"image")
        self.assertEqual(desktop.artifact_paths(self.root, ("dmg",)), [app, dmg])
        self.assertEqual(desktop.artifact_record(app)["bytes"], 3)
        self.assertEqual(desktop.artifact_record(dmg), {"bytes": 5, "sha256": hashlib.sha256(b"image").hexdigest()})

    def test_artifacts_reject_old_or_ambiguous_windows_outputs(self):
        nsis = self.write("Reroll_0.1.0_x64-setup.exe")
        msi = self.write("Reroll_0.1.0_x64.msi")
        self.assertEqual(desktop.artifact_paths(self.root, ("nsis", "msi")), [nsis, msi])
        self.write("previous.exe")
        with self.assertRaisesRegex(backend.BuildError, "found 2"):
            desktop.artifact_paths(self.root, ("nsis", "msi"))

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
            for name in ("Reroll_0.1.0_x64-setup.exe", "win-unpacked/Reroll.exe"):
                self.write((destination / name).relative_to(self.root), b"new")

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
        executable = self.root / "win-unpacked/Reroll.exe"
        for relative in (
            "app.asar", "licenses/electron/LICENSE", "licenses/electron/LICENSES.chromium.html",
            "licenses/dns-packet/LICENSE", "licenses/ip-codec/LICENSE",
        ):
            self.write(f"win-unpacked/resources/{relative}")
        with patch.object(desktop.subprocess, "run") as run:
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
        self.assertIn("contents: write", workflow)
        self.assertIn("actions/download-artifact@", workflow)
        self.assertIn("SHA256SUMS.txt", workflow)
        self.assertIn("gh release create", workflow)
        self.assertIn('--target "$GITHUB_SHA"', workflow)
        self.assertIn("gh release upload", workflow)

"""Desktop release contract with disposable source, artifacts and signing keys."""

import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build_desktop_backend as backend
import desktop_app_bundle as bundle
import desktop_release_manifest as release


MAC = "aarch64-apple-darwin"
WINDOWS = "x86_64-pc-windows-msvc"
VERSION = "2026.12.14.2"
PREVIOUS = "2026.12.14.1"
TREE = f"Reroll_{VERSION}_app-tree.json"
FULL = f"Reroll_{VERSION}_app-bundle.tar.gz"
DELTA = f"Reroll_{PREVIOUS}_to_{VERSION}_app-delta.tar.gz"
ASSETS = {
    MAC: {"dmg": "Reroll_2026.12.14.2_aarch64.dmg", "app_archive": "Reroll.app.tar.gz"},
    WINDOWS: {"nsis": "Reroll_2026.12.14.2_x64-setup.exe", "msi": "Reroll_2026.12.14.2_x64.msi"},
}


class ReleaseFixture(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="reroll-release-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.desktop = self.root / "desktop"
        self.desktop.mkdir()
        for name in ("package.json", "package-lock.json"):
            shutil.copyfile(backend.ROOT / "desktop" / name, self.desktop / name)
        for name in ("electron/main.mjs", "ui/index.html", "icons/32x32.png", "icons/trayTemplate.png",
                     "icons/icon.icns", "icons/icon.ico"):
            path = self.desktop / name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(b"first\nsecond\n")
        (self.root / "requirements.lock.txt").write_bytes(b"dependency==1\n")
        for name in ("LICENSE", "THIRD_PARTY_NOTICES.md", "backend/start.py", "resources/file.txt"):
            path = self.root / name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(b"project\n")
        self.set_version(VERSION)

    def set_version(self, value):
        (self.root / "VERSION").write_bytes(value.encode() + b"\n")
        (self.root / "static").mkdir(exist_ok=True)
        (self.root / "static/update-notes.json").write_text(json.dumps({
            "version": value, "items": [{"text": "修复升级"}],
        }), encoding="utf-8")


class CompatibilityTests(ReleaseFixture):
    def test_embedded_contract_is_stable_across_product_versions(self):
        compat = release.compatibility(self.root, MAC)
        self.assertEqual(compat, {
            "schema_version": 1, "product": "reroll-desktop", "target": MAC,
            "version": VERSION, "release_sequence": 2026121402, "protocol_version": 1,
            "shell_hash": compat["shell_hash"], "runtime_compat_hash": compat["runtime_compat_hash"],
            "app_tree_sha256": bundle.build_tree(self.root)["tree_sha256"],
        })
        for key in ("shell_hash", "runtime_compat_hash", "app_tree_sha256"):
            self.assertRegex(compat[key], r"^[a-f0-9]{64}$")
        self.set_version("2026.12.15.1")
        (self.desktop / "electron/main.mjs").write_bytes(b"first\r\nsecond\r\n")
        for path in ("electron/feature.test.mjs", "ui/README.md", "electron/.reroll-desktop-compat.json",
                     "icons/icon.ico", "icons/unused.png"):
            (self.desktop / path).write_bytes(b"ignored on mac")
        package = self.desktop / "package.json"
        data = json.loads(package.read_bytes())
        data["version"] = "26.12.1501"
        data["build"].update(buildVersion="2026.12.15.1", buildNumber="2",
                             extraMetadata={"version": data["version"], "shortVersionWindows": "2026.12.15.1"})
        data["build"]["mac"].update(bundleShortVersion="2026.1215.1", bundleVersion="2026.1215.1")
        data["build"]["dmg"]["artifactName"] = "new.dmg"
        data["build"]["extraResources"].append({
            "from": "/temporary/metadata", "to": "backend-runtime/.reroll-desktop-compat.json",
        })
        package.write_text(json.dumps(data, sort_keys=True), encoding="utf-8")
        lock = self.desktop / "package-lock.json"
        data = json.loads(lock.read_bytes())
        data["packages"][""]["version"] = "26.12.1501"
        data["packages"]["node_modules/electron-builder"]["version"] = "99.0.0"
        lock.write_text(json.dumps(data, sort_keys=True), encoding="utf-8")
        updated = release.compatibility(self.root, MAC)
        self.assertEqual(updated["version"], "2026.12.15.1")
        self.assertEqual(updated["shell_hash"], compat["shell_hash"])
        self.assertEqual(updated["runtime_compat_hash"], compat["runtime_compat_hash"])
        self.assertNotEqual(updated["app_tree_sha256"], compat["app_tree_sha256"])

    def test_only_shipped_shell_inputs_change_the_shell_hash(self):
        mac = release.compatibility(self.root, MAC)
        win = release.compatibility(self.root, WINDOWS)
        self.assertNotEqual(mac["shell_hash"], win["shell_hash"])
        self.assertNotEqual(mac["runtime_compat_hash"], win["runtime_compat_hash"])
        self.assertEqual(mac["app_tree_sha256"], win["app_tree_sha256"])
        for name in ("electron/main.mjs", "ui/index.html", "icons/32x32.png", "icons/trayTemplate.png",
                     "icons/icon.icns", "icons/icon.ico"):
            path = self.desktop / name
            before = path.read_bytes()
            path.write_bytes(b"modified")
            for target, previous, excluded in ((MAC, mac, ".ico"), (WINDOWS, win, ".icns")):
                with self.subTest(path=name, target=target):
                    updated = release.compatibility(self.root, target)
                    self.assertEqual(updated["shell_hash"] == previous["shell_hash"], name.endswith(excluded))
                    self.assertEqual(updated["runtime_compat_hash"], previous["runtime_compat_hash"])
            path.write_bytes(before)
        for name in ("electron", "dns-packet", "@leichtgewicht/ip-codec"):
            lock = self.desktop / "package-lock.json"
            old = lock.read_bytes()
            data = json.loads(old)
            data["packages"]["node_modules/" + name]["version"] = "123.0.0"
            lock.write_text(json.dumps(data), encoding="utf-8")
            self.assertNotEqual(release.shell_hash(self.root, MAC), mac["shell_hash"])
            lock.write_bytes(old)
        package = self.desktop / "package.json"
        data = json.loads(package.read_bytes())
        data["build"]["mac"]["extendInfo"]["NSBonjourServices"] = ["_other._tcp"]
        package.write_text(json.dumps(data), encoding="utf-8")
        self.assertNotEqual(release.shell_hash(self.root, MAC), mac["shell_hash"])
        self.assertEqual(release.shell_hash(self.root, WINDOWS), win["shell_hash"])

    def test_runtime_fingerprint_uses_backend_provenance_and_layout(self):
        base = backend.provenance(self.root, WINDOWS)
        original = release.runtime_compat_hash(base)
        for field in ("python_version", "python_release", "python_target", "python_sha256", "lock_sha256"):
            with self.subTest(field=field):
                self.assertNotEqual(release.runtime_compat_hash({**base, field: "new"}), original)
        self.assertEqual(release.runtime_compat_hash({**base, "project_version": "2026.12.14.3"}), original)
        self.assertNotEqual(release.runtime_compat_hash(base, layout_version=2), original)


class SignedReleaseTests(ReleaseFixture):
    def setUp(self):
        super().setUp()
        self.incoming = self.root / "incoming"
        self.output = self.root / "files"
        for target, formats in ASSETS.items():
            folder = self.incoming / target
            folder.mkdir(parents=True)
            records = {}
            for kind, name in formats.items():
                data = kind.encode()
                (folder / name).write_bytes(data)
                records[name] = {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
            record = {"format": 1, "profile": "release", "target": target, "artifacts": records,
                      "compat": release.compatibility(self.root, target)}
            (folder / "artifact-manifest.json").write_bytes(json.dumps(record).encode())
        self.key = Ed25519PrivateKey.generate()
        self.public = self.root / "public.pem"
        self.public.write_bytes(self.key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo))
        self.manifest = self.output / "release-manifest.json"
        self.signature = self.output / "release-manifest.json.sig"

    def cli(self, *args, key=None, key_id=None, success=True):
        env = {k: v for k, v in os.environ.items() if not k.startswith("REROLL_UPDATE_SIGNING_")}
        if key:
            env["REROLL_UPDATE_SIGNING_PRIVATE_KEY"] = key.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption()).decode()
        if key_id:
            env["REROLL_UPDATE_SIGNING_KEY_ID"] = key_id
        result = subprocess.run([sys.executable, release.__file__, *args], cwd=self.root,
                                env=env, capture_output=True, encoding="utf-8")
        self.assertEqual(result.returncode == 0, success, result.stderr)
        return result

    def test_cli_assembles_exact_assets_signs_raw_bytes_and_self_verifies(self):
        self.cli("assemble", "--artifacts", self.incoming, "--output", self.output)
        self.cli("sign", "--directory", self.output, key=self.key)
        self.cli("verify", "--directory", self.output, "--public-key", self.public)
        self.assertEqual({p.name for p in self.output.iterdir()}, {
            self.manifest.name, self.signature.name, *ASSETS[MAC].values(), *ASSETS[WINDOWS].values(), TREE, FULL,
        })
        raw = self.manifest.read_bytes()
        manifest = json.loads(raw.decode("utf-8"))
        self.assertIn("修复升级".encode(), raw)
        self.assertEqual(manifest["notes"], "修复升级")
        self.assertEqual(manifest["tag"], "desktop-v2026.12.14.2")
        self.assertEqual(manifest["release_sequence"], 2026121402)
        self.assertEqual(manifest["product"], "reroll-desktop")
        self.assertEqual(manifest["channel"], "stable")
        self.assertEqual(manifest["schema_version"], 1)
        tree = json.loads((self.output / TREE).read_bytes())
        self.assertEqual(manifest["app_bundles"], {
            "format": "tar.gz", "tree_sha256": tree["tree_sha256"], "file_count": tree["file_count"],
            "unpacked_bytes": tree["unpacked_bytes"], "tree": self.asset(TREE), "full": self.asset(FULL),
        })
        self.assertRegex(manifest["published_at"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertEqual(manifest["compat"]["protocol_min"], 1)
        self.assertEqual(manifest["compat"]["protocol_max"], 1)
        for target, formats in ASSETS.items():
            embedded = release.compatibility(self.root, target)
            for field in ("shell_hash", "runtime_compat_hash"):
                self.assertEqual(manifest["compat"][field][target], embedded[field])
            for kind, name in formats.items():
                self.assertEqual(manifest["installers"][target][kind], {
                    "name": name, "size": len(kind), "sha256": hashlib.sha256(kind.encode()).hexdigest(),
                })
        envelope = json.loads(self.signature.read_bytes())
        signature = base64.b64decode(envelope.pop("signature_base64"), validate=True)
        self.assertEqual(envelope, {"schema_version": 1, "algorithm": "ed25519", "key_id": "prod-2026-12"})
        self.assertEqual(len(signature), 64)
        self.key.public_key().verify(signature, raw)

    def asset(self, name):
        raw = (self.output / name).read_bytes()
        return {"name": name, "size": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}

    def previous_tree(self):
        previous = self.root / "previous"
        previous.mkdir()
        backend.copy_project(self.root, previous)
        (previous / "VERSION").write_bytes((PREVIOUS + "\n").encode())
        (previous / "static/update-notes.json").write_bytes(json.dumps({"version": PREVIOUS}).encode())
        (previous / "static/deleted").write_bytes(b"removed")
        bundle.build_tree(previous, self.root)
        return self.root / f"Reroll_{PREVIOUS}_app-tree.json"

    def test_cli_signs_full_and_adjacent_delta_with_a_disposable_key(self):
        base = self.previous_tree()
        assets = self.root / "bundles"
        bundle.build_full(self.root, assets)
        bundle.build_delta(self.root, assets, base)
        self.cli("assemble", "--artifacts", self.incoming, "--output", self.output,
                 "--bundles", assets, "--base-tree", base)
        self.cli("sign", "--directory", self.output, "--base-tree", base, key=self.key)
        self.cli("verify", "--directory", self.output, "--public-key", self.public, "--base-tree", base)
        signed = release.verify_release(self.output, self.key.public_key())
        self.assertEqual(signed["app_bundles"]["delta"], {
            **self.asset(DELTA), "changed_count": 2, "deleted_count": 1, "base_version": PREVIOUS,
            "base_release_sequence": 2026121401, "base_tree_sha256": bundle.load_tree(base)["tree_sha256"],
        })
        for name in (TREE, FULL, DELTA):
            path = self.output / name
            raw = path.read_bytes()
            path.write_bytes(bytes([raw[0] ^ 1]) + raw[1:])
            with self.subTest(name=name), self.assertRaises(ValueError):
                release.verify_release(self.output, self.key.public_key())
            path.write_bytes(raw)

    def test_signer_recomputes_delta_metadata_and_checks_the_target_tree(self):
        base = self.previous_tree()
        release.assemble(self.root, self.incoming, self.output, base_tree=base)
        manifest = json.loads(self.manifest.read_bytes())
        assets = manifest["app_bundles"]
        for field, bad in (("base_version", VERSION), ("base_release_sequence", 2026121402),
                           ("base_tree_sha256", "0" * 64), ("deleted_count", 2), ("changed_count", True),
                           ("changed_count", 1), ("size", 1), ("sha256", "a" * 64), ("name", "../bad")):
            delta = {**assets["delta"], field: bad}
            self.manifest.write_bytes(release.json_bytes({**manifest, "app_bundles": {**assets, "delta": delta}}))
            with self.subTest(field=field):
                self.cli("sign", "--directory", self.output, "--base-tree", base, key=self.key, success=False)
                self.assertFalse(self.signature.exists())
        self.manifest.write_bytes(release.json_bytes(manifest))
        self.cli("sign", "--directory", self.output, key=self.key, success=False)
        (self.root / "backend/start.py").write_bytes(b"changed after assembly")
        self.cli("sign", "--directory", self.output, "--base-tree", base, key=self.key, success=False)

    def test_checked_assembly_rejects_stale_or_incomplete_bundles(self):
        assets = self.root / "bundles"
        bundle.build_full(self.root, assets)
        (assets / FULL).write_bytes(b"not the generated archive")
        with self.assertRaises(ValueError):
            release.assemble(self.root, self.incoming, self.output, bundles=assets)
        self.assertFalse(self.output.exists())
        bundle.build_full(self.root, assets)
        (assets / DELTA).write_bytes(b"extra")
        with self.assertRaises(ValueError):
            release.assemble(self.root, self.incoming, self.output, bundles=assets)
        self.assertFalse(self.output.exists())

    def test_signed_app_metadata_still_requires_the_exact_assets_and_older_baseline(self):
        base = self.previous_tree()
        release.assemble(self.root, self.incoming, self.output, base_tree=base)
        manifest = json.loads(self.manifest.read_bytes())
        assets = manifest["app_bundles"]
        for field, bad in (
            ("format", "zip"), ("tree_sha256", "a" * 64), ("file_count", 1), ("unpacked_bytes", 1),
            ("tree", {**assets["tree"], "sha256": "0" * 64}), ("full", {**assets["full"], "size": 1}),
            ("delta", {**assets["delta"], "base_version": VERSION, "base_release_sequence": 2026121402}),
            ("delta", {**assets["delta"], "base_release_sequence": 2026121402}),
            ("delta", {**assets["delta"], "base_tree_sha256": "bad"}),
            ("delta", {**assets["delta"], "changed_count": 0}),
            ("delta", {**assets["delta"], "deleted_count": -1}),
            ("delta", {**assets["delta"], "name": "../escape"}), ("delta", None),
        ):
            raw = release.json_bytes({**manifest, "app_bundles": {**assets, field: bad}})
            self.manifest.write_bytes(raw)
            self.signature.write_bytes(release.json_bytes({
                "schema_version": 1, "algorithm": "ed25519", "key_id": "prod-2026-12",
                "signature_base64": base64.b64encode(self.key.sign(raw)).decode(),
            }))
            with self.subTest(field=field, value=bad), self.assertRaises(ValueError):
                release.verify_release(self.output, self.key.public_key())

    def test_linked_release_metadata_is_rejected_before_signing_or_verification(self):
        release.assemble(self.root, self.incoming, self.output)
        link = self.root / "linked"
        os.link(self.manifest, link)
        self.cli("sign", "--directory", self.output, key=self.key, success=False)
        link.unlink()
        self.cli("sign", "--directory", self.output, key=self.key)
        os.link(self.signature, link)
        with self.assertRaises(ValueError):
            release.verify_release(self.output, self.key.public_key())

    def test_assembly_rejects_missing_extra_or_modified_assets_and_stale_compat(self):
        folder = self.incoming / WINDOWS
        msi = folder / ASSETS[WINDOWS]["msi"]
        original = msi.read_bytes()
        msi.unlink()
        with self.assertRaises(ValueError):
            release.assemble(self.root, self.incoming, self.output)
        msi.write_bytes(b"bad")
        with self.assertRaises(ValueError):
            release.assemble(self.root, self.incoming, self.output)
        msi.write_bytes(original)
        duplicate = folder / "Reroll_0.1.0_x64.msi"
        duplicate.write_bytes(original)
        with self.assertRaises(ValueError):
            release.assemble(self.root, self.incoming, self.output)
        duplicate.unlink()
        (self.desktop / "electron/main.mjs").write_bytes(b"new shell")
        with self.assertRaisesRegex(ValueError, "compat"):
            release.assemble(self.root, self.incoming, self.output)
        self.assertFalse(self.manifest.exists())

    def test_signing_fails_closed_without_key_and_verification_pins_key_id(self):
        release.assemble(self.root, self.incoming, self.output)
        result = self.cli("sign", "--directory", self.output, success=False)
        self.assertIn("REROLL_UPDATE_SIGNING_PRIVATE_KEY", result.stderr)
        self.assertFalse(self.signature.exists())
        self.cli("sign", "--directory", self.output, key=self.key, key_id="test-rotation")
        self.cli("verify", "--directory", self.output, "--public-key", self.public, success=False)
        self.cli("verify", "--directory", self.output, "--public-key", self.public, "--key-id", "test-rotation")

    def test_signer_refuses_a_changed_fingerprint_or_bom_after_assembly(self):
        release.assemble(self.root, self.incoming, self.output)
        raw = self.manifest.read_bytes()
        manifest = json.loads(raw)
        manifest["compat"]["shell_hash"][WINDOWS] = "0" * 64
        for invalid in (json.dumps(manifest).encode(), b"\xef\xbb\xbf" + raw):
            self.manifest.write_bytes(invalid)
            self.cli("sign", "--directory", self.output, key=self.key, success=False)
            self.assertFalse(self.signature.exists())

    @unittest.skipUnless(shutil.which("node"), "The desktop consumer requires Node.js")
    def test_desktop_verifies_the_signed_bytes_and_selects_each_native_installer(self):
        release.assemble(self.root, self.incoming, self.output)
        self.cli("sign", "--directory", self.output, key=self.key, key_id="fixture")
        check = """
            import {readFileSync} from 'node:fs'
            import {verifyRelease} from './desktop/electron/updates.mjs'
            const [manifest, sig, pub] = process.argv.slice(1)
            const input = {bytes: readFileSync(manifest), signature: readFileSync(sig), tag: 'desktop-v2026.12.14.2'}
            const keys = {fixture: readFileSync(pub, 'utf8')}
            const files = ['dmg', 'nsis', 'msi'].map(channel => {
                const target = channel === 'dmg' ? 'aarch64-apple-darwin' : 'x86_64-pc-windows-msvc'
                const current = {target, version: '2026.12.14.1', release_sequence: 2026121401, protocol_version: 1}
                return verifyRelease(input, {current, keys, channel}).asset.name
            })
            console.log(JSON.stringify(files))
        """
        output = subprocess.check_output(
            ["node", "--input-type=module", "-e", check, self.manifest, self.signature, self.public],
            cwd=backend.ROOT,
        )
        self.assertEqual(json.loads(output), [ASSETS[MAC]["dmg"], ASSETS[WINDOWS]["nsis"], ASSETS[WINDOWS]["msi"]])

    def test_tampered_bytes_signature_assets_and_wrong_key_fail_verification(self):
        release.assemble(self.root, self.incoming, self.output)
        self.cli("sign", "--directory", self.output, key=self.key)
        wrong_key = Ed25519PrivateKey.generate().public_key()
        with self.assertRaises(ValueError):
            release.verify_release(self.output, wrong_key)
        for path in (self.manifest, self.output / ASSETS[MAC]["app_archive"], self.output / TREE, self.output / FULL):
            raw = path.read_bytes()
            path.write_bytes(raw + b" ")
            with self.assertRaises(ValueError):
                release.verify_release(self.output, self.key.public_key())
            path.write_bytes(raw)
        envelope = json.loads(self.signature.read_bytes())
        for field, value in (("algorithm", "rsa"), ("schema_version", 2), ("key_id", "wrong"),
                             ("signature_base64", base64.b64encode(bytes(64)).decode())):
            self.signature.write_bytes(json.dumps({**envelope, field: value}).encode())
            with self.subTest(field=field), self.assertRaises(ValueError):
                release.verify_release(self.output, self.key.public_key())

    def test_valid_signature_does_not_bypass_manifest_contract(self):
        release.assemble(self.root, self.incoming, self.output)
        manifest = json.loads(self.manifest.read_bytes())
        for key, value in (("product", "another"), ("channel", "beta"), ("schema_version", 2),
                           ("tag", "desktop-vother"), ("release_sequence", 42), ("version", "2026.12.14.100")):
            raw = json.dumps({**manifest, key: value}).encode()
            self.manifest.write_bytes(raw)
            self.signature.write_bytes(json.dumps({
                "schema_version": 1, "algorithm": "ed25519", "key_id": "prod-2026-12",
                "signature_base64": base64.b64encode(self.key.sign(raw)).decode(),
            }).encode())
            with self.subTest(field=key), self.assertRaises(ValueError):
                release.verify_release(self.output, self.key.public_key())

"""Portable desktop application assets. All modified inputs live in disposable checkouts."""

import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build_desktop_backend as backend
import desktop_app_bundle as bundle


VERSION = "2026.12.15.2"
PREVIOUS = "2026.12.15.1"


class AppBundleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="reroll-bundle-test-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.output = self.root / "out"
        for name in (*backend.PROJECT_FILES, "backend/entry.py", "static/中文.txt", "resources/file",
                     "tools/reroll-mcp/bridge.py", "tools/reroll-mcp/tests/test.py", "tools/reroll-mcp/dist/a",
                     "backend/__pycache__/a.pyc", "python/bin/python", "tests/test.py", ".reroll-desktop-compat.json"):
            self.write(name)
        self.write("VERSION", (VERSION + "\n").encode())

    def write(self, name, data=b"test\n"):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        return path

    def test_tree_file_set_and_bytes_match_backend_project_copy(self):
        expected = self.root / "project"
        expected.mkdir()
        backend.copy_project(self.root, expected)
        files = {p.relative_to(expected).as_posix(): p.read_bytes()
                 for p in expected.rglob("*") if p.is_file()}
        tree = bundle.build_tree(self.root, self.output)
        raw = (self.output / f"Reroll_{VERSION}_app-tree.json").read_bytes()
        self.assertEqual(raw, (json.dumps(tree, sort_keys=True, separators=(",", ":")) + "\n").encode())
        self.assertEqual(tree["version"], VERSION)
        self.assertEqual(tree["release_sequence"], 2026121502)
        self.assertEqual(tree["file_count"], len(files))
        self.assertEqual(tree["unpacked_bytes"], sum(map(len, files.values())))
        self.assertIn("tools/reroll-mcp/bridge.py", files)
        self.assertEqual([f["path"] for f in tree["files"]], sorted(files))
        for entry in tree["files"]:
            data = files[entry["path"]]
            self.assertEqual(entry, {"path": entry["path"], "mode": "0644", "size": len(data),
                                     "sha256": hashlib.sha256(data).hexdigest()})
        self.assertEqual(bundle.load_tree(self.output / f"Reroll_{VERSION}_app-tree.json", VERSION), tree)

    @unittest.skipUnless(shutil.which("node"), "Node.js is required for cross-language verification")
    def test_python_and_node_hash_unicode_paths_identically(self):
        files = [{"path": "static/" + name, "mode": "0644", "size": size, "sha256": "a" * 64}
                 for size, name in enumerate(["😀.txt", "中.json", "\ue000", "é"])]
        result = subprocess.check_output([
            "node", "--input-type=module", "-e",
            """import {computeTreeSha256} from './desktop/electron/app-overlay.mjs'
               console.log(computeTreeSha256(JSON.parse(process.argv[1])))""", json.dumps(files),
        ], cwd=backend.ROOT)
        self.assertEqual(bundle.compute_tree_sha256(files), result.decode().strip())
        self.assertEqual(bundle.compute_tree_sha256(files),
                         "870cbd65819983ba56920848796e5b7e3e39bb68a86d3c300d17d25604e704a1")

    def test_full_archive_is_reproducible_and_extracts_to_the_same_tree(self):
        first = bundle.build_full(self.root, self.output)
        path = self.output / f"Reroll_{VERSION}_app-bundle.tar.gz"
        self.assertEqual(first, {"name": path.name, "size": path.stat().st_size,
                                 "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
        self.assertEqual(path.read_bytes()[4:8], bytes(4))
        os.utime(self.root / "backend/entry.py", (1, 1))
        again = self.root / "second"
        self.assertEqual(bundle.build_full(self.root, again), first)
        self.assertEqual((again / path.name).read_bytes(), path.read_bytes())
        tree = bundle.load_tree(self.output / f"Reroll_{VERSION}_app-tree.json")
        bundle.verify_bundle(path, tree)
        copied = self.root / "unpacked"
        with tarfile.open(path, "r:gz") as archive:
            self.assertEqual(archive.getnames(), [f["path"] for f in tree["files"]])
            for member in archive:
                self.assertTrue(member.isfile())
                self.assertEqual((member.mtime, member.uid, member.gid), (0, 0, 0))
                self.assertEqual((member.uname, member.gname), ("", ""))
            archive.extractall(copied, filter="data")
        self.assertEqual(bundle.build_tree(copied), tree)

    def test_delta_tracks_added_content_permissions_and_deletions(self):
        self.write("VERSION", (PREVIOUS + "\n").encode())
        gone = self.write("static/removed")
        executable = self.write("backend/executable")
        base = bundle.build_tree(self.root, self.output)
        base_path = self.output / f"Reroll_{PREVIOUS}_app-tree.json"
        self.write("VERSION", (VERSION + "\n").encode())
        self.write("backend/entry.py", b"edit\n")
        self.write("static/new", b"new")
        gone.unlink()
        changed = {"VERSION", "backend/entry.py", "static/new"}
        if os.name != "nt":
            executable.chmod(0o755)
            changed.add("backend/executable")
        delta = bundle.build_delta(self.root, self.output, base_path)
        path = self.output / f"Reroll_{PREVIOUS}_to_{VERSION}_app-delta.tar.gz"
        tree = bundle.load_tree(self.output / f"Reroll_{VERSION}_app-tree.json")
        self.assertEqual(delta, {
            "base_version": PREVIOUS, "base_release_sequence": 2026121501,
            "base_tree_sha256": base["tree_sha256"], "changed_count": len(changed), "deleted_count": 1,
            "name": path.name, "size": path.stat().st_size, "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        })
        bundle.verify_bundle(path, tree, base=base)
        with tarfile.open(path, "r:gz") as archive:
            self.assertEqual(archive.getnames(), sorted(changed))
            if os.name != "nt":
                self.assertEqual(archive.getmember("backend/executable").mode, 0o755)
        with self.assertRaises(ValueError):
            bundle.verify_bundle(path, tree)
        with self.assertRaises(ValueError):
            bundle.build_delta(self.root, self.output, self.output / f"Reroll_{VERSION}_app-tree.json")

    @unittest.skipUnless(shutil.which("node"), "The overlay consumer requires Node.js")
    def test_node_rebuilds_the_same_tree_from_full_and_delta_with_pax_paths(self):
        previous = self.root / "previous"
        previous.mkdir()
        backend.copy_project(self.root, previous)
        (previous / "VERSION").write_bytes((PREVIOUS + "\n").encode())
        bundle.build_tree(previous, self.output)
        base = self.output / f"Reroll_{PREVIOUS}_app-tree.json"
        self.write("static/中文.txt", b"changed")
        self.write("static/" + "a" * 92 + "/long.txt")
        self.write("static/" + "b" * 92 + ".ext")
        full = bundle.build_full(self.root, self.output)
        delta = bundle.build_delta(self.root, self.output, base)
        target = self.output / f"Reroll_{VERSION}_app-tree.json"
        check = """
            import {readFileSync} from 'node:fs'
            import {AppOverlayStore, parseAndVerifyAppTree, scanDirectoryTree} from './desktop/electron/app-overlay.mjs'
            const [bundledDir, base, target, full, delta] = process.argv.slice(1)
            const previous = JSON.parse(readFileSync(base))
            const bytes = readFileSync(target)
            const tree = parseAndVerifyAppTree(bytes, JSON.parse(bytes))
            const {version, release_sequence} = tree
            for (const [mode, archivePath] of Object.entries({full, delta})) {
                const store = new AppOverlayStore({dataDir: bundledDir + '-' + mode, bundledDir,
                    bundledCompat: {...previous, app_tree_sha256: previous.tree_sha256}})
                const {projectDir} = await store.stageOverlay({mode, version, release_sequence, tree, archivePath,
                    baseProjectDir: bundledDir})
                console.log(scanDirectoryTree(projectDir, tree).tree_sha256)
            }
        """
        result = subprocess.check_output([
            "node", "--input-type=module", "-e", check, previous, base, target,
            self.output / full["name"], self.output / delta["name"],
        ], cwd=backend.ROOT)
        self.assertEqual(result.decode().splitlines(), [bundle.load_tree(target)["tree_sha256"]] * 2)

    def test_source_rejects_hard_links_and_symbolic_links(self):
        source = self.root / "backend/entry.py"
        other = self.root / "outside"
        os.link(source, other)
        with patch("shutil.copy2", wraps=shutil.copy2) as copy:
            with self.assertRaises((ValueError, backend.BuildError)):
                bundle.build_full(self.root, self.output)
            self.assertNotIn(source, [call.args[0] for call in copy.call_args_list])
        other.unlink()
        if os.name != "nt":
            for name in ("static/file", "static/dir"):
                link = self.root / name
                link.symlink_to(source if name.endswith("file") else source.parent)
                with self.assertRaises((ValueError, backend.BuildError)):
                    bundle.build_tree(self.root)
                link.unlink()

    def test_rejects_unsafe_or_noncanonical_previous_tree_even_with_recomputed_digest(self):
        tree = bundle.build_tree(self.root)
        bad = self.root / "bad.json"
        for name in ("../outside", "static/../../outside", "/absolute", "C:/escape", "static/a\\b",
                     "static/\n", "static/a//b", "static/.", "static/CON", "static/x:ads", "python/python",
                     ".reroll-desktop-compat.json", "backend/entry.py", "backend/ENTRY.py",
                     "backend/entry.py/child", "backend/STRASSE", "Backend/extra"):
            extra = [{**tree["files"][0], "path": path} for path in ("backend/straße", name)]
            files = sorted(tree["files"] + extra, key=lambda entry: entry["path"])
            data = {**tree, "files": files, "file_count": len(files),
                    "unpacked_bytes": sum(f["size"] for f in files),
                    "tree_sha256": bundle.compute_tree_sha256(files)}
            bad.write_bytes(bundle.canonical_json_bytes(data) + b"\n")
            with self.subTest(path=name), self.assertRaises(ValueError):
                bundle.load_tree(bad)
        for key, value in (("schema_version", True), ("product", "other"), ("release_sequence", 1),
                           ("file_count", 1), ("unpacked_bytes", True), ("tree_sha256", "a" * 64),
                           ("files", tree["files"][::-1])):
            bad.write_bytes(bundle.canonical_json_bytes({**tree, key: value}) + b"\n")
            with self.subTest(field=key), self.assertRaises(ValueError):
                bundle.load_tree(bad)
        raw = bundle.canonical_json_bytes(tree)
        for malformed in (raw, b"\xef\xbb\xbf" + raw + b"\n", raw + b"\r\n", b" " * (2 * 1024**2 + 1)):
            bad.write_bytes(malformed)
            with self.assertRaises(ValueError):
                bundle.load_tree(bad)

    def test_unsafe_tar_entries_never_extract_even_alongside_valid_files(self):
        tree = bundle.build_tree(self.root)
        path = self.root / "bad.tar.gz"
        for name, kind in [
            ("", None),
            ("../outside", tarfile.REGTYPE), ("/abs", tarfile.REGTYPE), ("static\\a", tarfile.REGTYPE),
            ("static/hard", tarfile.LNKTYPE), ("static/sym", tarfile.SYMTYPE), ("static/dev", tarfile.CHRTYPE),
            ("backend/entry.py", tarfile.REGTYPE), ("backend/ENTRY.py", tarfile.REGTYPE),
            ("static", tarfile.DIRTYPE), ("static/extra", tarfile.REGTYPE),
        ]:
            with tarfile.open(path, "w:gz") as archive:
                for entry in tree["files"]:
                    info = tarfile.TarInfo(entry["path"])
                    info.size = entry["size"]
                    archive.addfile(info, io.BytesIO((self.root / info.name).read_bytes()))
                if kind is not None:
                    bad = tarfile.TarInfo(name)
                    bad.type = kind
                    if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
                        bad.linkname = "VERSION"
                    archive.addfile(bad, io.BytesIO())
                    if kind == tarfile.DIRTYPE:
                        archive.addfile(bad)
            if kind is None:
                bundle.verify_bundle(path, tree)
                continue
            with self.subTest(path=name, type=kind), self.assertRaises(ValueError):
                bundle.verify_bundle(path, tree)

    def test_linked_archives_and_previous_trees_are_rejected(self):
        record = bundle.build_full(self.root, self.output)
        tree_file = self.output / f"Reroll_{VERSION}_app-tree.json"
        archive = self.output / record["name"]
        tree = bundle.load_tree(tree_file)
        for file in (tree_file, archive):
            link = self.root / file.name
            os.link(file, link)
            with self.assertRaises(ValueError):
                if file == tree_file:
                    bundle.load_tree(link)
                else:
                    bundle.verify_bundle(link, tree)
            link.unlink()
            if os.name != "nt":
                link.symlink_to(file)
                with self.assertRaises(ValueError):
                    if file == tree_file:
                        bundle.load_tree(link)
                    else:
                        bundle.verify_bundle(link, tree)

    def test_checkout_matches_git_executable_bits_on_native_build_hosts(self):
        if not (backend.ROOT / ".git").exists():
            self.skipTest("Git index unavailable")
        tracked = subprocess.check_output(["git", "ls-files", "--stage", "-z", "--", *backend.PROJECT_FILES,
                                           *backend.PROJECT_DIRS, backend.OPTIONAL_TOOLS], cwd=backend.ROOT)
        executable = {line.split(b"\t", 1)[1].decode() for line in tracked.split(b"\0") if line.startswith(b"100755 ")}
        tree = bundle.build_tree(backend.ROOT)
        files = {f["path"] for f in tree["files"]}
        self.assertEqual({f["path"] for f in tree["files"] if f["mode"] == "0755"}, executable & files)
        if shutil.which("node"):
            runtime = self.root / "native"
            runtime.mkdir()
            backend.copy_project(backend.ROOT, runtime)
            actual = subprocess.check_output([
                "node", "--input-type=module", "-e",
                """import {scanDirectoryTree} from './desktop/electron/app-overlay.mjs'
                   console.log(scanDirectoryTree(process.argv[1]).tree_sha256)""", runtime,
            ], cwd=backend.ROOT)
            self.assertEqual(actual.decode().strip(), tree["tree_sha256"])

    def test_windows_ignores_synthesized_exec_bits_on_non_executable_files(self):
        script = self.write("tools/reroll-mcp/installer/Install.cmd", b"@echo off\n")
        if os.name != "nt":
            script.chmod(0o755)
        with patch.object(bundle, "IS_WINDOWS", True), patch.object(bundle, "_windows_modes", return_value={"backend/entry.py": "0755"}):
            tree = bundle.build_tree(self.root)
        modes = {f["path"]: f["mode"] for f in tree["files"]}
        self.assertEqual(modes["tools/reroll-mcp/installer/Install.cmd"], "0644")
        self.assertEqual(modes["backend/entry.py"], "0755")

    def test_limits_and_archive_content_are_checked(self):
        tree = bundle.build_tree(self.root)
        with patch.object(bundle, "MAX_UNPACKED_APP_BYTES", tree["unpacked_bytes"] - 1):
            with self.assertRaises(ValueError):
                bundle.build_full(self.root, self.output)
        self.write("backend/entry.py", b"bad!\n")
        asset = bundle.build_full(self.root, self.output)
        archive = self.output / asset["name"]
        with self.assertRaises(ValueError):
            bundle.verify_bundle(archive, tree)
        with patch.object(bundle, "MAX_APP_BUNDLE_BYTES", asset["size"] - 1), self.assertRaises(ValueError):
            bundle.verify_bundle(archive, bundle.build_tree(self.root))

    def test_cli_builds_and_verifies_full_and_delta_with_explicit_baseline(self):
        def cli(*args):
            return subprocess.check_output([sys.executable, bundle.__file__, *args], cwd=self.root)
        self.write("VERSION", (PREVIOUS + "\n").encode())
        cli("build-tree", "--output", self.output)
        base = self.output / f"Reroll_{PREVIOUS}_app-tree.json"
        self.write("VERSION", (VERSION + "\n").encode())
        cli("build-full", "--output", self.output)
        tree = self.output / f"Reroll_{VERSION}_app-tree.json"
        full = self.output / f"Reroll_{VERSION}_app-bundle.tar.gz"
        cli("verify-bundle", "--tree", tree, "--archive", full, "--version", VERSION)
        delta = json.loads(cli("build-delta", "--base-tree", base, "--base-version", PREVIOUS, "--output", self.output))
        self.assertEqual(delta["changed_count"], 1)
        cli("verify-bundle", "--tree", tree, "--archive", self.output / delta["name"], "--base-tree", base)

    def test_previous_release_selection_uses_all_pages_and_never_skips_a_missing_tree(self):
        def release(value, **overrides):
            return {"tag_name": "desktop-v" + value, "draft": False, "prerelease": False, "assets": [
                {"name": f"Reroll_{value}_app-tree.json", "id": 123, "size": 100, "state": "uploaded"},
            ], **overrides}
        latest = release("2026.12.14.10")
        pages = [[release("2026.12.14.9"), release(PREVIOUS, draft=True), release(PREVIOUS, prerelease=True)],
                 [release(VERSION), release("2026.12.16.3"), release("2026.12.14.99-beta"),
                  release("2026.12.14.03"), release("2026.11.31.8"), latest]]
        self.assertEqual(bundle.previous_release(pages, VERSION), latest)
        for assets in ([], [{"name": "Reroll_2026.12.14.9_app-tree.json"}],
                       [{**latest["assets"][0], "size": 2 * 1024**2 + 1}]):
            pages[-1][-1] = {**latest, "assets": assets}
            with patch("subprocess.run") as gh:
                self.assertFalse(bundle.fetch_base_tree(pages, VERSION, "owner/repo", self.root / "base.json"))
                gh.assert_not_called()
        self.assertIsNone(bundle.previous_release([[]], VERSION))

    def test_fetch_validates_only_the_selected_tree_against_its_release(self):
        self.write("VERSION", (PREVIOUS + "\n").encode())
        tree = bundle.build_tree(self.root)
        data = bundle.canonical_json_bytes(tree) + b"\n"
        asset = {"name": f"Reroll_{PREVIOUS}_app-tree.json", "id": 42, "size": len(data), "state": "uploaded",
                 "digest": "sha256:" + hashlib.sha256(data).hexdigest()}
        release = {"tag_name": "desktop-v" + PREVIOUS, "draft": False, "prerelease": False, "assets": [asset]}
        output = self.root / "previous.json"
        with patch("subprocess.run") as gh:
            def download(argv, *, stdout, check):
                self.assertTrue(check)
                self.assertEqual(argv[-1], "repos/owner/repo/releases/assets/42")
                stdout.write(data)
            gh.side_effect = download
            self.assertTrue(bundle.fetch_base_tree([[release]], VERSION, "owner/repo", output))
            self.assertEqual(output.read_bytes(), data)
            output.unlink()
            asset["digest"] = "sha256:" + "0" * 64
            self.assertFalse(bundle.fetch_base_tree([[release]], VERSION, "owner/repo", output))
            asset.pop("digest")
            release["tag_name"] = "desktop-v2026.12.14.1"
            asset["name"] = "Reroll_2026.12.14.1_app-tree.json"
            self.assertFalse(bundle.fetch_base_tree([[release]], VERSION, "owner/repo", output))
            self.assertFalse(output.exists())

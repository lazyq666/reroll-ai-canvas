import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build_desktop_backend as build


class DesktopBackendBuildTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="reroll build 测试 ")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()

    def write(self, path, contents=""):
        destination = self.root / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(contents, encoding="utf-8")
        return destination

    def link(self, path, target, *, directory=False):
        try:
            path.symlink_to(target, target_is_directory=directory)
        except OSError as error:
            if os.name == "nt" and error.winerror == 1314:
                self.skipTest("Creating symbolic links requires developer mode or an elevated test session")
            raise

    def test_default_runtime_output_is_the_electron_resource(self):
        self.assertEqual(build.DEFAULT_OUTPUT, build.ROOT / "desktop/resources/backend-runtime")
        self.assertEqual(build.build_output(build.DEFAULT_OUTPUT), build.DEFAULT_OUTPUT)

    def test_project_filter_preserves_frontend_and_cli_contract(self):
        for name in build.PROJECT_FILES:
            self.write(f"src/{name}", "2026.12.13.3\n" if name == "VERSION" else "")
        keep = [
            "backend/infinite_canvas/host_identity.py",
            "static/vendor/webawesome/3.10.0/package/dist/index.js",
            "static/frontend-assets.json",
            "resources/image-model-capabilities.json",
            "tools/reroll-mcp/credentials.py",
            "tools/reroll-mcp/installer/Install.command",
        ]
        drop = [
            "backend/.venv/bin/python", "backend/infinite_canvas/__pycache__/cached.pyc",
            "backend/infinite_canvas/old.pyo", "backend/.pytest_cache/result", "backend/.env.local",
            "resources/key.PEM", "resources/local-state/private", "backend/data/secret",
            "tools/reroll-mcp/build/build.py", "tools/reroll-mcp/dist/package",
            "tools/reroll-mcp/tests/fixture.py", "tools/other/cli.py",
        ]
        for path in (*keep, *drop):
            self.write(f"src/{path}")
        output = self.root / "output"
        output.mkdir()
        build.copy_project(self.root / "src", output)
        self.assertTrue(all((output / path).is_file() for path in keep))
        self.assertFalse(any((output / path).exists() for path in drop))
        self.assertEqual(build.project_version(output), "2026.12.13.3")

    def test_copy_rejects_a_linked_project_file(self):
        for name in build.PROJECT_FILES:
            self.write(f"src/{name}", "2026.12.13.3\n")
        source = self.write("src/backend/main.py")
        self.link(source.with_name("secret.py"), self.write("elsewhere/secret"))
        output = self.root / "output"
        output.mkdir()
        with self.assertRaisesRegex(build.BuildError, "Linked project input"):
            build.copy_project(self.root / "src", output)

    def test_verified_links_are_relative_and_stay_inside_runtime(self):
        original = self.write("runtime/python/python3")
        runtime = self.root / "runtime"
        alias = original.with_name("alias")
        self.link(alias, "python3")
        build.scan_tree(runtime, allow_relative_links=True)
        with self.assertRaises(build.BuildError):
            build.scan_tree(runtime, allow_relative_links=False)
        alias.unlink()
        for target in (original, self.write("source/.venv/bin/python"), "missing", "../../runtime/python/python3"):
            with self.subTest(target=target):
                self.link(alias, target)
                with self.assertRaises(build.BuildError):
                    build.scan_tree(runtime, allow_relative_links=True)
                alias.unlink()

    @unittest.skipUnless(os.name == "nt", "Windows directory junctions")
    def test_windows_junctions_are_never_walked(self):
        root = self.root / "runtime"
        root.mkdir()
        unrelated = self.write("unrelated/user-data.txt", "keep me")
        junction = root / "junction"
        subprocess.run(["cmd", "/c", "mklink", "/J", str(junction), str(unrelated.parent)], check=True)
        try:
            with self.assertRaises(build.BuildError):
                build.scan_tree(root, allow_relative_links=True)
            with self.assertRaises(build.BuildError):
                build.clean_output(junction)
            self.assertEqual(unrelated.read_text(), "keep me")
        finally:
            junction.rmdir()

    def test_clean_removes_owned_output_and_refuses_foreign_directories(self):
        code = self.write("source/keep.py", "keep me")
        with self.assertRaises(build.BuildError):
            build.clean_output(code.parent)
        runtime = self.write(f"runtime/{build.MANIFEST}", '{"format": 1}').parent
        unknown = self.write("runtime/do-not-delete.txt")
        with self.assertRaisesRegex(build.BuildError, "Unexpected entries"):
            build.clean_output(runtime)
        unknown.unlink()
        self.write("runtime/python/program")
        build.clean_output(runtime)
        self.assertFalse(runtime.exists())
        self.assertEqual(code.read_text(), "keep me")
        with self.assertRaises(build.BuildError):
            build.build_output(build.ROOT / "backend")

    def test_runtime_lock_excludes_a_second_writer(self):
        output = self.root / "runtime"
        with build.runtime_lock(output):
            with self.assertRaisesRegex(build.BuildError, "Another process"):
                with build.runtime_lock(output):
                    self.fail("two simultaneous runtime writers")
        with build.runtime_lock(output) as locked:
            self.assertEqual(locked, output)

    def test_macos_loader_audit_removes_search_paths_but_refuses_external_dependencies(self):
        file = self.write("python/bin/python3")
        file.write_bytes(bytes.fromhex("cffaedfe"))
        listing = (
            "bin/python3:\nLoad command 1\n"
            "      cmd LC_RPATH\n  cmdsize 32\n    path /opt/build/lib (offset 12)\n"
            "Load command 2\n"
            "      cmd LC_ID_DYLIB\n  cmdsize 48\n    name /DLC/local-id (offset 24)\n"
        )
        with patch.object(build.subprocess, "check_output", return_value=listing) as inspect, \
                patch.object(build.subprocess, "run") as run:
            with self.assertRaisesRegex(build.BuildError, "/opt/build/lib"):
                build.audit_macos_libraries(file.parents[1])
            build.audit_macos_libraries(file.parents[1], remove_build_paths=True)
            self.assertEqual(run.call_count, 2)
            self.assertEqual(run.call_args_list[0].args[0],
                             ["/usr/bin/install_name_tool", "-delete_rpath", "/opt/build/lib", "bin/python3"])
            self.assertEqual(run.call_args_list[1].args[0][:4], ["/usr/bin/codesign", "--force", "--sign", "-"])
            inspect.return_value = listing.replace("LC_ID_DYLIB", "LC_LOAD_DYLIB")
            with self.assertRaisesRegex(build.BuildError, "/DLC/local-id"):
                build.audit_macos_libraries(file.parents[1], remove_build_paths=True)

    def test_archive_extract_preserves_executability_and_materializes_aliases(self):
        archive = self.root / "python.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            binary = tarfile.TarInfo("python/bin/python3.12")
            binary.mode = 0o755
            binary.size = 6
            tar.addfile(binary, io.BytesIO(b"native"))
            alias = tarfile.TarInfo("python/bin/python3")
            alias.type = tarfile.SYMTYPE
            alias.linkname = "python3.12"
            tar.addfile(alias)
        output = self.root / "runtime"
        build.unpack_python(archive, output)
        alias = output / "python/bin/python3"
        self.assertFalse(alias.is_symlink())
        self.assertEqual(alias.read_bytes(), b"native")
        self.assertTrue(os.access(alias, os.X_OK))

    def test_archive_rejects_path_traversal(self):
        archive = self.root / "bad.tar.gz"
        with tarfile.open(archive, "w:gz") as tar:
            tar.addfile(tarfile.TarInfo("python/../../unexpected"))
        with self.assertRaises(build.BuildError):
            build.unpack_python(archive, self.root / "runtime")
        self.assertFalse((self.root / "unexpected").exists())

    def test_verify_invokes_runtime_python_from_a_clean_directory_and_environment(self):
        target = build.native_target("Darwin", "arm64")
        runtime = self.root / "runtime"
        interpreter, site_packages = build.python_paths(runtime, target)
        self.write("runtime/VERSION", "2026.12.13.3\n")
        for name in (
            "backend/infinite_canvas/__main__.py", "static/frontend-assets.json", "resources/image.json",
            "LICENSE", "THIRD_PARTY_NOTICES.md", "requirements.lock.txt",
            "licenses/python-build-standalone/LICENSE.cpython.txt", "licenses/flatbuffers-25.12.19/LICENSE",
        ):
            self.write(f"runtime/{name}")
        self.write("runtime/python/bin/python3").chmod(0o755)
        (runtime / build.MANIFEST).write_text(json.dumps(build.provenance(runtime, target)))
        poisoned = {"VIRTUAL_ENV": "outside", "PYTHONPATH": "source", "PYTHONHOME": "outside",
                    "PYTHONUSERBASE": "outside", "DYLD_LIBRARY_PATH": "outside"}
        with patch.dict(os.environ, poisoned), patch.object(build, "native_target", return_value=target), \
                patch.object(build, "audit_macos_libraries"), \
                patch.object(build.subprocess, "run") as run:
            build.verify_runtime(runtime)
            args, kwargs = run.call_args
            self.assertEqual(args[0][:4], [str(interpreter), "-I", "-B", "-c"])
            self.assertEqual(args[0][-3:], [str(runtime), build.PYTHON_VERSION, str(site_packages)])
            self.assertTrue(poisoned.keys().isdisjoint(kwargs["env"]))
            self.assertEqual(kwargs["env"]["HOME"], kwargs["env"]["CFFIXED_USER_HOME"])
            self.assertEqual(Path(kwargs["env"]["INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT"]).parent,
                             kwargs["cwd"])
            self.assertNotEqual(kwargs["cwd"], runtime)
            self.assertTrue(kwargs["check"])

    def test_windows_redist_selection_requires_complete_runtime(self):
        for name in build.WINDOWS_CRT:
            self.write(f"redist/14.45.1/x64/Microsoft.VC145.CRT/{name}")
        self.write("redist/14.46.0/x64/Microsoft.VC145.CRT/msvcp140.dll")
        self.assertFalse(build.windows_dll_sources(self.root / "redist"))
        self.write(f"redist/14.45.1/x64/Microsoft.VC145.OpenMP/{build.WINDOWS_OPENMP}")
        files = build.windows_dll_sources(self.root / "redist")
        self.assertEqual(set(files), {*build.WINDOWS_CRT, build.WINDOWS_OPENMP})
        self.assertTrue(all("14.45.1" in path.parts for path in files.values()))

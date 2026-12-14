import hashlib
import os
import shutil
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from infinite_canvas.app import create_app
from infinite_canvas.bootstrap import create_default_application
from infinite_canvas.device_cache import application_cache_directory
from infinite_canvas.installation import (
    installation_directory,
    installation_identity,
)
from infinite_canvas.runtime import ApplicationRuntime, RuntimeStartup
from infinite_canvas.workspace_storage import application_state_directory
from tests.runtime_env import unload_main


INSTALLATION_ENV = "INFINITE_CANVAS_INSTALLATION_ID"
ROOT = Path(__file__).resolve().parents[1]


class InstallationScopeTests(unittest.TestCase):
    def test_explicit_identity_is_exact_and_only_absence_uses_the_path(self):
        project = ROOT / "backend" / ".."
        with mock.patch.dict(os.environ):
            os.environ.pop(INSTALLATION_ENV, None)
            self.assertEqual(
                hashlib.sha256(str(ROOT).encode("utf-8")).hexdigest()[:24],
                installation_identity(project),
            )
            valid = "0123456789abcdef01234567"
            os.environ[INSTALLATION_ENV] = valid
            self.assertEqual(valid, installation_identity(project))
            self.assertEqual(valid, installation_directory(ROOT, project).name)
            for value in ("", " ", valid.upper(), valid[1:], valid + "0",
                          " " + valid, valid + " ", valid + "\n", "g" * 24):
                with self.subTest(value=value), self.assertRaisesRegex(ValueError, INSTALLATION_ENV):
                    os.environ[INSTALLATION_ENV] = value
                    installation_identity(project)

    def test_project_directories_have_stable_distinct_installation_scopes(self):
        root = Path("/tmp/infinite-canvas")
        first = Path("/tmp/infinite-canvas-one")
        second = Path("/tmp/infinite-canvas-two")

        self.assertEqual(
            installation_identity(first), installation_identity(first)
        )
        self.assertNotEqual(
            installation_identity(first), installation_identity(second)
        )
        self.assertEqual(
            installation_directory(root, first).parent,
            root.resolve() / "installations",
        )

    def test_default_device_state_is_scoped_but_explicit_override_is_exact(self):
        first = Path("/tmp/infinite-canvas-one")
        second = Path("/tmp/infinite-canvas-two")
        with mock.patch.dict(os.environ, {}, clear=True):
            first_state = application_state_directory(first)
            second_state = application_state_directory(second)
            shared_root = application_state_directory()

        self.assertNotEqual(first_state, second_state)
        self.assertEqual(first_state.parent, shared_root / "installations")
        self.assertEqual(second_state.parent, shared_root / "installations")

        with tempfile.TemporaryDirectory() as temporary:
            with mock.patch.dict(
                os.environ,
                {"INFINITE_CANVAS_STATE_DIR": temporary},
                clear=True,
            ):
                self.assertEqual(
                    application_state_directory(first), Path(temporary).resolve()
                )

    def test_runtime_status_exposes_installation_identity(self):
        async def initialize():
            return RuntimeStartup(application=lambda *_args: None)

        with tempfile.TemporaryDirectory() as temporary:
            runtime = ApplicationRuntime(
                initializer=initialize,
                local_state_dir=Path(temporary) / "state",
                version="test",
            )
            app = create_app(runtime, installation_id="installation-test")
            with TestClient(app) as client:
                payload = client.get("/api/runtime/status").json()

        self.assertEqual(payload["installation_id"], "installation-test")


class DesktopInstallationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(mock.patch.dict(os.environ, {
            "HOME": str(self.root),
            "USERPROFILE": str(self.root),
            "LOCALAPPDATA": str(self.root),
            "XDG_STATE_HOME": str(self.root / "state"),
            "XDG_CACHE_HOME": str(self.root / "cache"),
            "INFINITE_CANVAS_FAST_TEST_KDF": "1",
            "INFINITE_CANVAS_DESKTOP_CONTROL_DIR": str(self.root / "control"),
        }))
        for key in ("STATE_DIR", "INSTANCE_STATE_DIR", "CACHE_DIR", "TEAM_ID", "TEAM_NAME",
                    "WORKSPACE_DIR", "INSTALLATION_ID"):
            os.environ.pop("INFINITE_CANVAS_" + key, None)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.embedded = self.root / "backend-runtime"
        self.identity = installation_identity(self.embedded)
        unload_main()
        self.addCleanup(unload_main)

    @contextmanager
    def boot(self, project, version):
        # Load the actual legacy entry point from each bundle, including its __file__.
        (project / "backend").mkdir(parents=True)
        (project / "static").mkdir()
        shutil.copy2(ROOT / "backend/main.py", project / "backend/main.py")
        shutil.copytree(ROOT / "resources", project / "resources")
        (project / "VERSION").write_text(version + "\n", encoding="utf-8")
        os.environ["INFINITE_CANVAS_PROJECT_DIR"] = str(project)
        app, runtime, _ = create_default_application(lan_port=4367)
        try:
            with mock.patch.object(sys, "path", [str(project / "backend"), *sys.path]), TestClient(app) as client:
                client.portal.call(runtime.start)
                status = client.get("/api/runtime/status").raise_for_status().json()
                self.assertEqual(version, status["app_version"])
                self.assertEqual(4367, status["lan_port"])
                self.assertEqual(self.identity, status["installation_id"])
                self.assertEqual(application_state_directory(self.embedded), runtime.local_state_dir)
                self.assertEqual(application_cache_directory(self.embedded), application_cache_directory(project))
                yield client, status
        finally:
            unload_main()

    def setup_session(self):
        with self.boot(self.embedded, "2026.12.14.1") as (client, original):
            self.assertEqual("setup_required", original["stage"])
            client.post("/api/setup", json={
                "username": "owner", "password": "fixture-password",
                "workspace_directory": str(self.workspace),
            }).raise_for_status()
            session = client.cookies["ic_session"]
        return session, original

    def assert_bundle_switch_preserves_session(self):
        session, original = self.setup_session()
        os.environ[INSTALLATION_ENV] = self.identity
        with self.boot(self.root / "updated", "2026.12.14.2") as (client, current):
            self.assertEqual("ready", current["stage"])
            self.assertEqual(original["team_id"], current["team_id"])
            client.cookies.set("ic_session", session)
            self.assertEqual("owner", client.get("/api/auth/me").raise_for_status().json()["user"]["username"])
            self.assertTrue(client.get("/api/admin/onboarding").raise_for_status().json()["pending"])
            self.assertFalse(client.get("/api/setup/status").raise_for_status().json()["required"])

    def test_bundle_switch_retains_cookie_and_pending_onboarding(self):
        os.environ[INSTALLATION_ENV] = self.identity
        self.assert_bundle_switch_preserves_session()

    def test_first_upgrade_retains_onboarding_from_matching_legacy_checkout(self):
        self.assert_bundle_switch_preserves_session()

    def test_desktop_refuses_source_writes_while_standalone_can_still_restore(self):
        os.environ[INSTALLATION_ENV] = self.identity
        session, _ = self.setup_session()
        project = self.root / "update"
        backup = self.workspace / "data/update_backups/old"
        (backup / "static").mkdir(parents=True)
        (backup / "backend").mkdir()
        (backup / "static/old.txt").write_text("backup")
        (backup / "backend/main.py").write_text("old python")
        with self.boot(project, "2026.12.14.2") as (client, _):
            client.cookies.set("ic_session", session)
            code = project / "backend/main.py"
            original = code.read_bytes()
            tokens = project / "static/css/design-tokens.css"
            tokens.parent.mkdir()
            css = ":root {\n  --ui-palette-white: #fff;\n}"
            tokens.write_text(css)
            endpoint = "/api/admin/design-tokens"
            revision = client.get(endpoint).raise_for_status().json()["revision"]
            change = {"expected_revision": revision, "changes": [
                {"name": "--ui-palette-white", "value": "#aaa"}
            ]}
            rollback = "/api/update-rollback"
            for control in (str(self.root / "control"), ""):
                os.environ["INFINITE_CANVAS_DESKTOP_CONTROL_DIR"] = control
                self.assertEqual(410, client.put(endpoint, json=change).status_code)
                self.assertEqual(410, client.post(rollback, json={"name": "old"}).status_code)
                self.assertEqual(410, client.post("/api/update-from-github", json={}).status_code)
                self.assertEqual(css, tokens.read_text())
                self.assertEqual(original, code.read_bytes())
                self.assertFalse((project / "static/old.txt").exists())
            os.environ.pop("INFINITE_CANVAS_DESKTOP_CONTROL_DIR")
            client.put(endpoint, json=change).raise_for_status()
            self.assertIn("#aaa", tokens.read_text())
            client.post(rollback, json={"name": "old"}).raise_for_status()
            self.assertEqual("backup", (project / "static/old.txt").read_text())
            self.assertEqual("old python", code.read_text())


if __name__ == "__main__":
    unittest.main()

import asyncio
import ctypes
import os
import subprocess
import sys
import tempfile
import unittest
from ctypes import wintypes
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from uuid import UUID, uuid4

from fastapi import FastAPI
from fastapi.testclient import TestClient

from infinite_canvas import __main__ as application_main
from infinite_canvas.bootstrap import LegacyInitializer, create_default_application
from infinite_canvas.installation import installation_identity
from infinite_canvas.runtime import RuntimeStartup
from infinite_canvas.workspace_storage import WorkspaceStorage, WorkspaceStorageError
from tests.runtime_env import unload_main


ROOT = Path(__file__).resolve().parents[1]
STATUS = "/api/runtime/status"


class DesktopRuntimeStatusTests(unittest.TestCase):
    def setUp(self):
        temporary = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.project = temporary / "application"
        self.project.mkdir()
        self.project.joinpath("VERSION").write_text("2026.12.13.63\n", encoding="utf-8")
        self.state = temporary / "state"
        self.team_id = str(uuid4())
        self.enterContext(patch.dict(os.environ, {
            "INFINITE_CANVAS_PROJECT_DIR": str(self.project),
            "INFINITE_CANVAS_STATE_DIR": str(self.state),
            "INFINITE_CANVAS_TEAM_ID": self.team_id,
            "INFINITE_CANVAS_TEAM_NAME": "",
            "INFINITE_CANVAS_PORT": "4321",
        }))

    def test_public_status_includes_host_metadata_through_the_runtime_stages(self):
        for stage in ("setup_required", "ready", "recovery_required"):
            async def initialize(_initializer):
                if stage == "recovery_required":
                    raise WorkspaceStorageError("private path", code="test_recovery")
                return RuntimeStartup(
                    application=FastAPI(),
                    setup_required=stage == "setup_required",
                    unavailable_features=("fixture",),
                )

            with self.subTest(stage=stage), patch.object(LegacyInitializer, "__call__", initialize):
                app, runtime, _ = create_default_application(lan_port=4322)
                metadata = {
                    "installation_id": installation_identity(self.project),
                    "team_id": self.team_id,
                    "team_name": "",
                    "app_version": "2026.12.13.63",
                    "lan_port": 4322,
                }

                with TestClient(app) as client:
                    client.portal.call(runtime.start)
                    payload = client.get(STATUS).raise_for_status().json()
                    self.assertEqual(stage, payload["stage"])
                    self.assertEqual({**runtime.status().public(), **metadata}, payload)

    def test_starting_status_uses_persisted_identity_without_reloading_every_poll(self):
        os.environ["INFINITE_CANVAS_TEAM_NAME"] = "Studio"
        app, runtime, _ = create_default_application()
        self.assertFalse(self.state.exists())
        # A client without lifespan also sees the identity while starting.
        client = TestClient(app, client=("192.0.2.42", 50000))
        original = client.get(STATUS).raise_for_status().json()
        self.assertEqual("starting", original["stage"])
        self.assertEqual({
            **runtime.status().public(),
            "installation_id": installation_identity(self.project),
            "team_id": self.team_id,
            "team_name": "Studio",
            "app_version": "2026.12.13.63",
            "lan_port": 4321,
        }, original)
        os.environ["INFINITE_CANVAS_TEAM_NAME"] = "Only on the next boot"
        with patch(
            "infinite_canvas.app.load_host_identity",
            side_effect=AssertionError("identity reloaded"),
        ):
            self.assertEqual(original, client.get(STATUS).json())
            diagnostic = client.get(STATUS, params={"include_event_loop_lag": "true"})
            self.assertIn("event_loop_lag", diagnostic.json())

    def test_application_without_a_supplied_or_configured_port_returns_null(self):
        os.environ.pop("INFINITE_CANVAS_PORT")
        os.environ.pop("INFINITE_CANVAS_TEAM_ID")
        app, _, _ = create_default_application()

        payload = TestClient(app).get(STATUS).raise_for_status().json()

        self.assertIsNone(payload["lan_port"])
        self.assertEqual(4, UUID(payload["team_id"]).version)

    def test_server_and_status_use_the_same_resolved_port(self):
        with (
            patch.dict(os.environ, {"INFINITE_CANVAS_HOST": "::", "INFINITE_CANVAS_PORT": "49321"}),
            patch.object(
                application_main, "create_default_application", wraps=create_default_application
            ) as factory,
            patch.object(application_main.uvicorn, "Server") as server,
        ):
            async def serve_once():
                return None

            server.return_value.serve = serve_once
            self.assertEqual(0, asyncio.run(application_main.serve()))

        factory.assert_called_once_with(cli_service_url="http://[::1]:49321", lan_port=49321)
        config = server.call_args.args[0]
        payload = TestClient(config.app).get(STATUS).raise_for_status().json()
        self.assertEqual(49321, config.port)
        self.assertEqual(config.port, payload["lan_port"])

    def test_port_environment_requires_an_integer_in_the_valid_range(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertEqual(3000, application_main._server_port())
        for value, port in (("", 3000), ("1", 1), (" 4321 ", 4321), ("65535", 65535)):
            with self.subTest(value=value), patch.dict(os.environ, {"INFINITE_CANVAS_PORT": value}):
                self.assertEqual(port, application_main._server_port())
        for value in (" ", "nope", "4.321", "0", "-1", "65536"):
            with self.subTest(value=value), patch.dict(os.environ, {"INFINITE_CANVAS_PORT": value}):
                with self.assertRaisesRegex(ValueError, "INFINITE_CANVAS_PORT"):
                    application_main._server_port()
                with self.assertRaisesRegex(ValueError, "INFINITE_CANVAS_PORT"):
                    create_default_application()


class SupervisorProcessTests(unittest.TestCase):
    def setUp(self):
        self.addCleanup(application_main._windows_process_api.cache_clear)

    def test_native_process_probe_observes_a_live_child_and_its_exit(self):
        with subprocess.Popen(
            [sys.executable, "-c", "import sys; sys.stdin.read()"],
            stdin=subprocess.PIPE,
        ) as child:
            self.assertTrue(application_main._process_alive(child.pid))
            child.communicate(timeout=5)
            self.assertFalse(application_main._process_alive(child.pid))

    def test_posix_probe_distinguishes_missing_process_and_permission(self):
        for error, alive in (
            (None, True),
            (ProcessLookupError(), False),
            (PermissionError(), True),
            (OSError(), False),
        ):
            with self.subTest(error=error):
                kill = Mock(side_effect=error)
                with patch.object(application_main, "os", SimpleNamespace(name="posix", kill=kill)):
                    self.assertIs(alive, application_main._process_alive(12345))
                kill.assert_called_once_with(12345, 0)

    def test_windows_probe_uses_pointer_sized_handles_and_closes_them(self):
        handle = 0x123456789ABC
        for result, last_error, alive in (
            (258, 0, True),
            (0, 0, False),
            (0xFFFFFFFF, 5, True),
            (0xFFFFFFFF, 6, False),
        ):
            with self.subTest(result=result, last_error=last_error):
                application_main._windows_process_api.cache_clear()
                kernel = Mock()
                kernel.OpenProcess.return_value = handle
                kernel.WaitForSingleObject.return_value = result
                kill = Mock()
                with (
                    patch.object(application_main, "os", SimpleNamespace(name="nt", kill=kill)),
                    patch.object(ctypes, "WinDLL", return_value=kernel, create=True) as load,
                    patch.object(ctypes, "get_last_error", return_value=last_error, create=True),
                ):
                    self.assertIs(alive, application_main._process_alive(12345))

                kill.assert_not_called()
                load.assert_called_once_with("kernel32", use_last_error=True)
                self.assertIs(wintypes.HANDLE, kernel.OpenProcess.restype)
                self.assertEqual(wintypes.HANDLE, kernel.WaitForSingleObject.argtypes[0])
                self.assertEqual(wintypes.HANDLE, kernel.CloseHandle.argtypes[0])
                kernel.OpenProcess.assert_called_once_with(0x00100000, False, 12345)
                kernel.WaitForSingleObject.assert_called_once_with(handle, 0)
                kernel.CloseHandle.assert_called_once_with(handle)

    def test_windows_open_failure_preserves_permission_semantics(self):
        for last_error, alive in ((5, True), (87, False)):
            with self.subTest(last_error=last_error):
                application_main._windows_process_api.cache_clear()
                kernel = Mock()
                kernel.OpenProcess.return_value = None
                kill = Mock()
                with (
                    patch.object(application_main, "os", SimpleNamespace(name="nt", kill=kill)),
                    patch.object(ctypes, "WinDLL", return_value=kernel, create=True),
                    patch.object(ctypes, "get_last_error", return_value=last_error, create=True),
                ):
                    self.assertIs(alive, application_main._process_alive(12345))
                kill.assert_not_called()
                kernel.WaitForSingleObject.assert_not_called()
                kernel.CloseHandle.assert_not_called()

    def test_invalid_supervisor_pid_does_not_probe_a_process_group_or_wrap(self):
        values = ("", "none", "-1", "0", str(os.getpid()), str(2**32 + 1))
        for value in values:
            environment = {application_main.SUPERVISOR_PID_ENV: value}
            with self.subTest(value=value), patch.dict(os.environ, environment):
                self.assertIsNone(application_main._supervisor_pid())
        for name in ("posix", "nt"):
            process_api = SimpleNamespace(name=name, kill=Mock())
            with self.subTest(name=name), patch.object(application_main, "os", process_api):
                self.assertFalse(application_main._process_alive(-1))
                self.assertFalse(application_main._process_alive(2**32 + 1))
                process_api.kill.assert_not_called()


class DesktopWorkspacePreselectionTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.state = self.root / "state"
        self.selected = self.root / "desktop selection"
        self.selected.mkdir()
        self.storage = WorkspaceStorage(ROOT, state_dir=self.state)
        self.enterContext(patch.dict(os.environ, {
            "INFINITE_CANVAS_PROJECT_DIR": str(ROOT),
            "INFINITE_CANVAS_STATE_DIR": str(self.state),
            "INFINITE_CANVAS_CACHE_DIR": str(self.root / "cache"),
            "INFINITE_CANVAS_INSTANCE_STATE_DIR": str(self.root / "instance"),
            "INFINITE_CANVAS_WORKSPACE_DIR": str(self.selected),
            "INFINITE_CANVAS_PORT": "",
            "INFINITE_CANVAS_FAST_TEST_KDF": "1",
        }))
        unload_main()
        self.addCleanup(unload_main)
        self.owner = {"username": "owner", "password": "fixture-password", "display_name": "Owner"}

    def test_desktop_choice_flows_through_normal_first_setup_without_a_picker(self):
        app, runtime, _ = create_default_application()
        selection = {"workspace_directory": str(self.selected)}
        inspect_url = "/api/setup/inspect-workspace"
        with TestClient(app) as local_client:
            self.assertEqual("setup_required", local_client.portal.call(runtime.start).stage.value)
            self.assertFalse(self.storage.has_configuration())
            self.assertEqual([], list(self.selected.iterdir()))
            self.assertNotIn(str(self.selected), local_client.get(STATUS).text)

            remote_client = TestClient(app, client=("192.0.2.42", 50000))
            self.assertNotIn(
                "configured_workspace_directory",
                remote_client.get("/api/setup/status").raise_for_status().json(),
            )
            self.assertNotIn(
                "configured_workspace_directory",
                local_client.get("/api/setup/status", headers={"Sec-Fetch-Site": "cross-site"})
                .raise_for_status().json(),
            )
            self.assertEqual(403, remote_client.post(inspect_url, json=selection).status_code)
            cross_site = local_client.post(
                inspect_url, json=selection, headers={"Sec-Fetch-Site": "cross-site"}
            )
            self.assertEqual(403, cross_site.status_code)

            inspected = local_client.post(inspect_url, json=selection).raise_for_status().json()
            self.assertEqual("create_admin", inspected["next_step"])
            self.assertEqual([], list(self.selected.iterdir()))
            self.assertFalse(self.storage.has_configuration())

            response = local_client.post("/api/setup", json={**self.owner, **selection})
            self.assertEqual("admin", response.raise_for_status().json()["user"]["role"])
            self.assertEqual(self.selected, self.storage.paths().data_dir.parent)

    def test_desktop_choice_rejects_source_overlap_and_incomplete_cloud_workspace(self):
        (self.selected / "data").mkdir()
        (self.selected / "assets").mkdir()
        manifest = self.selected / "data" / "storage-authority.json"
        manifest.write_text('{"canvas":"turso"}', encoding="utf-8")
        app, runtime, _ = create_default_application()
        with TestClient(app) as client:
            self.assertEqual("setup_required", client.portal.call(runtime.start).stage.value)
            for directory, code in (
                (ROOT, "workspace_source_repository_overlap"),
                (self.selected, "workspace_local_copy_required"),
            ):
                with self.subTest(directory=directory):
                    selection = {"workspace_directory": str(directory)}
                    inspected = client.post("/api/setup/inspect-workspace", json=selection)
                    self.assertEqual(code, inspected.raise_for_status().json()["message_code"])
                    response = client.post("/api/setup", json={**self.owner, **selection})
                    self.assertEqual(409, response.status_code)

        self.assertFalse(self.storage.has_configuration())
        self.assertEqual([manifest], list((self.selected / "data").iterdir()))

    def test_desktop_choice_cannot_replace_an_unavailable_saved_workspace(self):
        self.storage.remember_parent(self.root / "unavailable workspace")
        saved = self.storage.settings_file.read_bytes()
        app, runtime, _ = create_default_application()

        with TestClient(app) as client:
            self.assertEqual("recovery_required", client.portal.call(runtime.start).stage.value)
            payload = {**self.owner, "workspace_directory": str(self.selected)}
            self.assertEqual(503, client.post("/api/setup", json=payload).status_code)

        self.assertEqual(saved, self.storage.settings_file.read_bytes())
        self.assertEqual([], list(self.selected.iterdir()))

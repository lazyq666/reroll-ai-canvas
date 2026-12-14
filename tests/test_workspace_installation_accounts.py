import hashlib
import importlib
import json
import os
import sqlite3
import stat
import tempfile
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from infinite_canvas.auth_system import AuthSystem
from infinite_canvas.bootstrap import create_default_application
from infinite_canvas import legacy_installation_accounts as legacy_accounts
from infinite_canvas.workspace import WorkspaceInspection
from infinite_canvas.workspace_storage import WorkspaceStorageError
from tests.runtime_env import unload_main


def write_json(path, payload):
    path.write_text(json.dumps(payload), encoding="utf-8")


def manifest(root):
    return {
        str(path.relative_to(root)): (
            path.stat().st_mtime_ns,
            stat.S_IMODE(path.stat().st_mode),
            hashlib.sha256(path.read_bytes()).digest() if path.is_file() else None,
        )
        for path in (root, *root.rglob("*"))
    }


class WorkspaceInstallationAccountsTests(unittest.TestCase):
    password = "synthetic-fixture-password"

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="reroll-legacy-accounts-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.installations = self.root / "old-installations"
        self.installations.mkdir()
        self.state = self.installations / "current"
        self.workspace = self.root / "chosen-workspace"
        (self.workspace / "data").mkdir(parents=True)
        (self.workspace / "assets").mkdir()
        self.workspace_id = str(uuid.uuid4())
        write_json(self.workspace / ".infinite-canvas-workspace.json", {
            "workspace_id": self.workspace_id,
        })
        self.environment = patch.dict(os.environ, {
            "INFINITE_CANVAS_STATE_DIR": str(self.state),
            "INFINITE_CANVAS_INSTANCE_STATE_DIR": "",
            "INFINITE_CANVAS_CACHE_DIR": str(self.root / "cache"),
            "INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT": str(self.installations),
            "INFINITE_CANVAS_FAST_TEST_KDF": "1",
            "AUTH_COOKIE_SECURE": "0",
        })
        self.environment.start()
        self.addCleanup(self.environment.stop)
        unload_main()
        self.addCleanup(unload_main)
        self.main = importlib.import_module("main")
        self.restarts = []
        self.main.install_runtime_control(self.restart)
        self.client = TestClient(self.main.app)
        self.addCleanup(self.client.close)

    def restart(self, *, cancel_active=False):
        self.restarts.append(cancel_active)
        return {"stage": "stopping"}

    def install(self, name, *, identity=None, path=None, flat=False, role="admin"):
        directory = self.installations / name
        directory.mkdir(exist_ok=True)
        if identity is not None:
            write_json(directory / "workspace-identity.json", {"workspace_id": identity})
        if path is not None:
            write_json(directory / "workspace-storage.json", {"parent_dir": str(path)})
        database = (directory if flat else directory / "instance-state") / "auth.db"
        auth = AuthSystem(database)
        if role:
            auth.create_user(username=f"owner-{name}", password=self.password, role=role)
        return directory, auth

    def post(self, endpoint, **payload):
        return self.client.post(f"/api/setup/{endpoint}", json={
            "workspace_directory": str(self.workspace), **payload,
        })

    def create_admin(self):
        return self.client.post("/api/setup", json={
            "workspace_directory": str(self.workspace),
            "username": "replacement-owner",
            "password": self.password,
        })

    def legacy_root(self, directory, *, nested=True):
        directory.mkdir(parents=True)
        write_json(directory / "workspace-identity.json", {"workspace_id": self.workspace_id})
        write_json(directory / "workspace-storage.json", {"version": 1, "parent_dir": str(self.workspace)})
        for name, contents in (
            ("api.env", b"LAZ254_ROOT_FIXTURE=synthetic-value\n"),
            ("provider-connections.json", b'{"version":1,"connections":[{"id":"fixture",'
             b'"base_url":"https://fixture.invalid/v1"}],"unclassified":{}}'),
        ):
            (directory / name).write_bytes(contents)
        for database, prefix, count, modified in (
            (directory / "instance-state" / "auth.db", "root", 16, 10),
            (directory / "auth.db", "old-copy", 11, 20),
        ):
            auth = AuthSystem(database)
            for index in range(count):
                auth.create_user(username=f"{prefix}-{index:02}", password=self.password,
                                 role="admin" if index == 0 else "designer")
            os.utime(database, (modified, modified))
        if nested:
            for name in ("a" * 24, "b" * 24):
                child = directory / "installations" / name
                child.mkdir(parents=True)
                write_json(child / "workspace-identity.json", {"workspace_id": self.workspace_id})
                write_json(child / "workspace-storage.json", {"parent_dir": str(self.workspace)})
            AuthSystem(directory / "installations" / ("a" * 24) / "instance-state" / "auth.db")
        return directory

    def test_default_root_imports_preferred_accounts_into_empty_trial_state(self):
        home = self.root / "legacy-home"
        source = self.legacy_root(home / "Library" / "Application Support" / "Infinite Canvas")
        write_json(self.workspace / "data" / "api_providers.json", [
            {"id": "fixture", "name": "Fixture provider", "protocol": "openai", "chat_models": ["fixture-model"]},
        ])
        before = manifest(source)
        target = self.main.INSTANCE_STATE.auth_database
        with closing(sqlite3.connect(target)) as db:
            self.assertEqual((0,), db.execute("SELECT COUNT(*) FROM users").fetchone())
        self.assertFalse(self.main.WORKSPACE_STORAGE.settings_file.exists())
        self.assertEqual(b"", (self.state / "api.env").read_bytes())

        with (
            patch.dict(os.environ, {"HOME": str(home), "USERPROFILE": str(home)}),
            patch("infinite_canvas.workspace_storage.platform.system", return_value="Darwin"),
        ):
            os.environ.pop("INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT")
            inspection = self.post("inspect-workspace")
            self.assertEqual(200, inspection.status_code, inspection.text)
            summary = inspection.json()
            self.assertEqual(("login", "existing_installation", 16, True), (
                summary["next_step"], summary.get("account_source"), summary.get("account_count"),
                summary.get("has_model_config"),
            ))
            self.assertEqual(before, manifest(source))
            self.assertEqual(409, self.create_admin().status_code)
            opened = self.post("open-workspace")
            self.assertEqual(200, opened.status_code, opened.text)

        with closing(sqlite3.connect(target)) as db:
            self.assertEqual([(f"root-{index:02}", "admin" if index == 0 else "designer") for index in range(16)],
                             db.execute("SELECT username, role FROM users ORDER BY username").fetchall())
        for name in ("api.env", "provider-connections.json"):
            self.assertEqual((source / name).read_bytes(), (self.state / name).read_bytes())
        self.assertEqual([False], self.restarts)

        unload_main()
        restarted = importlib.import_module("main")
        self.assertEqual(self.workspace, restarted.WORKSPACE_SERVICE.current().directory)
        with TestClient(restarted.app) as client:
            login = client.post("/api/auth/login", json={"username": "root-00", "password": self.password})
            self.assertEqual(200, login.status_code)
            self.assertEqual("admin", client.get("/api/auth/me").json()["user"]["role"])
        provider = next(provider for provider in restarted.load_api_providers() if provider["id"] == "fixture")
        self.assertEqual("https://fixture.invalid/v1", provider["base_url"])
        self.assertEqual(["fixture-model"], provider["chat_models"])
        for name in ("api.env", "provider-connections.json"):
            self.assertEqual((source / name).read_bytes(), (self.state / name).read_bytes())
        self.assertEqual(before, manifest(source), "import must preserve all legacy files and their mtimes")

    def test_explicit_old_root_prefers_instance_database_to_newer_flat_copy(self):
        source = self.legacy_root(self.root / "old-profile", nested=False)
        canonical = source / "instance-state" / "auth.db"
        with closing(sqlite3.connect(canonical)) as db, db:
            db.execute("DELETE FROM users WHERE role != 'admin'")
        os.utime(canonical, (10, 10))
        with patch.dict(os.environ, {"INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT": str(source)}):
            summary = self.post("inspect-workspace").json()
            self.assertEqual(("login", "existing_installation", 1), (
                summary["next_step"], summary.get("account_source"), summary.get("account_count"),
            ))
            self.assertEqual(200, self.post("open-workspace").status_code)
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("root-00", self.password))
        self.assertIsNone(self.main.AUTH_SYSTEM.authenticate("old-copy-00", self.password))

    def test_windows_and_linux_default_state_roots_are_candidates(self):
        home = self.root / "platform-home"
        local_appdata = home / "AppData" / "Local"
        cases = (
            ("Windows", local_appdata / "Infinite Canvas"),
            ("Linux", home / ".local" / "state" / "infinite-canvas"),
        )
        for platform, directory in cases:
            with (
                self.subTest(platform=platform),
                patch.dict(os.environ, {"HOME": str(home), "USERPROFILE": str(home),
                                        "LOCALAPPDATA": str(local_appdata), "XDG_STATE_HOME": ""}),
            ):
                source = self.legacy_root(directory, nested=False)
                os.environ.pop("INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT")
                before = manifest(source)
                with patch("infinite_canvas.workspace_storage.platform.system", return_value=platform):
                    platform_root = legacy_accounts.default_application_state_root()
                self.assertEqual(source, platform_root)
                with patch.object(legacy_accounts, "default_application_state_root", return_value=platform_root):
                    summary = self.post("inspect-workspace").json()
                self.assertEqual(("login", "existing_installation", 16), (
                    summary["next_step"], summary.get("account_source"), summary.get("account_count"),
                ))
                self.assertEqual(before, manifest(source))

    def test_explicit_state_root_with_installations_includes_the_root(self):
        source = self.legacy_root(self.root / "wrapped-profile")
        with patch.dict(os.environ, {"INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT": str(source)}):
            summary = self.post("inspect-workspace").json()
        self.assertEqual(("login", 16), (summary["next_step"], summary.get("account_count")))

    def test_explicit_container_excludes_non_installations_links_and_the_parent_root(self):
        source = self.legacy_root(self.root / "legacy-profile")
        container = source / "installations"
        write_json(container / "workspace-identity.json", {"workspace_id": self.workspace_id})
        write_json(container / "workspace-storage.json", {"parent_dir": str(self.workspace)})
        AuthSystem(container / "auth.db").create_user(
            username="unexpected-container-owner", password=self.password, role="admin",
        )
        for name in ("installations", "instance-state", "cache", "runtime", "data", "assets", "logs"):
            directory = container / name
            directory.mkdir()
            write_json(directory / "workspace-identity.json", {"workspace_id": self.workspace_id})
            AuthSystem(directory / "auth.db").create_user(
                username=f"unexpected-{name}", password=self.password, role="admin",
            )
        outside, _ = self.install("outside-scope", identity=self.workspace_id)
        (container / "linked-install").symlink_to(outside, target_is_directory=True)
        (self.root / "linked-parent").symlink_to(source, target_is_directory=True)

        for root in (container, self.root / "linked-parent" / "installations"):
            with (
                self.subTest(root=root.name),
                patch.dict(os.environ, {"INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT": str(root)}),
                patch.object(legacy_accounts, "default_application_state_root", side_effect=AssertionError),
            ):
                summary = self.post("inspect-workspace").json()
                self.assertEqual("create_admin", summary["next_step"])
                self.assertNotIn("account_source", summary)

    def test_current_target_is_not_read_as_an_explicit_installation(self):
        self.install("current", identity=self.workspace_id, path=self.workspace, flat=True)
        with (
            patch.dict(os.environ, {"INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT": str(self.state)}),
            patch.object(legacy_accounts, "_installation_match", side_effect=AssertionError),
        ):
            self.assertEqual("create_admin", self.post("inspect-workspace").json()["next_step"])

    def test_installation_scan_deduplicates_directory_entries(self):
        source, _ = self.install("source", identity=self.workspace_id)
        read = Path.iterdir

        def repeat_entry(directory):
            if directory == self.installations:
                return iter((source, self.state, source))
            return read(directory)

        with patch.object(Path, "iterdir", repeat_entry):
            self.assertEqual([source], list(legacy_accounts._installation_directories((self.state, self.workspace))))

    def test_distinct_installations_are_ranked_by_the_selected_database(self):
        source, active = self.install("with-flat-copy", identity=self.workspace_id)
        _, recent = self.install("more-recent", identity=self.workspace_id)
        flat = AuthSystem(source / "auth.db")
        flat.create_user(username="older-copy-owner", password=self.password, role="admin")
        for auth, modified in ((active, 10), (recent, 20), (flat, 30)):
            os.utime(auth.database_path, (modified, modified))
        self.assertEqual(200, self.post("open-workspace").status_code)
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("owner-more-recent", self.password))
        self.assertIsNone(self.main.AUTH_SYSTEM.authenticate("older-copy-owner", self.password))

    def test_flat_database_is_fallback_when_instance_has_no_active_admin(self):
        source, active = self.install("disabled-owner", identity=self.workspace_id)
        with closing(sqlite3.connect(active.database_path)) as db, db:
            db.execute("UPDATE users SET status='disabled'")
        flat = AuthSystem(source / "auth.db")
        flat.create_user(username="usable-flat-owner", password=self.password, role="admin")
        self.assertEqual(200, self.post("open-workspace").status_code)
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("usable-flat-owner", self.password))

    def test_wal_snapshot_imports_models_and_all_accounts_then_logs_in_after_restart(self):
        source, auth = self.install("previous", identity=self.workspace_id, path=self.workspace)
        credentials = source / "api.env"
        credentials.write_text("LAZ254_EXAMPLE=synthetic-config-value\n", encoding="utf-8")
        connections = source / "provider-connections.json"
        write_json(connections, {"fixture": {"base_url": "https://fixture.invalid/v1"}})
        with closing(sqlite3.connect(auth.database_path)) as writer:
            writer.execute("PRAGMA wal_autocheckpoint = 0")
            writer.execute("SELECT COUNT(*) FROM users").fetchone()
            for name in ("fixture-designer-one", "fixture-designer-two"):
                auth.create_user(username=name, password=self.password, role="designer")
            with closing(sqlite3.connect(f"{auth.database_path.as_uri()}?immutable=1", uri=True)) as base:
                self.assertEqual(1, base.execute("SELECT COUNT(*) FROM users").fetchone()[0])
            self.assertGreater(Path(f"{auth.database_path}-wal").stat().st_size, 0)
            source_before = manifest(source)

            response = self.post("inspect-workspace")
            self.assertEqual(200, response.status_code)
            self.assertEqual("login", response.json()["next_step"])
            self.assertEqual("existing_installation", response.json()["account_source"])
            self.assertEqual(3, response.json()["account_count"])
            self.assertIs(response.json()["has_model_config"], True)
            self.assertIn("3", response.json()["message"])
            self.assertIn("登录", response.json()["message"])
            self.assertEqual(source_before, manifest(source))
            for private in (str(source), self.password, "fixture-designer", "synthetic-config-value"):
                self.assertNotIn(private, response.text)

            with self.assertRaisesRegex(WorkspaceStorageError, "打开已有工作区"):
                self.main.configure_initial_workspace(str(self.workspace))
            rejected = self.create_admin()
            self.assertEqual(409, rejected.status_code)
            self.assertIn("打开已有工作区", rejected.json()["detail"])
            self.assertTrue(self.main.AUTH_SYSTEM.needs_initial_setup())

            backups = []
            real_connect = sqlite3.connect
            real_open = self.main.WORKSPACE_SERVICE.open_existing
            target_db = self.main.INSTANCE_STATE.auth_database
            opened_directories = []

            class TracedConnection(sqlite3.Connection):
                def backup(self, target, **kwargs):
                    backups.append(tuple(
                        connection.execute("PRAGMA database_list").fetchone()[2]
                        for connection in (self, target)
                    ))
                    return super().backup(target, **kwargs)

            def traced_connect(*args, **kwargs):
                return real_connect(*args, factory=TracedConnection, **kwargs)

            def open_after_publication(directory):
                opened_directories.append(directory)
                self.assertTrue(backups, "the SQLite backup must precede opening the workspace")
                self.assertFalse(self.main.WORKSPACE_STORAGE.settings_file.exists())
                self.assertEqual([], self.restarts)
                with closing(real_connect(f"{target_db.as_uri()}?mode=ro", uri=True)) as db:
                    self.assertEqual(("ok",), db.execute("PRAGMA integrity_check").fetchone())
                    self.assertEqual(
                        [("fixture-designer-one", "designer"), ("fixture-designer-two", "designer"),
                         ("owner-previous", "admin")],
                        db.execute("SELECT username, role FROM users ORDER BY username").fetchall(),
                    )
                for source_config in (credentials, connections):
                    config = self.state / source_config.name
                    self.assertEqual(source_config.read_bytes(), config.read_bytes())
                    if os.name != "nt":
                        self.assertEqual(0o600, stat.S_IMODE(config.stat().st_mode))
                if os.name != "nt":
                    self.assertEqual(0o600, stat.S_IMODE(target_db.stat().st_mode))
                self.assertEqual(source_before, manifest(source))
                return real_open(directory)

            with (
                patch("sqlite3.connect", side_effect=traced_connect),
                patch.object(self.main.WORKSPACE_SERVICE, "open_existing", side_effect=open_after_publication),
            ):
                opened = self.post("open-workspace", account_count=999, source_directory="/ignored")
            self.assertEqual(200, opened.status_code, opened.text)
            self.assertEqual([str(self.workspace)], opened_directories)
            self.assertEqual("continue", opened.json()["next_step"])
            self.assertNotIn(str(source), opened.text)
            self.assertEqual([False], self.restarts)
            self.assertTrue(backups)
            self.assertTrue(all(not Path(db).is_relative_to(source) for pair in backups for db in pair))
            self.assertEqual(source_before, manifest(source))

            for source_config in (credentials, connections):
                target = self.state / source_config.name
                self.assertEqual(source_config.read_bytes(), target.read_bytes())
                if os.name != "nt":
                    self.assertEqual(0o600, stat.S_IMODE(target.stat().st_mode))
            if os.name != "nt":
                self.assertEqual(0o600, stat.S_IMODE(target_db.stat().st_mode))

            unload_main()
            restarted = importlib.import_module("main")
            self.assertEqual(self.workspace, restarted.WORKSPACE_SERVICE.current().directory)
            client = TestClient(restarted.app)
            self.addCleanup(client.close)
            self.assertEqual("/login", client.get("/", follow_redirects=False).headers["location"])
            for name, role in (("owner-previous", "admin"),
                               ("fixture-designer-one", "designer"),
                               ("fixture-designer-two", "designer")):
                client.cookies.clear()
                login = client.post("/api/auth/login", json={"username": name, "password": self.password})
                self.assertEqual(200, login.status_code)
                self.assertEqual(role, client.get("/api/auth/me").json()["user"]["role"])
            self.assertEqual(source_before, manifest(source))

    def test_match_priority_normalized_path_recent_mtime_and_stable_tie(self):
        alias = self.root / "workspace-alias"
        alias.symlink_to(self.workspace, target_is_directory=True)
        path_source, path_auth = self.install("path", path=alias, flat=True)
        _, older = self.install("a-tie", identity=self.workspace_id)
        _, newer = self.install("b-tie", identity=self.workspace_id)
        for auth, modified in ((older, 10), (newer, 20), (path_auth, 30)):
            os.utime(auth.database_path, (modified, modified))

        response = self.post("inspect-workspace")
        self.assertEqual("login", response.json()["next_step"])
        os.utime(older.database_path, (20, 20))
        self.assertEqual(200, self.post("open-workspace").status_code)
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("owner-a-tie", self.password))
        self.assertIsNone(self.main.AUTH_SYSTEM.authenticate("owner-b-tie", self.password))
        self.assertIsNone(self.main.AUTH_SYSTEM.authenticate("owner-path", self.password))
        self.assertTrue(path_source.is_dir())

    def test_path_only_flat_layout_preserves_existing_model_files(self):
        source, _ = self.install("flat", path=self.workspace / "assets" / "..", flat=True)
        expected = {}
        for name, prior, legacy in (
            ("api.env", b"LAZ254_EXAMPLE=keep\n", b"LAZ254_EXAMPLE=replace\n"),
            ("provider-connections.json", b'{"keep": true}', b'{"replace": true}'),
        ):
            (source / name).write_bytes(legacy)
            (self.state / name).write_bytes(prior)
            expected[self.state / name] = prior
        source_before = manifest(source)
        self.assertEqual(200, self.post("open-workspace").status_code)
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("owner-flat", self.password))
        self.assertEqual(expected, {path: path.read_bytes() for path in expected})
        self.assertEqual(source_before, manifest(source))

    def test_path_match_restores_missing_workspace_identity_and_member_permissions(self):
        marker = self.workspace / ".infinite-canvas-workspace.json"
        marker.unlink()
        _, auth = self.install("scoped", identity=self.workspace_id, path=self.workspace)
        owner = auth.authenticate("owner-scoped", self.password)
        member = auth.create_user(username="restricted-member", password=self.password, role="designer")
        auth.set_user_project_ids(member["id"], self.workspace_id, ["allowed-project"], actor_id=owner["id"])
        approval = auth.submit_registration(username="pending-member", password=self.password, display_name="Fixture member")

        self.assertEqual(200, self.post("open-workspace").status_code)
        self.assertEqual(self.workspace_id, json.loads(marker.read_text())["workspace_id"])
        unload_main()
        restarted = importlib.import_module("main")
        client = TestClient(restarted.app)
        self.addCleanup(client.close)
        for name in ("restricted-member", "owner-scoped"):
            client.cookies.clear()
            self.assertEqual(200, client.post("/api/auth/login", json={"username": name, "password": self.password}).status_code)
            if name == "restricted-member":
                self.assertEqual(["allowed-project"], client.get("/api/auth/me").json()["user"]["project_ids"])
            response = client.post(f"/api/admin/account-applications/{approval['id']}/approve")
            self.assertEqual(403 if name == "restricted-member" else 200, response.status_code)

    def test_runtime_gateway_accepts_local_import_and_signals_controlled_restart(self):
        self.install("matching", identity=self.workspace_id)
        app, runtime, signal = create_default_application()
        with TestClient(app) as client:
            self.assertEqual("setup_required", client.portal.call(runtime.start).stage.value)
            opened = client.post("/api/setup/open-workspace", json={"workspace_directory": str(self.workspace)})
            self.assertEqual(200, opened.status_code, opened.text)
            self.assertEqual("stopping", opened.json()["restart"]["stage"])
            self.assertTrue(signal.is_set())

    def test_skips_current_unrelated_corrupt_disabled_and_linked_candidates(self):
        _, current_flat = self.install("current", identity=self.workspace_id, flat=True)
        self.install("unrelated", identity=str(uuid.uuid4()), path=self.root)
        _, corrupt = self.install("corrupt", identity=self.workspace_id)
        corrupt.database_path.write_bytes(b"synthetic corrupt database")
        _, disabled = self.install("disabled", identity=self.workspace_id)
        with closing(sqlite3.connect(disabled.database_path)) as db, db:
            db.execute("UPDATE users SET status='disabled'")
        linked = self.installations / "linked"
        linked.mkdir()
        write_json(linked / "workspace-identity.json", {"workspace_id": self.workspace_id})
        (linked / "auth.db").symlink_to(current_flat.database_path)
        (self.installations / "linked-directory").symlink_to(self.state, target_is_directory=True)

        self.assertNotEqual("login", self.post("inspect-workspace").json()["next_step"])
        self.assertEqual(409, self.post("open-workspace").status_code)
        self.assertEqual([], self.restarts)
        self.assertTrue(self.main.AUTH_SYSTEM.needs_initial_setup())

        self.install("verified", identity=self.workspace_id)
        self.assertEqual(200, self.post("open-workspace").status_code)
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("owner-verified", self.password))

    def test_conflicting_identity_and_path_block_open_and_admin_creation(self):
        for index, (identity, path) in enumerate(((str(uuid.uuid4()), self.workspace), (self.workspace_id, self.root))):
            with self.subTest(path_matches=path == self.workspace):
                source, _ = self.install(f"conflict-{index}", identity=identity, path=path)
                before = manifest(source)
                inspection = self.post("inspect-workspace").json()
                self.assertEqual("recover_accounts", inspection["next_step"])
                self.assertEqual("setup_workspace_account_source_conflict", inspection["message_code"])
                self.assertEqual(409, self.create_admin().status_code)
                self.assertEqual(409, self.post("open-workspace").status_code)
                self.assertEqual(before, manifest(source))
                (source / "workspace-identity.json").unlink()
                (source / "workspace-storage.json").unlink()

    def test_id_match_survives_a_moved_workspace_and_newer_exact_source_wins(self):
        self.install("path", path=self.workspace, flat=True)
        _, older = self.install("old", identity=self.workspace_id)
        _, latest = self.install("latest", identity=self.workspace_id, path=self.root / "old-location")
        os.utime(older.database_path, (10, 10))
        os.utime(latest.database_path, (20, 20))
        self.assertEqual(200, self.post("open-workspace").status_code)
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("owner-latest", self.password))

    def test_revalidates_source_and_rejects_cross_site_or_remote_requests(self):
        source, _ = self.install("matching", identity=self.workspace_id)
        payload = {"workspace_directory": str(self.workspace)}
        remote = TestClient(self.main.app, client=("192.0.2.7", 2000))
        self.addCleanup(remote.close)
        for endpoint in ("inspect-workspace", "open-workspace"):
            self.assertEqual(403, remote.post(f"/api/setup/{endpoint}", json=payload).status_code)
            self.assertEqual(403, self.client.post(f"/api/setup/{endpoint}", json=payload,
                headers={"Origin": "https://fixture.invalid"}).status_code)
        self.assertEqual("login", self.post("inspect-workspace").json()["next_step"])
        write_json(source / "workspace-identity.json", {"workspace_id": str(uuid.uuid4())})
        self.assertEqual(409, self.post("open-workspace", source=str(source)).status_code)
        self.assertTrue(self.main.AUTH_SYSTEM.needs_initial_setup())
        self.assertEqual([], self.restarts)

    def test_missing_override_root_never_checks_default_installations(self):
        self.install("matching", identity=self.workspace_id)
        with (
            patch.dict(os.environ, {"INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT": str(self.root / "missing")}),
            patch("infinite_canvas.legacy_installation_accounts.default_application_state_root",
                  side_effect=AssertionError("isolated setup must not read the real installations root")),
        ):
            self.assertEqual("create_admin", self.post("inspect-workspace").json()["next_step"])
            self.assertEqual(409, self.post("open-workspace").status_code)

    def test_path_source_identity_change_while_staging_is_rejected(self):
        (self.workspace / ".infinite-canvas-workspace.json").unlink()
        source, _ = self.install("matching", identity=self.workspace_id, path=self.workspace)
        real_stage_models = legacy_accounts._stage_model_files

        def replace_identity_after_read(*args):
            result = real_stage_models(*args)
            write_json(source / "workspace-identity.json", {"workspace_id": str(uuid.uuid4())})
            return result

        with patch.object(legacy_accounts, "_stage_model_files", replace_identity_after_read):
            self.assertEqual(409, self.post("open-workspace").status_code)
        self.assertTrue(self.main.AUTH_SYSTEM.needs_initial_setup())
        self.assertFalse((self.workspace / ".infinite-canvas-workspace.json").exists())
        self.assertEqual([], self.restarts)

    def test_workspace_auth_database_takes_priority_and_invalid_database_is_protected(self):
        self.install("matching", identity=self.workspace_id)
        local = self.workspace / "data" / "auth.db"
        local.write_bytes(b"synthetic corrupt workspace data")
        self.assertEqual("recover_accounts", self.post("inspect-workspace").json()["next_step"])
        self.assertEqual(409, self.create_admin().status_code)
        self.assertEqual(409, self.post("open-workspace").status_code)
        self.assertEqual(b"synthetic corrupt workspace data", local.read_bytes())
        local.unlink()
        auth = AuthSystem(local)
        auth.create_user(username="workspace-owner", password=self.password, role="admin")
        inspection = self.post("inspect-workspace").json()
        self.assertEqual("login", inspection["next_step"])
        self.assertEqual("setup_workspace_existing_accounts", inspection["message_code"])
        self.assertEqual(200, self.post("open-workspace").status_code)
        unload_main()
        restarted = importlib.import_module("main")
        self.assertIsNotNone(restarted.AUTH_SYSTEM.authenticate("workspace-owner", self.password))
        self.assertIsNone(restarted.AUTH_SYSTEM.authenticate("owner-matching", self.password))

    def test_open_and_restart_failures_restore_selection_and_target_and_allow_retry(self):
        source, _ = self.install("matching", identity=self.workspace_id)
        (source / "api.env").write_text("LAZ254_EXAMPLE=synthetic\n", encoding="utf-8")
        write_json(source / "provider-connections.json", {"fixture": {}})
        settings = self.main.WORKSPACE_STORAGE.settings_file
        write_json(settings, {"version": 3, "fixture": "keep"})
        prior_selection = settings.read_bytes()
        target = self.main.INSTANCE_STATE.auth_database
        prior_target = target.read_bytes()
        current_env = self.state / "api.env"
        current_connections = self.state / "provider-connections.json"
        source_before = manifest(source)
        real_open = self.main.WORKSPACE_SERVICE.open_existing
        restart_checks = []

        def assert_published():
            self.assertEqual((source / "api.env").read_bytes(), current_env.read_bytes())
            self.assertEqual((source / "provider-connections.json").read_bytes(), current_connections.read_bytes())
            with closing(sqlite3.connect(f"{target.as_uri()}?mode=ro", uri=True)) as db:
                self.assertEqual(("owner-matching",), db.execute("SELECT username FROM users").fetchone())

        def assert_rolled_back():
            self.assertEqual(prior_selection, settings.read_bytes())
            self.assertEqual(prior_target, target.read_bytes())
            self.assertEqual(b"", current_env.read_bytes())
            self.assertFalse(current_connections.exists())
            self.assertEqual(source_before, manifest(source))
            self.assertIsNone(self.main.WORKSPACE_OCCUPATION)
            self.assertFalse(any(item.name.startswith(".legacy-") for item in self.state.rglob("*")))

        def fail_after_selection(directory):
            assert_published()
            real_open(directory)
            raise OSError("private fixture path must stay out of response")

        def reject_restart(**_):
            assert_published()
            self.assertEqual(self.workspace, self.main.WORKSPACE_SERVICE.current().directory)
            restart_checks.append("published")
            return {"stage": "failed"}

        with patch.object(self.main.WORKSPACE_SERVICE, "open_existing", fail_after_selection):
            failed_open = self.post("open-workspace")
        self.assertEqual(409, failed_open.status_code)
        self.assertNotIn("private fixture path", failed_open.text)
        self.assertEqual([], self.restarts)
        assert_rolled_back()

        self.main.install_runtime_control(reject_restart)
        self.assertEqual(409, self.post("open-workspace").status_code)
        self.assertEqual(["published"], restart_checks)
        assert_rolled_back()

        self.main.install_runtime_control(self.restart)
        self.assertEqual(200, self.post("open-workspace").status_code)

    def test_concurrent_opens_publish_once_and_existing_users_cannot_be_replaced(self):
        self.install("matching", identity=self.workspace_id)

        def open_with_new_client():
            client = TestClient(self.main.app)
            try:
                return client.post("/api/setup/open-workspace", json={"workspace_directory": str(self.workspace)})
            finally:
                client.close()

        with ThreadPoolExecutor(max_workers=2) as pool:
            calls = [pool.submit(open_with_new_client) for _ in range(2)]
            codes = sorted(call.result().status_code for call in calls)
        self.assertEqual([200, 409], codes)
        self.assertEqual([False], self.restarts)
        self.assertEqual(409, self.create_admin().status_code)
        with self.assertRaises(WorkspaceStorageError):
            self.main.open_initial_workspace(str(self.workspace))
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("owner-matching", self.password))

    def test_local_account_created_after_undo_plan_prevents_publication(self):
        source, _ = self.install("matching", identity=self.workspace_id)
        (source / "api.env").write_text("LAZ254_EXAMPLE=synthetic\n", encoding="utf-8")
        write_undo_plan = legacy_accounts._write_undo_plan

        def record_plan_then_write_account(directory, plan):
            write_undo_plan(directory, plan)
            AuthSystem(self.main.INSTANCE_STATE.auth_database).create_user(
                username="competing-owner", password=self.password, role="admin",
            )

        with patch.object(legacy_accounts, "_write_undo_plan", record_plan_then_write_account):
            self.assertEqual(409, self.post("open-workspace").status_code)
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("competing-owner", self.password))
        self.assertIsNone(self.main.AUTH_SYSTEM.authenticate("owner-matching", self.password))
        self.assertFalse(self.main.WORKSPACE_STORAGE.settings_file.exists())
        self.assertEqual(b"", (self.state / "api.env").read_bytes())
        self.assertFalse((self.state / ".legacy-account-import").exists())
        self.assertEqual([], self.restarts)

    def test_already_configured_administrator_is_never_replaced_or_merged(self):
        source, _ = self.install("matching", identity=self.workspace_id, path=self.workspace)
        flat_root = self.legacy_root(self.root / "old-web-profile", nested=False)
        with self.main.INSTANCE_STATE.initial_setup_guard():
            self.main.WORKSPACE_SERVICE.open_existing(str(self.workspace))
            self.main.AUTH_SYSTEM.create_initial_admin(username="local-owner", password=self.password)
        write_json(self.state / "provider-connections.json", {"local-setting": True})
        self.assertFalse(self.main.AUTH_SYSTEM.needs_initial_setup())
        prior = manifest(self.state)
        source_before = manifest(source)
        flat_before = manifest(flat_root)

        for root in (self.installations, flat_root):
            with patch.dict(os.environ, {"INFINITE_CANVAS_LEGACY_INSTALLATIONS_ROOT": str(root)}):
                for response in (self.post("inspect-workspace"), self.post("open-workspace"), self.create_admin()):
                    self.assertEqual(409, response.status_code)
                    self.assertEqual("setup_already_complete", response.json()["reason"])
        with self.assertRaises(WorkspaceStorageError):
            self.main.open_initial_workspace(str(self.workspace))
        self.assertEqual(prior, manifest(self.state))
        self.assertEqual(source_before, manifest(source))
        self.assertEqual(flat_before, manifest(flat_root))
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("local-owner", self.password))
        self.assertIsNone(self.main.AUTH_SYSTEM.authenticate("owner-matching", self.password))
        self.assertIsNone(self.main.AUTH_SYSTEM.authenticate("root-00", self.password))
        self.assertEqual([], self.restarts)

    def test_open_failure_preserves_independent_edits_to_the_selection_and_config(self):
        source, _ = self.install("matching", identity=self.workspace_id)
        (source / "api.env").write_text("LAZ254_EXAMPLE=synthetic\n", encoding="utf-8")
        write_json(source / "provider-connections.json", {"fixture": {}})
        target = self.main.INSTANCE_STATE.auth_database
        prior_target = target.read_bytes()
        settings = self.main.WORKSPACE_STORAGE.settings_file
        connections = self.state / "provider-connections.json"
        real_open = self.main.WORKSPACE_SERVICE.open_existing

        def open_then_edit_independently(directory):
            real_open(directory)
            selection = json.loads(settings.read_text(encoding="utf-8"))
            selection["independent-edit"] = True
            write_json(settings, selection)
            write_json(connections, {"independent-edit": True})
            raise OSError("open failed")

        with patch.object(self.main.WORKSPACE_SERVICE, "open_existing", open_then_edit_independently):
            self.assertEqual(409, self.post("open-workspace").status_code)
        self.assertEqual(True, json.loads(settings.read_text(encoding="utf-8"))["independent-edit"])
        self.assertEqual({"independent-edit": True}, json.loads(connections.read_text(encoding="utf-8")))
        self.assertEqual(prior_target, target.read_bytes())
        self.assertEqual(b"", (self.state / "api.env").read_bytes())
        self.assertTrue((self.state / ".legacy-account-import" / "undo.json").is_file())
        self.assertIsNone(self.main.WORKSPACE_OCCUPATION)
        self.assertEqual([], self.restarts)

    def test_open_failure_does_not_erase_an_independent_write_to_published_accounts(self):
        source, _ = self.install("matching", identity=self.workspace_id)
        (source / "api.env").write_text("LAZ254_EXAMPLE=synthetic\n", encoding="utf-8")
        real_open = self.main.WORKSPACE_SERVICE.open_existing

        def open_then_write_account(directory):
            real_open(directory)
            self.main.AUTH_SYSTEM.create_user(
                username="independent-member", password=self.password, role="designer",
            )
            raise OSError("open failed")

        with patch.object(self.main.WORKSPACE_SERVICE, "open_existing", open_then_write_account):
            response = self.post("open-workspace")
        self.assertEqual(409, response.status_code)
        self.assertIn("无法安全恢复", response.json()["detail"])
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("independent-member", self.password))
        self.assertIsNotNone(self.main.AUTH_SYSTEM.authenticate("owner-matching", self.password))
        self.assertFalse(self.main.WORKSPACE_STORAGE.settings_file.exists())
        self.assertEqual(b"", (self.state / "api.env").read_bytes())
        self.assertTrue((self.state / ".legacy-account-import" / "undo.json").is_file())
        self.assertIsNone(self.main.WORKSPACE_OCCUPATION)
        self.assertEqual([], self.restarts)

    def test_restart_recovers_interruption_before_workspace_open(self):
        source, _ = self.install("matching", identity=self.workspace_id)
        credentials = source / "api.env"
        credentials.write_text("LAZ254_EXAMPLE=synthetic\n", encoding="utf-8")
        source_before = manifest(source)
        settings = self.main.WORKSPACE_STORAGE.settings_file
        target = self.main.INSTANCE_STATE.auth_database
        prior_target = target.read_bytes()

        class ProcessStopped(BaseException):
            pass

        with patch.object(self.main.WORKSPACE_SERVICE, "open_existing", side_effect=ProcessStopped):
            with self.assertRaises(ProcessStopped):
                self.main.open_initial_workspace(str(self.workspace))
        self.assertFalse(settings.exists())
        self.assertFalse(self.main.AUTH_SYSTEM.needs_initial_setup())
        self.assertEqual(credentials.read_bytes(), (self.state / "api.env").read_bytes())
        self.assertTrue((self.state / ".legacy-account-import" / "undo.json").is_file())
        self.assertEqual([], self.restarts)
        unload_main()
        restarted = importlib.import_module("main")
        self.assertTrue(restarted.AUTH_SYSTEM.needs_initial_setup())
        self.assertEqual(prior_target, target.read_bytes())
        self.assertEqual(b"", (self.state / "api.env").read_bytes())
        self.assertFalse(settings.exists())
        self.assertFalse((self.state / ".legacy-account-import").exists())
        self.assertEqual(source_before, manifest(source))

    def test_open_failure_rolls_back_device_files_when_workspace_is_unavailable(self):
        (self.workspace / ".infinite-canvas-workspace.json").unlink()
        source, _ = self.install("matching", identity=self.workspace_id, path=self.workspace)
        (source / "api.env").write_text("LAZ254_EXAMPLE=synthetic\n", encoding="utf-8")
        target = self.main.INSTANCE_STATE.auth_database
        prior_target = target.read_bytes()
        real_open = self.main.WORKSPACE_SERVICE.open_existing
        plain_directory = legacy_accounts._plain_directory
        available = True

        def lose_access_then_open(directory):
            nonlocal available
            available = False
            inspection = WorkspaceInspection(self.workspace, "unavailable", "choose", "工作区暂时不可用")
            with patch.object(self.main.WORKSPACE_SERVICE, "inspect", return_value=inspection):
                return real_open(directory)

        with (
            patch.object(self.main.WORKSPACE_SERVICE, "open_existing", lose_access_then_open),
            patch.object(legacy_accounts, "_plain_directory",
                         side_effect=lambda path: plain_directory(path) if path != self.workspace else available),
        ):
            response = self.post("open-workspace")
        self.assertEqual(409, response.status_code)
        self.assertEqual("工作区暂时不可用", response.json()["detail"])
        self.assertEqual(prior_target, target.read_bytes())
        self.assertEqual(b"", (self.state / "api.env").read_bytes())
        self.assertFalse(self.main.WORKSPACE_STORAGE.settings_file.exists())
        self.assertFalse((self.state / ".legacy-account-import").exists())
        self.assertFalse((self.workspace / ".infinite-canvas-workspace.json").exists())

    def test_restart_recovers_an_interrupted_account_publication(self):
        source, _ = self.install("matching", identity=self.workspace_id)
        (source / "api.env").write_text("LAZ254_EXAMPLE=synthetic\n", encoding="utf-8")
        write_json(source / "provider-connections.json", {"fixture": {}})
        source_before = manifest(source)
        settings = self.main.WORKSPACE_STORAGE.settings_file
        write_json(settings, {"fixture": "previous selection"})
        previous = settings.read_bytes()

        class ProcessStopped(BaseException):
            pass

        with patch.object(self.main, "request_controlled_restart", side_effect=ProcessStopped):
            with self.assertRaises(ProcessStopped):
                self.main.open_initial_workspace(str(self.workspace))
        self.assertTrue((self.state / ".legacy-account-import" / "undo.json").is_file())
        self.assertFalse(self.main.AUTH_SYSTEM.needs_initial_setup())
        unload_main()
        restarted = importlib.import_module("main")
        self.assertTrue(restarted.AUTH_SYSTEM.needs_initial_setup())
        self.assertEqual(previous, settings.read_bytes())
        self.assertEqual(b"", (self.state / "api.env").read_bytes())
        self.assertFalse((self.state / "provider-connections.json").exists())
        self.assertFalse((self.state / ".legacy-account-import").exists())
        self.assertEqual(source_before, manifest(source))

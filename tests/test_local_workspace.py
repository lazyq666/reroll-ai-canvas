"""Exercise real writers against temporary workspaces, including old directories."""

from contextlib import contextmanager
import json
from pathlib import Path
import tempfile
import unittest

import httpx

from infinite_canvas.storage_authority import StorageAuthorityError, resolve_storage_authority
from infinite_canvas.workspace import WorkspaceMoveExecutor, WorkspaceService
from infinite_canvas.workspace_storage import WorkspaceStorage, WorkspaceStorageError
from tests import workspace_storage_fixture as fixture


def tree(path):
    return {f.relative_to(path): f.read_bytes() if f.is_file() else None for f in path.rglob("*")}


class LocalWorkspaceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.storage = WorkspaceStorage(fixture.ROOT, state_dir=self.root / "state")

    @contextmanager
    def server(self, *, stage="ready", state="state"):
        process, url = fixture.start(self.root, state=state)
        try:
            status = fixture.ready(process, url)
            self.assertEqual(stage, status["stage"], status)
            with httpx.Client(base_url=url, trust_env=False, timeout=10) as client:
                if stage == "ready":
                    client.post("/api/auth/login", json=fixture.ADMIN).raise_for_status()
                yield client
        finally:
            fixture.stop(process)

    def check_roundtrip(self, mode):
        source, _, _ = fixture.seed(self.root, mode)
        route = "/api/canvases/" + fixture.CANVAS
        new_title = f"Updated {mode} · 已保存"
        db = source / "data/canvas-content.sqlite3"
        conflict = source / "data/canvas-content-previous-computer.sqlite3"
        conflict.write_bytes(b"do not inspect, replace or delete this copy")
        with self.server() as client:
            canvas = client.get(route).raise_for_status().json()["canvas"]
            self.assertEqual("OneDrive/local", canvas["title"])
            self.assertEqual(fixture.CONTENT, canvas["nodes"][0]["text"])
            client.post(route + "/meta", json={"title": new_title}).raise_for_status()
            if mode == "sqlite":
                # Independent installation and process, sharing only the workspace.
                WorkspaceStorage(fixture.ROOT, state_dir=self.root / "second").save_parent(source)
                with self.server(stage="recovery_required", state="second") as second:
                    self.assertEqual(503, second.get(route).status_code)
                self.assertEqual(new_title, client.get(route).json()["canvas"]["title"])
        with self.server(state="second" if mode == "sqlite" else "state") as reopened:
            saved = reopened.get(route).raise_for_status().json()["canvas"]
            self.assertEqual(new_title, saved["title"])
            self.assertEqual(fixture.CONTENT, saved["nodes"][0]["text"])
        self.assertEqual(mode == "sqlite", db.exists())
        self.assertEqual(b"do not inspect, replace or delete this copy", conflict.read_bytes())
        for filename, data in fixture.RESIDUE.items():
            self.assertEqual(data, (source / ".infinite-canvas-service" / filename).read_bytes())

    def test_sqlite_rejects_second_process_then_reopens_with_content(self):
        self.check_roundtrip("sqlite")

    def test_legacy_json_retains_content_after_real_restart(self):
        self.check_roundtrip("json")

    def test_old_manifest_refused_at_startup_before_creating_files(self):
        _, _, folder = fixture.seed(self.root)
        # Even an incomplete local copy must never be initialized as an empty workspace.
        (folder / "assets").rmdir()
        self.storage.remember_parent(folder)
        selection = self.storage.settings_file.read_bytes()
        before = tree(folder)
        with self.server(stage="recovery_required") as client:
            status = client.get("/api/runtime/status").json()
            self.assertEqual(status["message_code"], "workspace_local_copy_required")
            self.assertIn("Turso", status["message"])
            self.assertIn("Turso", client.get("/startup").text)
            self.assertEqual(client.post("/api/canvases", json={}).status_code, 503)
            result = client.post("/api/runtime/recovery/inspect-current").json()
            self.assertFalse(result["can_continue"])
            self.assertIn("Turso", result["warnings"][0])
            retry = client.post("/api/runtime/recovery/retry")
            self.assertEqual(retry.status_code, 400)
            self.assertIn("Turso", retry.text)
        self.assertEqual(before, tree(folder))
        self.assertEqual(selection, self.storage.settings_file.read_bytes())

    def test_old_manifest_refused_when_opening_or_moving(self):
        _, _, folder = fixture.seed(self.root)
        workspace_id = WorkspaceService(self.storage).ensure_identity(folder)
        (folder / "data/storage-authority.json").write_text(json.dumps({
            "schema_version": 1, "workspace_id": workspace_id, "migration_id": "cloud-fixture",
            "canvas": "turso", "generation_runs": "turso", "batch_generation": "turso",
            "cloud_binding_id": "fixture",
        }), encoding="utf-8")
        (folder / "data/canvas-content.sqlite3").write_bytes(b"retained local snapshot")
        before = tree(folder)
        selection = self.storage.settings_file.read_bytes()
        with self.server() as client:
            endpoint = "/api/workspace-storage-settings"
            data = client.get(endpoint).json()
            self.assertEqual(set(data), {"active", "configured", "auto_cleanup", "restart_required", "host_service"})
            payload = {"workspace_directory": str(folder)}
            result = client.post(endpoint + "/inspect", json={**payload, "intent": "open"}).json()
            self.assertFalse(result["can_continue"])
            self.assertIn("Turso", result["warnings"][0])
            for action in ("open", "plan-move", "move"):
                response = client.post(endpoint + "/" + action, json=payload)
                self.assertEqual(400, response.status_code, response.text)
                self.assertIn("Turso", response.text)
            self.assertEqual(data["active"], client.get(endpoint).json()["active"])
        for action in (self.storage.save_parent, self.storage.reconnect_parent):
            with self.assertRaisesRegex(WorkspaceStorageError, "Turso"):
                action(folder)
        self.assertEqual(before, tree(folder))
        self.assertEqual(selection, self.storage.settings_file.read_bytes())

    def test_move_rechecks_source_manifest_without_writing_either_directory(self):
        source, _, _ = fixture.seed(self.root)
        target = self.root / "moved"
        service = WorkspaceService(self.storage)
        service.plan_move(target)
        path = source / "data/storage-authority.json"
        original = json.loads(path.read_text())
        for field in ("canvas", "generation_runs", "batch_generation"):
            with self.subTest(field=field):
                path.write_text(json.dumps({**original, field: " Turso "}), encoding="utf-8")
                before = tree(source)
                with self.assertRaisesRegex(StorageAuthorityError, "Turso"):
                    resolve_storage_authority(path, service.identity())
                with self.assertRaisesRegex(WorkspaceStorageError, "Turso"):
                    service.plan_move(target)
                with self.assertRaisesRegex(WorkspaceStorageError, "Turso"):
                    WorkspaceMoveExecutor(source, target, operation_id="local-move").copy_and_verify()
                self.assertEqual({}, tree(target))
                self.assertEqual(before, tree(source))

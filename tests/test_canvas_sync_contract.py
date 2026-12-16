import importlib
import json
import os
import tempfile
import unittest
import threading
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
from pathlib import Path

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from infinite_canvas.canvas_list_index import CanvasListIndex
from infinite_canvas.canvas_store import CanvasIntent, SqliteCanvasStore
from infinite_canvas.canvas_sync import CanvasSync
from infinite_canvas.canvas_sync import CanvasSyncError
from tests.runtime_env import (
    configure_test_workspace,
    ensure_test_workspace,
    unload_main,
)
from tests.websocket_helpers import receive_canvas_message


ensure_test_workspace()


class CanvasSyncContractTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        root = Path(self.temporary.name)
        self.state = root / "state"
        configure_test_workspace(root / "workspace", self.state)
        self.previous_state = os.environ.get("INFINITE_CANVAS_STATE_DIR")
        os.environ["INFINITE_CANVAS_STATE_DIR"] = str(self.state)
        unload_main()
        self.main = importlib.import_module("main")
        self.actor = self.main.AUTH_SYSTEM.create_user(
            username="admin",
            password="admin-password",
            role="admin",
        )
        self.client_context = TestClient(self.main.app)
        self.client = self.client_context.__enter__()
        response = self.client.post(
            "/api/auth/login",
            json={
                "username": "admin",
                "password": "admin-password",
            },
        )
        self.assertEqual(response.status_code, 200)

    def tearDown(self):
        self.client_context.__exit__(None, None, None)
        unload_main()
        if self.previous_state is None:
            os.environ.pop("INFINITE_CANVAS_STATE_DIR", None)
        else:
            os.environ["INFINITE_CANVAS_STATE_DIR"] = self.previous_state
        ensure_test_workspace()
        self.temporary.cleanup()

    def create_canvas(self, kind):
        response = self.client.post(
            "/api/canvases",
            json={"title": f"{kind.title()} contract", "kind": kind},
        )
        self.assertEqual(response.status_code, 200)
        return response.json()["canvas"]

    def import_legacy_classic_canvas(self, canvas_id="legacy-classic"):
        timestamp = self.main.now_ms()
        document = {
            "id": canvas_id,
            "title": "Legacy Classic",
            "icon": "layers",
            "kind": "classic",
            "owner_id": self.actor["id"],
            "owner_username": self.actor["username"],
            "visibility": "shared",
            "created_by": self.actor["id"],
            "updated_by": self.actor["id"],
            "project": "default",
            "created_at": timestamp,
            "updated_at": timestamp,
            "revision": 0,
            "nodes": [{"id": "legacy-node", "type": "image"}],
            "connections": [],
            "viewport": {"x": 0, "y": 0, "scale": 1},
        }
        path = Path(self.main.current_workspace_content().smart_canvas(canvas_id))
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")
        return document, path

    def test_canvas_creation_is_smart_only(self):
        defaulted = self.client.post(
            "/api/canvases",
            json={"title": "Default kind"},
        )
        self.assertEqual(defaulted.status_code, 200)
        self.assertEqual(defaulted.json()["canvas"]["kind"], "smart")

        retired = self.client.post(
            "/api/canvases",
            json={"title": "Classic", "kind": "classic"},
        )
        self.assertEqual(retired.status_code, 410)
        self.assertEqual(
            retired.json()["detail"]["code"],
            "classic_canvas_retired",
        )

        unknown = self.client.post(
            "/api/canvases",
            json={"title": "Unknown", "kind": "other"},
        )
        self.assertEqual(unknown.status_code, 422)
        self.assertEqual(
            unknown.json()["detail"]["code"],
            "unsupported_canvas_kind",
        )

    def test_legacy_classic_is_hidden_and_product_routes_reject_without_rewriting(self):
        original, legacy_path = self.import_legacy_classic_canvas()

        listed = self.client.get("/api/canvases")
        self.assertEqual(listed.status_code, 200)
        self.assertNotIn(
            original["id"],
            {item["id"] for item in listed.json()["canvases"]},
        )
        for method, path, body in (
            ("get", f"/api/canvases/{original['id']}", None),
            ("get", f"/api/canvases/{original['id']}/open", None),
            ("put", f"/api/canvases/{original['id']}", {"title": "Changed"}),
            ("post", f"/api/canvases/{original['id']}/share", None),
        ):
            request = getattr(self.client, method)
            response = request(path, json=body) if body is not None else request(path)
            self.assertEqual(response.status_code, 410, path)
            self.assertEqual(
                response.json()["detail"]["code"],
                "classic_canvas_retired",
            )

        preserved = json.loads(legacy_path.read_text(encoding="utf-8"))
        self.assertEqual(preserved["kind"], "classic")
        self.assertEqual(preserved["title"], original["title"])
        self.assertEqual(preserved["nodes"], original["nodes"])

    def test_storage_and_internal_realtime_failures_are_not_permission_loss(self):
        canvas = self.create_canvas('smart')
        path = f"/ws/canvases/{canvas['id']}?layout_gap=64&client_id=storage-test"
        for error, code in (
            (CanvasSyncError(500, 'Storage event unavailable'), 1011),
            (CanvasSyncError(403, 'Permission denied'), 4403),
        ):
            with self.subTest(error=type(error).__name__, code=code):
                with self.client.websocket_connect(path) as socket:
                    receive_canvas_message(socket, 'canvas_snapshot')
                    with patch.object(self.main.CANVAS_SYNC, 'receive_realtime', side_effect=error):
                        socket.send_json({'type': 'canvas_mutation', 'canvas_id': canvas['id']})
                        with self.assertRaises(WebSocketDisconnect) as closed:
                            receive_canvas_message(socket, 'canvas_mutation')
                    self.assertEqual(closed.exception.code, code)

    def test_slow_canvas_reads_leave_navigation_requests_responsive(self):
        created = self.create_canvas("smart")
        targets = [
            ("/api/canvases", self.main, "list_canvas_page"),
            ("/api/projects", self.main, "list_projects"),
            ("/api/canvases/trash", self.main, "list_deleted_canvases"),
            (f"/api/canvases/{created['id']}/open", self.main.CANVAS_SYNC, "read"),
        ]
        for url, owner, name in targets:
            with self.subTest(url=url):
                entered, release, navigation_done = (threading.Event() for _ in range(3))
                original = getattr(owner, name)

                def slow_read(*args, **kwargs):
                    entered.set()
                    release.wait(5)
                    return original(*args, **kwargs)

                def navigate():
                    response = self.client.get("/static/canvas-list.html")
                    navigation_done.set()
                    return response

                with patch.object(owner, name, slow_read), ThreadPoolExecutor(2) as pool:
                    pending = pool.submit(self.client.get, url)
                    try:
                        self.assertTrue(entered.wait(2))
                        navigation = pool.submit(navigate)
                        self.assertTrue(navigation_done.wait(2), "Navigation waited for the storage read")
                    finally:
                        release.set()
                    self.assertEqual(navigation.result().status_code, 200)
                    self.assertEqual(pending.result().status_code, 200)

    def test_progressive_opening_stream_keeps_one_canvas_identity_and_revision(self):
        created = self.create_canvas("smart")

        response = self.client.get(
            f"/api/canvases/{created['id']}/open",
            headers={"Accept": "application/x-ndjson"},
        )

        self.assertEqual(response.status_code, 200)
        self.assertTrue(
            response.headers["content-type"].startswith(
                "application/x-ndjson"
            )
        )
        self.assertEqual(response.headers["cache-control"], "no-store")
        events = [
            json.loads(line)
            for line in response.text.splitlines()
            if line.strip()
        ]
        self.assertEqual(
            [event["type"] for event in events],
            ["canvas_outline", "canvas_document"],
        )
        document = events[1]["canvas"]
        self.assertEqual(events[0]["canvas_id"], created["id"])
        self.assertEqual(events[0]["canvas_id"], document["id"])
        self.assertEqual(events[0]["revision"], document["revision"])

    def test_public_canvas_list_uses_sqlite_list_projection_without_legacy_files(self):
        root = Path(self.temporary.name)
        store = SqliteCanvasStore(
            root / "sqlite-list" / "canvas-content.sqlite3",
            workspace_id="sqlite-list-contract",
            now_ms=lambda: 500,
        )
        for canvas_id, project, updated_at in (
            ("sqlite-visible", "project-a", 300),
            ("sqlite-other-project", "project-b", 400),
        ):
            store.commit(
                canvas_id,
                self.actor,
                CanvasIntent.import_canvas(
                    {
                        "id": canvas_id,
                        "kind": "smart",
                        "title": canvas_id,
                        "icon": "layers",
                        "owner_id": self.actor["id"],
                        "owner_username": self.actor["username"],
                        "visibility": "shared",
                        "created_by": self.actor["id"],
                        "updated_by": self.actor["id"],
                        "project": project,
                        "created_at": 100,
                        "updated_at": updated_at,
                        "revision": 3,
                        "board_x": 17,
                        "board_y": 29,
                        "cover_image": {
                            "url": f"/assets/{canvas_id}.png",
                            "node_id": "node-a",
                            "image_index": 0,
                        },
                        "nodes": [
                            {"id": "node-a", "type": "smart-image"},
                            {"id": "node-b", "type": "smart-prompt"},
                        ],
                        "connections": [],
                    },
                    operation_id=f"migration:{canvas_id}",
                ),
            )
        legacy_directory = root / "legacy-must-stay-absent"
        legacy_index = root / "legacy-index-must-stay-absent.json"
        sync = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: 500,
            canvas_store=lambda: store,
        )
        self.main.CANVAS_LIST_INDEX = CanvasListIndex(
            lambda: legacy_directory,
            index_file=lambda: legacy_index,
            record_loader=sync.list_canvas_items,
        )

        response = self.client.get("/api/canvases?project=project-a&limit=20")

        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual([item["id"] for item in body["canvases"]], ["sqlite-visible"])
        item = body["canvases"][0]
        self.assertEqual(item["node_count"], 2)
        self.assertEqual(item["cover_url"], "/assets/sqlite-visible.png")
        self.assertTrue(item["cover_custom"])
        self.assertEqual(item["board_x"], 17)
        self.assertEqual(item["board_y"], 29)
        self.assertNotIn("nodes", item)
        self.assertEqual(body["total"], 1)
        self.assertFalse(body["rebuilding"])
        self.assertFalse(body["index_error"])
        self.assertFalse(legacy_directory.exists())
        self.assertFalse(legacy_index.exists())

    def test_legacy_generation_log_page_and_detail_check_read_access(self):
        canvas_id = self.create_canvas("smart")["id"]
        route = f"/api/canvases/{canvas_id}/logs"
        log = {"id": "single", "runId": "run-a", "nodeId": "node-a", "createdAt": 10,
               "status": "failed", "error": "Gemini HTTP 429 RESOURCE_EXHAUSTED"}
        self.assertEqual(200, self.client.post(route, json=log).status_code)
        page = self.client.get(route, params={"node_id": "node-a"})
        self.assertEqual(200, page.status_code)
        self.assertEqual(["single"], [item["id"] for item in page.json()["logs"]])
        detail = self.client.get(f"{route}/single")
        self.assertEqual(200, detail.status_code)
        self.assertEqual(log["error"], detail.json()["log"]["error"])
        for reader in (self.main.CANVAS_SYNC.read_generation_log_page,
                       lambda cid, actor: self.main.CANVAS_SYNC.read_generation_log_detail(cid, actor, "single")):
            with self.assertRaises(CanvasSyncError) as denied:
                reader(canvas_id, None)
            self.assertEqual(404, denied.exception.status_code)

    def test_failed_generation_log_is_available_after_reopening_smart_canvas(self):
        root = Path(self.temporary.name)
        store = SqliteCanvasStore(
            root / "sqlite-generation-history" / "canvas-content.sqlite3",
            workspace_id=self.main.current_workspace_id(),
            now_ms=lambda: 900,
        )
        canvas_id = "smart-generation-history"
        store.commit(
            canvas_id,
            self.actor,
            CanvasIntent.import_canvas(
                {
                    "id": canvas_id,
                    "kind": "smart",
                    "title": "Generation history",
                    "icon": "layers",
                    "owner_id": self.actor["id"],
                    "owner_username": self.actor["username"],
                    "visibility": "shared",
                    "created_by": self.actor["id"],
                    "updated_by": self.actor["id"],
                    "project": "default",
                    "created_at": 100,
                    "updated_at": 800,
                    "revision": 2,
                    "nodes": [{"id": "node-a", "type": "smart-image"}],
                    "connections": [],
                },
                operation_id="migration:smart-generation-history",
            ),
        )
        store.commit(
            canvas_id,
            self.actor,
            CanvasIntent.append_final_log(
                {
                    "id": "failed-log",
                    "runId": "failed-run",
                    "nodeId": "node-a",
                    "status": "failed",
                    "createdAt": 850,
                    "durationMs": 1200,
                    "platform": "provider-a",
                    "model": "image-v1",
                    "prompt": "keep this prompt",
                    "request": {"size": "1024x1024"},
                    "error": "provider rejected the request",
                },
                operation_id="generation:failed-run:log",
            ),
        )
        self.main.CANVAS_SYNC = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: 900,
            workspace_id=self.main.current_workspace_id,
            canvas_store=lambda: store,
        )

        appended = self.client.post(
            f"/api/canvases/{canvas_id}/logs",
            json={
                "id": "client-failed-log",
                "generationRunId": "client-failed-run",
                "nodeId": "node-a",
                "status": "failed",
                "createdAt": 875,
                "runMs": 300,
                "platform": "provider-a",
                "model": "text-v1",
                "prompt": "persist this immediate failure",
                "error": "provider timeout",
            },
        )

        reopened = self.client.get(f"/api/canvases/{canvas_id}")
        history = self.client.get(
            f"/api/canvases/{canvas_id}/logs?limit=50"
        )
        detail = self.client.get(
            f"/api/canvases/{canvas_id}/logs/failed-log"
        )

        self.assertEqual(appended.status_code, 200)
        self.assertEqual(appended.json()["log_id"], "client-failed-log")
        self.assertEqual(reopened.status_code, 200)
        self.assertNotIn("logs", reopened.json()["canvas"])
        self.assertEqual(history.status_code, 200)
        self.assertEqual(history.json()["next_cursor"], "")
        self.assertEqual(len(history.json()["logs"]), 2)
        restored = next(
            item for item in history.json()["logs"] if item["id"] == "failed-log"
        )
        self.assertEqual(restored["id"], "failed-log")
        self.assertEqual(restored["status"], "failed")
        self.assertEqual(restored["prompt"], "keep this prompt")
        self.assertEqual(restored["error"], "provider rejected the request")
        self.assertEqual(detail.status_code, 200)
        self.assertEqual(detail.json()["log"], restored)
        client_log = next(
            item
            for item in history.json()["logs"]
            if item["id"] == "client-failed-log"
        )
        self.assertEqual(client_log["runId"], "client-failed-run")
        self.assertEqual(client_log["prompt"], "persist this immediate failure")

    def test_public_share_uses_validated_sqlite_grant_without_legacy_file(self):
        root = Path(self.temporary.name)
        store = SqliteCanvasStore(
            root / "sqlite-share" / "canvas-content.sqlite3",
            workspace_id=self.main.current_workspace_id(),
            now_ms=lambda: 600,
        )
        canvas_id = "sqlite-shared-canvas"
        store.commit(
            canvas_id,
            self.actor,
            CanvasIntent.import_canvas(
                {
                    "id": canvas_id,
                    "kind": "smart",
                    "title": "SQLite shared canvas",
                    "icon": "layers",
                    "owner_id": self.actor["id"],
                    "owner_username": self.actor["username"],
                    "visibility": "shared",
                    "created_by": self.actor["id"],
                    "updated_by": self.actor["id"],
                    "project": "default",
                    "created_at": 100,
                    "updated_at": 600,
                    "revision": 4,
                    "nodes": [
                        {
                            "id": "image-a",
                            "type": "smart-image",
                            "images": [{"url": "https://example.test/shared.png"}],
                        }
                    ],
                    "connections": [],
                },
                operation_id="migration:sqlite-shared-canvas",
            ),
        )
        legacy_path = Path(
            self.main.current_workspace_content().smart_canvas(canvas_id)
        )
        self.main.CANVAS_SYNC = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: 600,
            workspace_id=self.main.current_workspace_id,
            canvas_store=lambda: store,
        )
        share = self.main.AUTH_SYSTEM.replace_canvas_share(
            self.main.current_workspace_id(),
            canvas_id,
            self.actor["id"],
        )
        self.client.post("/api/auth/logout")

        response = self.client.get(f"/api/shares/{share['token']}")

        self.assertEqual(response.status_code, 200)
        public = response.json()["canvas"]
        self.assertEqual(public["id"], canvas_id)
        self.assertEqual(public["title"], "SQLite shared canvas")
        self.assertEqual([node["id"] for node in public["nodes"]], ["image-a"])
        self.assertNotIn("owner_id", public)
        self.assertFalse(legacy_path.exists())

    def test_public_trash_list_uses_sqlite_deleted_projection(self):
        root = Path(self.temporary.name)
        store = SqliteCanvasStore(
            root / "sqlite-trash" / "canvas-content.sqlite3",
            workspace_id="sqlite-trash-contract",
            now_ms=lambda: 700,
        )
        canvas_id = "sqlite-trashed-canvas"
        store.commit(
            canvas_id,
            self.actor,
            CanvasIntent.import_canvas(
                {
                    "id": canvas_id,
                    "kind": "smart",
                    "title": "SQLite trashed canvas",
                    "icon": "layers",
                    "owner_id": self.actor["id"],
                    "owner_username": self.actor["username"],
                    "visibility": "shared",
                    "created_by": self.actor["id"],
                    "updated_by": self.actor["id"],
                    "project": "default",
                    "created_at": 100,
                    "updated_at": 650,
                    "deleted_at": 600,
                    "revision": 2,
                    "nodes": [{"id": "node-a", "type": "smart-image"}],
                    "connections": [],
                },
                operation_id="migration:sqlite-trashed-canvas",
            ),
        )
        sync = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: 700,
            canvas_store=lambda: store,
        )
        self.main.CANVAS_SYNC = sync
        self.main.CANVAS_LIST_INDEX = CanvasListIndex(
            lambda: root / "legacy-trash-must-stay-absent",
            index_file=lambda: root / "legacy-trash-index-must-stay-absent.json",
            record_loader=sync.list_canvas_items,
        )

        active = self.client.get("/api/canvases")
        trash = self.client.get("/api/canvases/trash")

        self.assertEqual(active.status_code, 200)
        self.assertEqual(active.json()["canvases"], [])
        self.assertEqual(trash.status_code, 200)
        self.assertEqual(
            [item["id"] for item in trash.json()["canvases"]],
            [canvas_id],
        )
        self.assertEqual(trash.json()["canvases"][0]["deleted_at"], 600)

    def test_public_trash_and_restore_commands_use_sqlite_authority(self):
        root = Path(self.temporary.name)
        store = SqliteCanvasStore(
            root / "sqlite-trash-commands" / "canvas-content.sqlite3",
            workspace_id=self.main.current_workspace_id(),
            now_ms=lambda: 800,
        )
        canvas_id = "sqlite-trash-command-canvas"
        store.commit(
            canvas_id,
            self.actor,
            CanvasIntent.import_canvas(
                {
                    "id": canvas_id,
                    "kind": "smart",
                    "title": "SQLite trash command canvas",
                    "icon": "layers",
                    "owner_id": self.actor["id"],
                    "owner_username": self.actor["username"],
                    "visibility": "shared",
                    "created_by": self.actor["id"],
                    "updated_by": self.actor["id"],
                    "project": "default",
                    "created_at": 100,
                    "updated_at": 700,
                    "revision": 2,
                    "nodes": [],
                    "connections": [],
                },
                operation_id="migration:sqlite-trash-command-canvas",
            ),
        )
        legacy_path = Path(
            self.main.current_workspace_content().smart_canvas(canvas_id)
        )
        sync = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: 800,
            administration=self.main.AUTH_SYSTEM,
            workspace_id=self.main.current_workspace_id,
            canvas_store=lambda: store,
        )
        self.main.CANVAS_SYNC = sync
        self.main.CANVAS_LIST_INDEX = CanvasListIndex(
            lambda: root / "legacy-trash-command-must-stay-absent",
            index_file=lambda: root / "legacy-trash-command-index.json",
            record_loader=sync.list_canvas_items,
        )

        deleted = self.client.delete(f"/api/canvases/{canvas_id}")
        trash = self.client.get("/api/canvases/trash")
        restored = self.client.post(f"/api/canvases/{canvas_id}/restore")
        active = self.client.get("/api/canvases")

        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(deleted.json(), {"ok": True})
        self.assertEqual([item["id"] for item in trash.json()["canvases"]], [canvas_id])
        self.assertEqual(restored.status_code, 200)
        restored_canvas = restored.json()["canvas"]
        self.assertEqual(restored_canvas["id"], canvas_id)
        self.assertNotIn("deleted_at", restored_canvas)
        self.assertEqual(restored_canvas["updated_at"], 700)
        self.assertEqual(restored_canvas["updated_by"], self.actor["id"])
        self.assertEqual(restored_canvas["revision"], 2)
        self.assertEqual(trash.json()["canvases"][0]["updated_at"], 700)
        self.assertEqual(trash.json()["canvases"][0]["updated_by"], self.actor["id"])
        self.assertEqual(trash.json()["canvases"][0]["revision"], 2)
        self.assertEqual([item["id"] for item in active.json()["canvases"]], [canvas_id])
        self.assertFalse(legacy_path.exists())

    def test_public_purge_command_permanently_deletes_sqlite_canvas(self):
        root = Path(self.temporary.name)
        store = SqliteCanvasStore(
            root / "sqlite-purge-command" / "canvas-content.sqlite3",
            workspace_id=self.main.current_workspace_id(),
            now_ms=lambda: 900,
        )
        canvas_id = "sqlite-purge-command-canvas"
        store.commit(
            canvas_id,
            self.actor,
            CanvasIntent.import_canvas(
                {
                    "id": canvas_id,
                    "kind": "smart",
                    "title": "SQLite purge command canvas",
                    "icon": "layers",
                    "owner_id": self.actor["id"],
                    "owner_username": self.actor["username"],
                    "visibility": "shared",
                    "created_by": self.actor["id"],
                    "updated_by": self.actor["id"],
                    "project": "default",
                    "created_at": 100,
                    "updated_at": 800,
                    "revision": 2,
                    "nodes": [],
                    "connections": [],
                },
                operation_id="migration:sqlite-purge-command-canvas",
            ),
        )
        sync = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: 900,
            administration=self.main.AUTH_SYSTEM,
            workspace_id=self.main.current_workspace_id,
            canvas_store=lambda: store,
        )
        self.main.CANVAS_SYNC = sync
        self.main.CANVAS_LIST_INDEX = CanvasListIndex(
            lambda: root / "legacy-purge-command-must-stay-absent",
            index_file=lambda: root / "legacy-purge-command-index.json",
            record_loader=sync.list_canvas_items,
        )

        self.assertEqual(
            self.client.delete(f"/api/canvases/{canvas_id}").status_code,
            200,
        )
        purged = self.client.delete(f"/api/canvases/{canvas_id}/purge")

        self.assertEqual(purged.status_code, 200)
        self.assertEqual(purged.json(), {"ok": True})
        self.assertEqual(self.client.get("/api/canvases/trash").json()["canvases"], [])
        self.assertEqual(self.client.get(f"/api/canvases/{canvas_id}").status_code, 404)

    def test_public_create_command_persists_new_canvas_in_sqlite_only(self):
        root = Path(self.temporary.name)
        store = SqliteCanvasStore(
            root / "sqlite-create-command" / "canvas-content.sqlite3",
            workspace_id=self.main.current_workspace_id(),
            now_ms=lambda: 1000,
        )
        sync = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: 1000,
            workspace_id=self.main.current_workspace_id,
            canvas_store=lambda: store,
        )
        self.main.CANVAS_SYNC = sync
        self.main.CANVAS_LIST_INDEX = CanvasListIndex(
            lambda: root / "legacy-create-command-must-stay-absent",
            index_file=lambda: root / "legacy-create-command-index.json",
            record_loader=sync.list_canvas_items,
        )

        created = self.client.post(
            "/api/canvases",
            json={
                "title": "SQLite created canvas",
                "kind": "smart",
                "project": "default",
                "board_x": 11,
                "board_y": 22,
            },
        )

        self.assertEqual(created.status_code, 200)
        canvas = created.json()["canvas"]
        self.assertEqual(canvas["title"], "SQLite created canvas")
        self.assertEqual(canvas["kind"], "smart")
        self.assertEqual(canvas["board_x"], 11.0)
        self.assertEqual(canvas["board_y"], 22.0)
        self.assertEqual(canvas["nodes"], [])
        self.assertEqual(canvas["connections"], [])
        listed = self.client.get("/api/canvases").json()["canvases"]
        self.assertEqual([item["id"] for item in listed], [canvas["id"]])
        self.assertEqual(listed[0]["node_count"], 0)
        self.assertFalse(
            Path(
                self.main.current_workspace_content().smart_canvas(canvas["id"])
            ).exists()
        )

    def test_public_project_delete_moves_sqlite_canvases_to_default_project(self):
        root = Path(self.temporary.name)
        clock = {"now": 1050}
        project = self.client.post(
            "/api/projects",
            json={"name": "Campaign archive"},
        ).json()["project"]
        store = SqliteCanvasStore(
            root / "sqlite-project-delete" / "canvas-content.sqlite3",
            workspace_id=self.main.current_workspace_id(),
            now_ms=lambda: clock["now"],
        )
        sync = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: clock["now"],
            workspace_id=self.main.current_workspace_id,
            canvas_store=lambda: store,
        )
        self.main.CANVAS_SYNC = sync
        self.main.CANVAS_LIST_INDEX = CanvasListIndex(
            lambda: root / "legacy-project-delete-index-must-stay-absent",
            index_file=lambda: root / "legacy-project-delete-index.json",
            record_loader=sync.list_canvas_items,
        )
        created = [
            self.client.post(
                "/api/canvases",
                json={
                    "title": title,
                    "kind": "smart",
                    "project": project["id"],
                },
            ).json()["canvas"]
            for title in ("Campaign one", "Campaign two")
        ]

        clock["now"] = 1100
        deleted = self.client.delete(f"/api/projects/{project['id']}")
        default_canvases = self.client.get(
            "/api/canvases?project=default&limit=20"
        ).json()["canvases"]

        self.assertEqual(deleted.status_code, 200)
        self.assertEqual(deleted.json(), {"ok": True, "moved": 2})
        self.assertEqual(
            {canvas["id"] for canvas in created},
            {canvas["id"] for canvas in default_canvases},
        )
        self.assertTrue(
            all(canvas["project"] == "default" for canvas in default_canvases)
        )
        created_edit_facts = {
            canvas["id"]: (
                canvas["updated_at"],
                canvas["updated_by"],
                canvas["revision"],
            )
            for canvas in created
        }
        self.assertEqual(
            {
                canvas["id"]: (
                    canvas["updated_at"],
                    canvas["updated_by"],
                    canvas["revision"],
                )
                for canvas in default_canvases
            },
            created_edit_facts,
        )
        self.assertNotIn(
            project["id"],
            {
                item["id"]
                for item in self.client.get("/api/projects").json()["projects"]
            },
        )
        self.assertTrue(
            all(
                not Path(
                    self.main.current_workspace_content().smart_canvas(canvas["id"])
                ).exists()
                for canvas in created
            )
        )

    def test_public_metadata_command_updates_sqlite_list_projection(self):
        root = Path(self.temporary.name)
        clock = {"now": 1100}
        store = SqliteCanvasStore(
            root / "sqlite-metadata-command" / "canvas-content.sqlite3",
            workspace_id=self.main.current_workspace_id(),
            now_ms=lambda: clock["now"],
        )
        sync = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: clock["now"],
            workspace_id=self.main.current_workspace_id,
            canvas_store=lambda: store,
        )
        self.main.CANVAS_SYNC = sync
        self.main.CANVAS_LIST_INDEX = CanvasListIndex(
            lambda: root / "legacy-metadata-command-must-stay-absent",
            index_file=lambda: root / "legacy-metadata-command-index.json",
            record_loader=sync.list_canvas_items,
        )
        created = self.client.post(
            "/api/canvases",
            json={"title": "Before metadata", "kind": "smart"},
        ).json()["canvas"]
        clock["now"] = 1150

        updated = self.client.post(
            f"/api/canvases/{created['id']}/meta",
            json={
                "title": "After metadata",
                "pinned": True,
                "board_x": 31,
                "board_y": 47,
                "cover_url": "/assets/custom-cover.png",
                "cover_node_id": "node-cover",
                "cover_image_index": 2,
            },
        )

        self.assertEqual(updated.status_code, 200)
        item = updated.json()["canvas"]
        self.assertEqual(item["title"], "After metadata")
        self.assertTrue(item["pinned"])
        self.assertEqual(item["board_x"], 31.0)
        self.assertEqual(item["board_y"], 47.0)
        self.assertEqual(item["cover_url"], "/assets/custom-cover.png")
        self.assertTrue(item["cover_custom"])
        self.assertEqual(item["cover_node_id"], "node-cover")
        self.assertEqual(item["cover_image_index"], 2)
        self.assertEqual(item["updated_at"], 1150)
        self.assertEqual(item["updated_by"], self.actor["id"])
        self.assertEqual(item["revision"], 0)
        clock["now"] = 1175
        management = self.client.post(
            f"/api/canvases/{created['id']}/meta",
            json={"pinned": False, "board_x": 45, "color": "amber"},
        ).json()["canvas"]
        self.assertEqual(management["updated_at"], 1150)
        self.assertEqual(management["updated_by"], self.actor["id"])
        self.assertEqual(management["revision"], 0)
        listed = self.client.get("/api/canvases").json()["canvases"]
        self.assertEqual(listed, [management])

    def test_public_visibility_command_revokes_sqlite_canvas_share(self):
        root = Path(self.temporary.name)
        clock = {"now": 1200}
        store = SqliteCanvasStore(
            root / "sqlite-visibility-command" / "canvas-content.sqlite3",
            workspace_id=self.main.current_workspace_id(),
            now_ms=lambda: clock["now"],
        )
        sync = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: clock["now"],
            administration=self.main.AUTH_SYSTEM,
            workspace_id=self.main.current_workspace_id,
            canvas_store=lambda: store,
        )
        self.main.CANVAS_SYNC = sync
        self.main.CANVAS_LIST_INDEX = CanvasListIndex(
            lambda: root / "legacy-visibility-command-must-stay-absent",
            index_file=lambda: root / "legacy-visibility-command-index.json",
            record_loader=sync.list_canvas_items,
        )
        created = self.client.post(
            "/api/canvases",
            json={"title": "Visibility command", "kind": "smart"},
        ).json()["canvas"]
        share = self.client.post(f"/api/canvases/{created['id']}/share")
        self.assertEqual(share.status_code, 200)
        token = share.json()["token"]
        after_share = self.client.get(
            f"/api/canvases/{created['id']}"
        ).json()["canvas"]
        self.assertEqual(after_share["updated_at"], created["updated_at"])
        self.assertEqual(after_share["updated_by"], created["updated_by"])
        self.assertEqual(after_share["revision"], created["revision"])
        clock["now"] = 1250

        updated = self.client.put(
            f"/api/canvases/{created['id']}/visibility",
            json={"visibility": "private"},
        )

        self.assertEqual(updated.status_code, 200)
        private = updated.json()["canvas"]
        self.assertEqual(private["visibility"], "private")
        self.assertEqual(private["updated_at"], created["updated_at"])
        self.assertEqual(private["updated_by"], created["updated_by"])
        self.assertEqual(private["revision"], created["revision"])
        self.client.post("/api/auth/logout")
        self.assertEqual(self.client.get(f"/api/shares/{token}").status_code, 404)

    def test_public_touch_command_preserves_sqlite_canvas_edit_facts(self):
        root = Path(self.temporary.name)
        clock = {"now": 1300}
        store = SqliteCanvasStore(
            root / "sqlite-touch-command" / "canvas-content.sqlite3",
            workspace_id=self.main.current_workspace_id(),
            now_ms=lambda: clock["now"],
        )
        sync = CanvasSync(
            content=self.main.current_workspace_content,
            now_ms=lambda: clock["now"],
            workspace_id=self.main.current_workspace_id,
            canvas_store=lambda: store,
        )
        self.main.CANVAS_SYNC = sync
        self.main.CANVAS_LIST_INDEX = CanvasListIndex(
            lambda: root / "legacy-touch-command-must-stay-absent",
            index_file=lambda: root / "legacy-touch-command-index.json",
            record_loader=sync.list_canvas_items,
        )
        created = self.client.post(
            "/api/canvases",
            json={"title": "Touch command", "kind": "smart"},
        ).json()["canvas"]
        clock["now"] = 1400

        touched = self.client.post(f"/api/canvases/{created['id']}/touch")

        self.assertEqual(touched.status_code, 200)
        touched_canvas = touched.json()["canvas"]
        self.assertEqual(touched.json()["updated_at"], created["updated_at"])
        self.assertEqual(touched_canvas["updated_at"], created["updated_at"])
        self.assertEqual(touched_canvas["updated_by"], created["updated_by"])
        self.assertEqual(touched_canvas["revision"], created["revision"])
        listed = self.client.get("/api/canvases").json()["canvases"]
        self.assertEqual(listed[0]["updated_at"], created["updated_at"])
        self.assertEqual(listed[0]["updated_by"], created["updated_by"])
        self.assertEqual(listed[0]["revision"], created["revision"])

    def test_smart_realtime_contract_omits_local_view_state_and_blocks_snapshot(self):
        canvas = self.create_canvas("smart")
        canvas_path = f"/ws/canvases/{canvas['id']}?layout_gap=64&client_id=smart-tab-a"
        with self.client.websocket_connect(canvas_path) as socket:
            snapshot = receive_canvas_message(socket, "canvas_snapshot")
            self.assertEqual(snapshot["type"], "canvas_snapshot")
            self.assertEqual(snapshot["revision"], 0)
            self.assertNotIn("viewport", snapshot["canvas"])
            self.assertNotIn("_realtime", snapshot["canvas"])
            for operation_id, changes in (
                ("smart-tab-a:empty-0001", {}),
                (
                    "smart-tab-a:equal-0001",
                    {
                        "canvas_updates": [
                            {"path": ["title"], "value": canvas["title"]}
                        ]
                    },
                ),
            ):
                socket.send_json(
                    {
                        "type": "canvas_mutation",
                        "canvas_id": canvas["id"],
                        "operation": {
                            "operation_id": operation_id,
                            "base_revision": 0,
                            "changes": changes,
                        },
                    }
                )
                acknowledgement = receive_canvas_message(socket, "canvas_mutation")
                self.assertEqual(acknowledgement["type"], "canvas_mutation")
                self.assertEqual(acknowledgement["revision"], 0)
                self.assertTrue(
                    all(
                        not entries
                        for entries in acknowledgement["changes"].values()
                    )
                )

        after_browse = self.client.get(
            f"/api/canvases/{canvas['id']}"
        ).json()["canvas"]
        self.assertEqual(after_browse["updated_at"], canvas["updated_at"])
        self.assertEqual(after_browse["updated_by"], canvas["updated_by"])
        self.assertEqual(after_browse["revision"], canvas["revision"])

        rejected = self.client.put(
            f"/api/canvases/{canvas['id']}",
            json={
                "title": "Old snapshot",
                "nodes": [],
                "connections": [],
                "viewport": {"x": 1, "y": 2, "scale": 3},
            },
        )
        self.assertEqual(rejected.status_code, 409)
        detail = rejected.json()["detail"]
        self.assertEqual(detail["code"], "realtime_mutation_required")
        self.assertEqual(detail["revision"], 0)
        self.assertNotIn("viewport", detail["canvas"])
        self.assertNotIn("_realtime", detail["canvas"])


if __name__ == "__main__":
    unittest.main()

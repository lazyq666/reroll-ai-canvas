import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from infinite_canvas.canvas_corpus import CanvasCorpus, CorpusQuery
from infinite_canvas.canvas_store import CanvasIntent, SqliteCanvasStore
from infinite_canvas.canvas_sync import CanvasSync
from infinite_canvas.turso_stores import FencedTursoConnection, TursoCanvasStore
from tests import test_agent_api
from tests.test_agent_api import SESSION_COOKIE
from tests.test_canvas_sync import ADMIN, FakeContent
from tests.test_turso_sqlite import SqlitePipeline


DESIGNER = {"id": "designer", "username": "designer", "role": "designer", "project_ids": ["default"]}
PROMPT = "窑火照亮陶瓷灯笼\n" + ("Fine porcelain texture with layered reflections.\n" * 240) + "完整结尾"
ACTUAL_PROMPT = "Photograph the ceramic lantern\n" + PROMPT
SECRET = "/assets/output/private-lantern.png"
TRASH = "/assets/input/deleted-lantern.png"
PRIVATE_REFERENCE = "/assets/input/private-only-reference.png"


def document(canvas_id, actor, nodes, *, logs=(), templates=(), title="", **fields):
    return {
        "id": canvas_id, "title": title or canvas_id, "project": "default", "kind": "smart",
        "visibility": "shared", "owner_id": actor["id"], "owner_username": actor["username"],
        "created_at": 1, "updated_at": 10, "nodes": nodes, "connections": [],
        "logs": list(logs), "prompt_templates": list(templates), **fields,
    }


def seed(store, canvas, actor):
    store.commit(canvas["id"], actor, CanvasIntent.import_canvas(
        {key: value for key, value in canvas.items() if key != "logs"},
        operation_id="corpus:import:" + canvas["id"],
    ))
    for log in canvas["logs"]:
        store.commit(canvas["id"], actor, CanvasIntent.append_final_log(
            log, operation_id="corpus:log:" + log["id"],
        ))


def fixture_documents(admin):
    output = {"url": "/assets/output/lantern.png", "kind": "image", "width": 1024, "height": 1365}
    fixtures = [
        document("public", admin, [
            {
                "id": "upload", "type": "smart-image", "title": "Clay upload",
                "images": [{"url": "/assets/input/clay.webp", "kind": "image"}],
            },
            {
                "id": "result", "type": "smart-image", "title": "Ceramic lantern", "x": 128, "y": 88,
                "runPrompt": PROMPT, "runModelPrompt": ACTUAL_PROMPT, "promptDraftText": "Editable lantern draft",
                "runAt": 60, "runSettings": {
                    "apiKind": "image", "provider_id": "fixture", "model": "porcelain-v2", "ratio": "portrait43",
                    "resolution": "2k", "outputFormat": "png", "apiKey": "credential-fixture",
                },
                "runInputRefs": [
                    {"url": "/assets/input/clay.webp", "label": "clay"},
                    {"url": "/api/storage-files/generated/private-lantern.png"},
                    {"url": "/assets/output/orphan.png", "sourceCanvasId": "private"},
                    {"url": TRASH},
                    {"url": PRIVATE_REFERENCE},
                ],
                "manualInputRefs": [{"url": "/assets/input/color.webp", "width": 64, "height": 80}],
                "images": [output],
            },
            {
                "id": "motion", "type": "smart-image", "title": "Lantern motion", "runPrompt": "Lantern moves",
                "task_state": "succeeded", "runAt": 100, "runSettings": {
                    "apiKind": "video", "videoProvider": "fixture", "videoModel": "motion-v1",
                    "videoDuration": 6, "videoAspect": "16:9", "videoResolution": "720p", "videoGenerateAudio": False,
                },
                "images": [{"url": "/assets/output/motion.mp4", "kind": "video"}],
            },
            {
                "id": "text", "type": "smart-prompt", "title": "Text run", "textGenerationOutput": True,
                "text": "The finished lantern description.", "runAt": 93,
                "generationInputSnapshot": {
                    "prompt": "Describe this lantern", "settings": {"apiKind": "text", "model": "writer"},
                },
            },
        ], title="Studio archive", templates=[
            {"id": "template", "name": "Glaze", "positive": "Ceramic test", "negative": "blown highlights", "updated_at": 12},
        ], logs=[
            {"id": "current-log", "nodeId": "result", "createdAt": 90, "status": "success", "model": "friendly name",
             "request": {"provider_id": "fixture", "model": "porcelain-v2"}, "prompt": ACTUAL_PROMPT, "outputs": [output]},
            {"id": "old-log", "nodeId": "removed-node", "createdAt": 21, "status": "success", "model": "old-label",
             "request": {"provider_id": "fixture", "model": "historical", "size": "512x768"},
             "prompt": "Lantern study that survives a removed node.\n" + PROMPT,
             "outputs": [{"url": "/assets/output/previous.png", "width": 512, "height": 768},
                         {"url": SECRET}]},
            {"id": "failed-log", "nodeId": "result", "createdAt": 110, "status": "failed",
             "model": "failed-model", "prompt": "Lantern failed"},
        ]),
        document("private", admin, [
            {"id": "private-node", "title": "Private lantern secret", "text": "Protected orchid",
             "images": [{"url": SECRET, "kind": "image"},
                        {"url": "/assets/input/clay.webp", "sourceCanvasId": "public"}],
             "manualInputRefs": [{"url": PRIVATE_REFERENCE}]},
        ], visibility="private"),
        document("deleted", admin, [
            {"id": "deleted-node", "text": "Deleted lantern", "images": [{"url": TRASH}]},
        ], deleted_at=4),
        document("project-blocked", admin, [
            {"id": "other-project-node", "text": "Unassigned project lantern"},
        ], project="unassigned"),
    ]
    return fixtures


class CorpusStorageTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.documents = fixture_documents(ADMIN)
        self.store = SqliteCanvasStore(self.root / "canvas.db", workspace_id="workspace")
        for canvas in self.documents:
            seed(self.store, canvas, ADMIN)
        self.corpus = CanvasCorpus(self.store.read_corpus)

    def search(self, **filters):
        return self.corpus.search(DESIGNER, CorpusQuery(**filters))

    def test_complete_recipe_and_search_filters(self):
        results = self.search(q="陶瓷灯笼 结尾", kind="solutions", media_kind="image",
                              model="PORCELAIN", canvas_id="public", succeeded_only=True)
        self.assertEqual(results["total"], 1)
        result, = results["items"]
        self.assertEqual(result["prompt"], PROMPT)
        self.assertEqual(result["model_prompt"], ACTUAL_PROMPT)
        self.assertEqual(result["draft_prompt"], "Editable lantern draft")
        self.assertEqual(result["recipe"]["prompt"], ACTUAL_PROMPT)
        self.assertEqual(result["recipe"]["model"], {"provider_id": "fixture", "model": "porcelain-v2"})
        self.assertEqual(result["recipe"]["params"], {
            "aspect_ratio": "3:4", "resolution_tier": "2K", "output_format": "png",
        })
        self.assertEqual(result["node"]["x"], 128)
        self.assertIn("node_id=result", result["node_url"])
        self.assertEqual(result["canvas_title"], "Studio archive")
        self.assertNotIn("apiKey", result["run_settings"])
        self.assertEqual([ref["url"] for ref in result["references"]],
                         ["/assets/input/clay.webp", "/assets/input/color.webp"])
        reference = result["references"][0]
        self.assertEqual(reference["label"], "clay")
        self.assertIn(reference["media_id"], reference["download_url"])
        self.assertEqual(reference["url"], self.corpus.media(DESIGNER, reference["media_id"], "public")["url"])
        self.assertEqual(result["outputs"][0]["width"], 1024)
        self.assertIn("media-preview", result["thumbnail_url"])
        self.assertEqual(result, self.corpus.detail(DESIGNER, result["id"], "public"))

        video, = self.search(kind="solutions", media_kind="video", model="motion-v1")["items"]
        self.assertEqual(video["recipe"]["params"], {
            "duration_seconds": 6, "aspect_ratio": "16:9", "resolution": "720p", "generate_audio": False,
        })
        self.assertIn("media-preview", video["thumbnail_url"])
        text, = self.search(kind="media", media_kind="text")["items"]
        self.assertEqual(text["media"]["text"], "The finished lantern description.")

        template, = self.search(kind="prompts", q="blown highlights")["items"]
        self.assertEqual((template["prompt"], template["negative_prompt"]), ("Ceramic test", "blown highlights"))
        historical, = self.search(kind="solutions", model="historical")["items"]
        self.assertEqual(historical["recipe"]["params"], {"custom_size": "512x768"})
        self.assertTrue(historical["prompt"].endswith(PROMPT))
        self.assertEqual([output["url"] for output in historical["outputs"]], ["/assets/output/previous.png"])
        self.assertEqual(self.search(kind="assets", q="Clay upload")["items"][0]["origin"], "upload")
        self.assertIn("failed", {item["status"] for item in self.search(kind="solutions")["items"]})
        self.assertNotIn("failed", {
            item["status"] for item in self.search(kind="solutions", succeeded_only=True)["items"]
        })

    def test_scope_applies_before_filtering_pagination_and_detail(self):
        private_item, = self.corpus.search(ADMIN, CorpusQuery(canvas_id="private", kind="assets", q="private-lantern"))["items"]
        self.assertIsNone(self.corpus.detail(DESIGNER, private_item["id"]))
        self.assertIsNone(self.corpus.media(DESIGNER, private_item["media"]["media_id"]))
        for cid in ("private", "deleted", "project-blocked", "missing"):
            self.assertEqual(self.search(canvas_id=cid)["total"], 0)
        all_results = self.search(q="lantern")
        payload = json.dumps(all_results, ensure_ascii=False)
        for secret in (SECRET, TRASH, PRIVATE_REFERENCE, "Protected orchid", "orphan.png", "Unassigned project"):
            self.assertNotIn(secret, payload)
        first = self.search(q="lantern", limit=2)
        second = self.search(q="lantern", limit=2, offset=first["next_offset"])
        self.assertEqual(all_results["items"][:4], first["items"] + second["items"])
        self.assertEqual(first["total"], all_results["total"])
        self.assertEqual(self.search(q="lantern", kind="assets"), self.search(q="lantern", kind="media"))
        self.assertEqual(self.search()["total"], self.search(canvas_id="public")["total"])
        self.assertEqual(self.search(kind="solutions", q="ceramic lantern")["items"][0]["node_id"], "result")

    def test_legacy_json_uses_the_same_search_and_preserves_trash(self):
        canvases = self.root / "legacy"
        canvases.mkdir()
        for canvas in self.documents:
            (canvases / (canvas["id"] + ".json")).write_text(json.dumps(canvas), encoding="utf-8")
        sync = CanvasSync(now_ms=lambda: 9, content=lambda: FakeContent(canvases),
                          initial_admin=lambda: ADMIN, user_by_id=lambda _: ADMIN)
        legacy = CanvasCorpus(sync.read_corpus)
        filters = CorpusQuery(q="lantern", kind="solutions")
        actual = legacy.search(DESIGNER, filters)
        expected = self.corpus.search(DESIGNER, filters)
        self.assertEqual(actual, expected)
        self.assertTrue((canvases / "deleted.json").is_file())

    def test_turso_fenced_reads_never_issue_ddl_ctes_or_writes(self):
        remote = SqlitePipeline()
        self.addCleanup(remote.database.close)
        with sqlite3.connect(self.store.database_path) as local:
            remote.database.executescript("\n".join(local.iterdump()))
        remote.database.execute("PRAGMA foreign_keys = ON")
        fence = SimpleNamespace(workspace_id="workspace")
        cloud = TursoCanvasStore(lambda: FencedTursoConnection(
            "https://fixture.turso.io", "fixture", transport=remote, fence=fence,
        ), workspace_id="workspace")
        query = CorpusQuery(kind="all", q="lantern")
        self.assertEqual(CanvasCorpus(cloud.read_corpus).search(DESIGNER, query), self.corpus.search(DESIGNER, query))
        statements = [part["stmt"]["sql"] for _, call in remote.calls
                      for part in call["requests"] if part["type"] == "execute"]
        self.assertTrue(any("generation_log_outputs" in sql for sql in statements))
        self.assertTrue(all(sql.strip().split()[0] in ("SELECT", "PRAGMA") for sql in statements))


class CorpusHttpTests(unittest.TestCase):
    setUp = test_agent_api.AgentApiTests.setUp

    def test_browser_and_agent_search_details_and_download_recheck_permissions(self):
        reference = self.media.import_bytes(b"reference png", name="lantern-reference.png").public()
        output = self.media.import_bytes(b"generated png", name="lantern.png").public()
        canvas = document("corpus-http", self.admin, [{
            "id": "result", "type": "smart-image", "title": "Lantern", "runAt": 16,
            "runPrompt": PROMPT, "runInputRefs": [reference], "images": [output],
            "runSettings": {"apiKind": "image", "provider_id": "fixture", "model": "lantern-model"},
        }])
        seed(self.store, canvas, self.admin)
        agent_path = "/api/agent/v1/corpus/search"
        web_path = "/api/corpus/search"
        params = {"q": "完整结尾", "kind": "solutions", "succeeded_only": True}
        response = self.client.get(agent_path, params=params)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "private, no-store")
        result, = response.json()["items"]
        self.assertEqual(result["prompt"], PROMPT)
        self.assertEqual(self.client.get(result["detail_path"]).json(), result)
        self.assertEqual(self.client.get(agent_path, params={"kind": "unknown"}).status_code, 422)
        download = result["references"][0]["download_url"]
        self.assertEqual(self.client.get(download).content, b"reference png")
        self.assertEqual(self.client.get(result["outputs"][0]["download_url"]).content, b"generated png")
        self.assertEqual(self.client.get(web_path, params=params).status_code, 401)

        first_auth = self.client.headers.pop("Authorization")
        self.assertEqual(self.client.get(web_path, params=params).status_code, 401)
        self.client.cookies.set(SESSION_COOKIE, self.auth.create_session(self.other["id"]))
        self.assertEqual(self.client.get(web_path, params=params).json(), response.json())
        self.assertEqual(self.client.get(download).status_code, 401)
        self.assertEqual(self.client.get(agent_path, params=params).status_code, 401)

        token = self.auth.create_agent_token(self.other, "designer", ["authoring"])
        self.client.headers["Authorization"] = "Bearer " + token["token"]
        self.assertEqual(self.client.get(download).status_code, 200)
        self.store.commit(canvas["id"], self.admin, CanvasIntent.set_visibility(
            "private", operation_id="corpus:http:make-private",
        ))
        self.assertEqual(self.client.get(agent_path, params=params).json()["total"], 0)
        self.assertEqual(self.client.get(result["detail_path"]).status_code, 404)
        self.assertEqual(self.client.get(download).status_code, 403)
        self.assertEqual(self.client.get(download.split("?")[0]).status_code, 403)

        self.client.headers["Authorization"] = first_auth
        self.assertEqual(self.client.get(result["detail_path"]).status_code, 200)
        self.store.commit(canvas["id"], self.admin, CanvasIntent.trash_canvas(operation_id="corpus:http:trash"))
        self.assertEqual(self.client.get(result["detail_path"]).status_code, 404)
        self.assertEqual(self.client.get(download).status_code, 403)

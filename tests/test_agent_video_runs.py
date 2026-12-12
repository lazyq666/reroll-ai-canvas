"""Direct video requests accept only Account-owned references and results."""
import asyncio
import io
import json
import time
import unittest
from unittest.mock import AsyncMock, patch

import httpx

from infinite_canvas.providers import http_impl
import wave

from infinite_canvas.providers.core import Completed
from infinite_canvas.providers.runtime import ProviderOutput
from tests import test_agent_image_runs as fixtures
from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()
import main


VIDEO = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp42"


class Adapter(fixtures.ImageAdapter):
    async def execute(self, request):
        self.calls.append(request)
        while self.block:
            await asyncio.sleep(0.005)
        return Completed(ProviderOutput(legacy={"videos": [self.url]}))


class AgentVideoRunApiTests(unittest.TestCase):
    def setUp(self):
        self.fixture = fixtures.AgentImageRunApiTests()
        self.fixture.setUp()
        self.addCleanup(self.fixture.doCleanups)
        self.api, self.client = self.fixture.api, self.fixture.client
        model = {"provider_id": "fixture", "model": "video"}
        self.api.models = lambda: [{**model, "kind": "video"}]
        self.api.upload_extensions = main.AI_REFERENCE_EXTENSIONS
        self.contract = {
            "operation": "video.generate",
            "provider_id": "fixture", "model_id": "video",
            "support_state": "supported",
            "catalog_revision": self.api.catalog.revision,
            "capability_schema_version": 1,
            "inputs": {"text": {"minimum": 1, "maximum": 1},
                       **{kind: {"minimum": 0, "maximum": 3} for kind in ("image", "video", "audio")}},
            "parameters": {
                "aspect_ratio": {"type": "enum", "values": ["16:9", "9:16"]},
                "resolution": {"type": "enum", "values": ["720p", "1080p"]},
                "duration_seconds": {"type": "integer", "minimum": 2, "maximum": 15},
                "fps": {"type": "integer", "minimum": 12, "maximum": 30},
                **{key: {"type": "boolean", "values": [False, True]} for key in ("generate_audio", "camera_fixed")},
            },
            "output": {"kind": "video"},
        }
        self.api.resolve_model = lambda *_: self.contract
        capability = patch.object(main, "resolved_model_capability", return_value=self.contract)
        self.resolved_capability = capability.start()
        self.addCleanup(capability.stop)
        output = self.fixture.fixture.media.import_bytes(VIDEO, name="output.mp4").public()
        self.adapter = Adapter(output["url"])
        self.fixture.runs = main.GenerationRuns(
            executor=self.adapter, effects=fixtures.ImageEffects(),
            store_path=lambda: self.fixture.root / "video-runs.json",
        )
        self.api.compile_video = main._compile_agent_video_run

    def submit(self, **changes):
        body = {"request_id": "video job 1", "provider_id": "fixture", "model": "video", "prompt": "Clouds in motion"}
        return self.client.post("/api/agent/v1/video-runs", json={**body, **changes})

    def upload(self, name, data, mime):
        response = self.client.post("/api/agent/v1/media", files={"file": (name, data, mime)},
                                    headers={"Idempotency-Key": name})
        self.assertEqual(200, response.status_code, response.text)
        return {"media_id": response.json()["media_id"], "name": name}

    def wait(self, run_id):
        for _ in range(100):
            response = self.client.get(f"/api/agent/v1/video-runs/{run_id}")
            self.assertEqual(200, response.status_code, response.text)
            if response.json()["status"] != "pending":
                return response.json()
            time.sleep(0.01)
        self.fail("Video Run did not finish")

    def test_mixed_references_submit_idempotently_and_download(self):
        audio = io.BytesIO()
        with wave.open(audio, "wb") as writer:
            writer.setparams((1, 1, 8000, 0, "NONE", "not compressed"))
            writer.writeframes(b"\x80" * 800)
        refs = {
            "images": [self.upload("ref.png", self.fixture.png, "image/png")],
            "videos": [self.upload("ref.mp4", VIDEO, "video/mp4")],
            "audios": [self.upload("ref.wav", audio.getvalue(), "audio/wav")],
        }
        settings = {"aspect_ratio": "9:16", "resolution": "1080p", "duration": 6,
                    "fps": 24, "generate_audio": False, "camera_fixed": True,
                    "reference_mode": "multimodal_all_around"}
        self.adapter.block = True
        try:
            response = self.submit(**refs, **settings)
            self.assertEqual(200, response.status_code, response.text)
            accepted = response.json()
            self.assertEqual("pending", accepted["status"])
            run_id = accepted["run_id"]
            self.assertEqual(run_id, self.submit(**refs, **settings).json()["run_id"])
            self.assertEqual(409, self.submit(**refs, **settings, prompt="Different").status_code)
            lookup = self.client.get("/api/agent/v1/video-runs/by-request", params={"request_id": "video job 1"})
            self.assertEqual(run_id, lookup.json()["run_id"])
            self.assertEqual("pending", self.client.get(f"/api/agent/v1/video-runs/{run_id}").json()["status"])
        finally:
            self.adapter.block = False
        result = self.wait(run_id)
        self.assertEqual("succeeded", result["status"])
        self.assertEqual("video.generate", result["operation"])
        self.assertEqual(1, len(self.adapter.calls))
        request = self.adapter.calls[0].payload
        self.assertEqual(24, request.fps)
        self.assertEqual(6, request.duration)
        self.assertFalse(request.generate_audio)
        self.assertTrue(request.camerafixed)
        self.assertTrue(request.multimodal)
        self.assertEqual(["image", "video", "audio"], [row["kind"] for row in result["inputs"]])
        url = result["outputs"][0]["download_url"]
        download = self.client.get(url)
        self.assertEqual("video/mp4", download.headers["content-type"])
        self.assertEqual(VIDEO, download.content)
        self.assertEqual(404, self.client.get(url.rsplit("/", 1)[0] + "/1").status_code)
        self.assertEqual(404, self.client.get(f"/api/agent/v1/image-runs/{run_id}").status_code)

    def test_sqlite_receipt_stays_pending_before_provider_returns_a_remote_id(self):
        from infinite_canvas.agent_generation_runtime import AgentGenerationRuntime

        async def open_runtime():
            return await AgentGenerationRuntime.open(
                self.fixture.root / "agent-runs.sqlite3", workspace_id="workspace-a",
                executor=self.adapter, effects=fixtures.ImageEffects(),
            )

        portal = self.client.portal
        runtime = portal.call(open_runtime)
        self.addCleanup(portal.call, runtime.close)
        self.fixture.runs = runtime.runs
        self.adapter.block = True
        try:
            response = self.submit()
            self.assertEqual(200, response.status_code, response.text)
            run_id = response.json()["run_id"]
            receipt = self.client.get("/api/agent/v1/video-runs/by-request", params={"request_id": "video job 1"})
            self.assertEqual(200, receipt.status_code, receipt.text)
            self.assertEqual((run_id, "pending"), (receipt.json()["run_id"], receipt.json()["status"]))
            repeated = self.submit().json()
            self.assertEqual((run_id, "pending"), (repeated["run_id"], repeated["status"]))
        finally:
            self.adapter.block = False
        self.assertEqual("succeeded", self.wait(run_id)["status"])
        self.assertEqual(1, len(self.adapter.calls))

    def test_frames_and_results_require_the_correct_account_and_scope(self):
        image = self.upload("frame.png", self.fixture.png, "image/png")
        response = self.submit(first_frame=image, last_frame=image)
        self.assertEqual(200, response.status_code, response.text)
        run_id = response.json()["run_id"]
        result = self.wait(run_id)
        self.assertEqual(["first_frame", "last_frame"], [image.role for image in self.adapter.calls[0].payload.images])
        self.assertFalse(self.adapter.calls[0].payload.multimodal)
        fixture = self.fixture.fixture
        authoring = fixture.auth.create_agent_token(fixture.admin, "read-only", ["authoring"])
        owner_header = self.client.headers["Authorization"]
        self.client.headers["Authorization"] = "Bearer " + authoring["token"]
        self.assertEqual(403, self.submit().status_code)
        self.assertEqual(403, self.client.get(f"/api/agent/v1/video-runs/{run_id}").status_code)
        self.client.headers["Authorization"] = "Bearer " + fixture.auth.create_agent_token(
            fixture.other, "other", ["authoring", "run"])["token"]
        self.assertEqual(404, self.client.get(f"/api/agent/v1/video-runs/{run_id}").status_code)
        self.assertEqual(404, self.client.get(result["outputs"][0]["download_url"]).status_code)
        self.assertEqual(404, self.submit(first_frame=image).status_code)
        self.client.headers["Authorization"] = owner_header
        fixture.auth.revoke_agent_token(fixture.admin, fixture.token["id"])
        self.assertEqual(401, self.client.get(f"/api/agent/v1/video-runs/{run_id}").status_code)

    def test_invalid_media_and_model_settings_do_not_call_provider(self):
        response = self.client.post("/api/agent/v1/media", files={"file": ("bad.mp4", b"not video", "video/mp4")},
                                    headers={"Idempotency-Key": "bad-video"})
        self.assertEqual(422, response.status_code, response.text)
        photo = self.upload("frame.png", self.fixture.png, "image/png")
        self.assertEqual(404, self.submit(videos=[photo]).status_code)
        self.assertEqual(422, self.submit(first_frame=photo, reference_mode="multimodal_all_around").status_code)
        self.assertEqual(422, self.submit(duration=1).status_code)
        self.assertEqual(422, self.submit(fps=44).status_code)
        self.assertEqual([], self.adapter.calls)


class VideoRecoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_http_recovery_queries_video_task_without_replaying_a_submission(self):
        provider = {"id": "http-fixture", "base_url": "https://example.invalid"}
        raw = {"status": "succeeded", "video_url": "https://example.invalid/result.mp4"}
        with (patch.object(http_impl, "wait_for_video_task", new=AsyncMock(return_value=raw)) as poll,
              patch.object(http_impl, "fetch_image_task_payload", new=AsyncMock()) as image_poll):
            result = await http_impl.recover_http_image_task(provider, "existing-video-ref", "video")
        self.assertEqual(["https://example.invalid/result.mp4"], result["videos"])
        self.assertEqual("existing-video-ref", result["task_id"])
        self.assertEqual((provider, "existing-video-ref"), poll.await_args.args[1:])
        image_poll.assert_not_awaited()

    async def test_generic_http_adapter_sends_fps_and_explicit_false_options(self):
        provider = {"id": "http-fixture", "protocol": "openai", "base_url": "https://example.invalid"}
        requests = []

        def respond(request):
            requests.append(json.loads(request.content))
            return httpx.Response(200, json={"video_url": "https://example.invalid/cut.mp4"})

        payload = main.CanvasVideoRequest(
            prompt="Clouds", provider_id=provider["id"], model="any-video",
            fps=24, camerafixed=False, generate_audio=False, reference_mode="image_to_video",
        )
        client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
        with (patch.object(main, "provider_env_key_value", return_value="fixture-token"),
              patch.object(http_impl.httpx, "AsyncClient", return_value=client)):
            result = await http_impl.generate_http_provider_video(payload, provider, on_remote=lambda _: None)
        self.assertEqual(["https://example.invalid/cut.mp4"], result["videos"])
        self.assertEqual(24, requests[0]["fps"])
        self.assertIs(requests[0]["generate_audio"], False)
        self.assertIs(requests[0]["camerafixed"], False)

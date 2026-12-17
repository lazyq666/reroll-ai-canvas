"""Workspace Agent generation persists independently of Canvas generation."""
import asyncio
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest

from infinite_canvas.generation_effect_dispatcher import GenerationRunStoreExecutor
from infinite_canvas.generation_run_lifecycle import AsyncGenerationRunLifecycleStore
from infinite_canvas.generation_run_store import SqliteGenerationRunStore
from infinite_canvas.generation_runs import Background, GenerationRuns, ImageRun, RecoveryRun, VideoRun
from infinite_canvas.providers.core import Completed, Pending
from infinite_canvas.providers.runtime import ProviderOutput


class Provider:
    def __init__(self):
        self.calls = []

    async def execute(self, request):
        self.calls.append(request.prompt)
        return Completed(ProviderOutput(legacy={"images": ["/assets/output/test.png"]}))


class AgentGenerationRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_paid_mask_download_recovery_finishes_without_another_submission(self):
        from infinite_canvas.agent_generation_runtime import AgentGenerationRuntime
        from infinite_canvas.image_repair import BINARY_MASK_VERSION
        from infinite_canvas.outbound_security import OutboundUrlError

        calls = []

        class Offline:
            async def execute(self, request):
                calls.append("POST")
                return Completed(ProviderOutput(media=({
                    "type": "url", "value": "https://result-2.65535.space/jobs/img_old/0.jpg",
                },)))

            async def prepare(self, run_id, request, output):
                calls.append("GET")
                if calls.count("GET") == 1:
                    raise ValueError("image_download_failed")
                raise ValueError("image_download_failed") from OutboundUrlError("private.invalid")

        queue = Offline()
        with tempfile.TemporaryDirectory() as directory:
            async def start():
                return await AgentGenerationRuntime.open(Path(directory) / "agent.sqlite3", workspace_id="snapshot",
                                                         executor=queue, effects=queue)
            runtime = await start()
            try:
                request = ImageRun(prompt="Repair", publication="agent-image", settings={
                    "model": "gemini-nano-banana-3", "output_format": "png",
                    "local_repair": {"version": BINARY_MASK_VERSION},
                })
                with self.assertRaisesRegex(ValueError, "image_download_failed"):
                    await runtime.runs.start(request, owner="owner", key="repair",
                                             public_metadata={"surface": "agent-repair"})
                self.assertEqual(1, runtime.runs.active_count())
            finally:
                await runtime.close()
            runtime = await start()
            try:
                for _ in range(50):
                    if runtime.runs.active_count() == 0:
                        break
                    await asyncio.sleep(.01)
                self.assertEqual(0, runtime.runs.active_count())
                record = await runtime.runs.start(request, owner="owner", key="repair")
                self.assertEqual("failed", record.status)
                self.assertFalse(record.recoverable)
                self.assertEqual({"http_status": 502, "reason": "repair_download_blocked"},
                                 record.public_metadata["provider_failure"])
                self.assertNotIn("private.invalid", record.error)
                self.assertEqual(["POST", "GET", "GET"], calls)
            finally:
                await runtime.close()

    async def test_each_queue_completes_while_the_other_database_has_a_write_lock(self):
        from infinite_canvas.agent_generation_runtime import AgentGenerationRuntime

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            canvas_db, agent_db = root / "generation-runs.sqlite3", root / "agent-runs.sqlite3"
            provider = Provider()
            canvas_store = SqliteGenerationRunStore(canvas_db, workspace_id="workspace-a")
            canvas_executor = GenerationRunStoreExecutor()
            self.addAsyncCleanup(canvas_executor.close)
            canvas = GenerationRuns(
                executor=provider, effects=None,
                lifecycle_store=AsyncGenerationRunLifecycleStore(
                    store=canvas_store, store_executor=canvas_executor),
            )
            agent = await AgentGenerationRuntime.open(
                agent_db, workspace_id="workspace-a", executor=provider, effects=None,
            )
            try:
                for blocked, blocked_db, free, free_db in (
                    (canvas, canvas_db, agent.runs, agent_db),
                    (agent.runs, agent_db, canvas, canvas_db),
                ):
                    with closing(sqlite3.connect(blocked_db)) as transaction:
                        transaction.execute("BEGIN IMMEDIATE")
                        waiting = asyncio.create_task(blocked.start(
                            ImageRun(prompt=blocked_db.name, settings={}), owner="owner"))
                        try:
                            await asyncio.sleep(0.03)
                            self.assertFalse(waiting.done())
                            finished = await asyncio.wait_for(free.start(
                                ImageRun(prompt=free_db.name, settings={}), owner="owner"), timeout=2)
                            await asyncio.wait_for(free.wait_for_lifecycle_projection(), timeout=2)
                            self.assertEqual("succeeded", finished.status)
                            with closing(sqlite3.connect(free_db)) as connection:
                                self.assertEqual(("succeeded",), connection.execute(
                                    "SELECT status FROM generation_runs WHERE run_id=?",
                                    (finished.id,),
                                ).fetchone())
                            self.assertIsNone(transaction.execute(
                                "SELECT status FROM generation_runs WHERE run_id=?", (finished.id,),
                            ).fetchone())
                        finally:
                            transaction.rollback()
                            await asyncio.wait_for(waiting, timeout=2)
                self.assertEqual(4, len(provider.calls))
            finally:
                await canvas.wait_for_lifecycle_projection()
                await agent.close()

    async def test_import_preserves_legacy_receipts_and_leaves_canvas_runs_in_place(self):
        from infinite_canvas.agent_generation_runtime import AgentGenerationRuntime, agent_request_key

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for sqlite in (False, True):
                with self.subTest(sqlite=sqlite):
                    provider = Provider()
                    store_executor = GenerationRunStoreExecutor()
                    legacy_path = root / "generation-runs.json"
                    legacy_store = SqliteGenerationRunStore(root / "generation-runs.sqlite3", workspace_id="workspace-a") if sqlite else None
                    runs = GenerationRuns(
                        executor=provider, effects=None, store_path=None if sqlite else lambda: legacy_path,
                        lifecycle_store=(AsyncGenerationRunLifecycleStore(
                            store=legacy_store, store_executor=store_executor) if sqlite else None),
                    )
                    try:
                        original = await runs.start(
                            ImageRun(prompt="previous CLI image", settings={}), owner="owner",
                            key="agent-image:previous",
                            public_metadata={"surface": "agent-image", "request_id": "previous "},
                        )
                        canvas_run = await runs.start(
                            ImageRun(prompt="canvas", settings={}), owner="owner", key="canvas",
                        )
                        await runs.wait_for_lifecycle_projection()
                        if not sqlite:
                            # Canvas must preserve old Agent receipts even if opening the new store fails.
                            canvas = GenerationRuns(
                                executor=provider, effects=None, store_path=lambda: legacy_path,
                                excluded_surface="agent-image",
                            )
                            await canvas.start(ImageRun(prompt="next canvas", settings={}), owner="owner")
                        agent = await AgentGenerationRuntime.open(
                            root / str(sqlite) / "agent-runs.sqlite3", workspace_id="workspace-a",
                            executor=provider, effects=None, legacy_json=legacy_path, legacy_store=legacy_store,
                        )
                        try:
                            receipt = await agent.runs.find_by_key(
                                owner="owner", key=agent_request_key("agent-image", "previous "),
                            )
                            self.assertEqual(original.id, receipt.id)
                            self.assertEqual("succeeded", receipt.status)
                            self.assertIsNone(await agent.runs.find_by_key(owner="owner", key="canvas"))
                            self.assertEqual("succeeded", (await runs.query(canvas_run.id, owner="owner")).status)
                            self.assertEqual(
                                ["previous CLI image", "canvas"] + ([] if sqlite else ["next canvas"]),
                                provider.calls,
                            )
                        finally:
                            await agent.close()
                    finally:
                        await store_executor.close()

    async def test_new_workspace_cannot_see_old_receipts_and_reopen_recovers_remote_video(self):
        from infinite_canvas.agent_generation_runtime import AgentGenerationRuntime

        checkpointed = asyncio.Event()
        calls = []

        class VideoProvider:
            async def execute(self, request, checkpoint=None):
                calls.append(request)
                if isinstance(request, RecoveryRun):
                    return Completed(ProviderOutput(legacy={"videos": ["/assets/output/recovered.mp4"]}))
                if request.payload["model"] == "remote-video":
                    checkpoint(Pending("existing-remote-id", status="running"))
                    checkpointed.set()
                await asyncio.Event().wait()

        async def open_runtime(root, workspace):
            return await AgentGenerationRuntime.open(
                root / workspace / "agent-runs.sqlite3", workspace_id=workspace, executor=VideoProvider(), effects=None,
            )

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first = await open_runtime(root, "workspace-a")
            try:
                remote = await first.runs.start(
                    VideoRun({"model": "remote-video"}), owner="owner", key="agent-video:key", delivery=Background(),
                )
                await asyncio.wait_for(checkpointed.wait(), timeout=2)
                unknown = await first.runs.start(
                    VideoRun({"model": "no-remote-id"}), owner="owner", key="agent-video:unknown", delivery=Background(),
                )
                await first.runs.wait_for_lifecycle_projection()
            finally:
                await first.close()
            second = await open_runtime(root, "workspace-b")
            try:
                self.assertIsNone(await second.runs.find_by_key(owner="owner", key="agent-video:key"))
            finally:
                await second.close()

            reopened = await open_runtime(root, "workspace-a")
            try:
                for _ in range(100):
                    result = await reopened.runs.query(remote.id, owner="owner")
                    if result.status == "succeeded":
                        break
                    await asyncio.sleep(0.01)
                self.assertEqual("succeeded", result.status)
                self.assertEqual(["/assets/output/recovered.mp4"], result.result["videos"])
                self.assertEqual(1, len([call for call in calls if isinstance(call, RecoveryRun)]))
                self.assertEqual("existing-remote-id", calls[-1].remote_ref)
                self.assertEqual("video", calls[-1].media_kind)
                stored = SqliteGenerationRunStore(
                    root / "workspace-a" / "agent-runs.sqlite3", workspace_id="workspace-a",
                )
                self.assertEqual("failed", stored.load(unknown.id).status)
                self.assertEqual(2, len([call for call in calls if isinstance(call, VideoRun)]))
            finally:
                await reopened.close()

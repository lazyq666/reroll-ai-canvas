"""Exercise the desktop's private control directory through the server entry point."""

import asyncio
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from contextlib import nullcontext
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import httpx
from fastapi import FastAPI, WebSocket, WebSocketDisconnect

from infinite_canvas import __main__ as entry
from infinite_canvas.app import create_app
from infinite_canvas.batch_generation import BatchGeneration
from infinite_canvas.bootstrap import RestartSignal
from infinite_canvas.generation_runs import GenerationRunControl
from infinite_canvas.runtime import ApplicationRuntime, RuntimeStage, RuntimeStartup
from infinite_canvas.workspace_storage import WorkspaceStorageError
from tests.runtime_env import configure_test_workspace, unload_main


class InProcessServer:
    """Keep the real supervisor loop and control files, without binding a port."""

    started = False
    should_exit = False

    async def serve(self, *, sockets):
        self.started = True
        while not self.should_exit:
            await asyncio.sleep(0.005)


class DesktopControlTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.control = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.request = self.control / "control-request.json"
        self.receipt = self.control / "control-receipt.json"
        self.enterContext(patch.dict(os.environ, {
            entry.DESKTOP_CONTROL_DIR_ENV: str(self.control),
            entry.SUPERVISOR_FD_ENV: "", entry.SUPERVISOR_PID_ENV: "",
            "INFINITE_CANVAS_PORT": "4312",
        }))
        self.business = FastAPI()
        self.signal = RestartSignal()
        self.runs = GenerationRunControl()
        self.server = InProcessServer()
        self.enterContext(patch.object(entry, "_desktop_listener", return_value=nullcontext()))
        self.enterContext(patch.object(entry.uvicorn, "Server", return_value=self.server))

    async def start(self, *, setup=False, recovery=False, legacy=False):
        async def initialize():
            if recovery:
                raise WorkspaceStorageError("fixture", code="temporary")
            return RuntimeStartup(self.business, setup_required=setup, unavailable_features=("fixture",))

        if legacy:
            state = self.control / "state"
            os.environ["INFINITE_CANVAS_STATE_DIR"] = str(state)
            os.environ["INFINITE_CANVAS_INSTANCE_STATE_DIR"] = str(state / "instance")
            configure_test_workspace(self.control / "workspace", state)
            unload_main()
            self.addCleanup(unload_main)
            self.app, self.runtime, self.signal = entry.create_default_application()
        else:
            self.runtime = ApplicationRuntime(
                initializer=initialize, local_state_dir=self.control / "state",
                version="2026.12.14.1", generation_runs=self.runs, restart_signal=self.signal.set,
            )
            self.app = create_app(self.runtime)
        self.origin = await self.runtime.start()
        self.addAsyncCleanup(self.runtime.stop)
        self.enterContext(patch.object(entry, "create_default_application",
                                       return_value=(self.app, self.runtime, self.signal)))
        self.serving = asyncio.create_task(entry.serve())
        self.addAsyncCleanup(self.stop)
        async with asyncio.timeout(2):
            while not (self.control / "listening").exists():
                await asyncio.sleep(0.005)

    async def stop(self):
        (self.control / "stop").touch()
        await asyncio.wait_for(self.serving, 2)

    def send(self, action="restart", **changes):
        payload = {
            "request_id": str(uuid4()), "action": action,
            "cancel_active": False, "timeout_ms": 1500, **changes,
        }
        pending = self.control / "new-request"
        pending.write_text(json.dumps(payload), encoding="utf-8")
        pending.replace(self.request)
        return payload

    async def wait_receipt(self, request, state, *, count=None, reasons=None):
        async with asyncio.timeout(2):
            while True:
                if self.receipt.is_file():
                    data = json.loads(self.receipt.read_text(encoding="utf-8"))
                    if (data["request_id"] == request["request_id"] and data["state"] == state
                            and (count is None or data["blocking_count"] == count)
                            and (reasons is None or data["blocking_reasons"] == reasons)):
                        break
                await asyncio.sleep(0.005)
        self.assertFalse(self.request.exists())
        self.assertEqual(request["action"], data["action"])
        self.assertEqual({"request_id", "action", "state", "blocking_count",
                          "blocking_reasons", "updated_at"}, set(data))
        self.assertEqual(timezone.utc, datetime.fromisoformat(data["updated_at"]).tzinfo)
        self.assertTrue(data["updated_at"].endswith("Z"))
        return data

    async def assert_exit(self, request, code):
        receipt = await self.wait_receipt(request, "accepted")
        self.assertEqual(0, receipt["blocking_count"])
        self.assertEqual([], receipt["blocking_reasons"])
        self.assertEqual(code, await asyncio.wait_for(self.serving, 2))
        self.assertTrue(self.server.should_exit)
        self.assertEqual(RuntimeStage.STOPPING, self.runtime.status().stage)

    async def test_restart_accepts_then_gracefully_exits_with_75(self):
        await self.start()
        await self.assert_exit(self.send(), 75)

    async def test_cold_install_exits_with_zero_without_restart_signal(self):
        await self.start(setup=True)
        await self.assert_exit(self.send("shutdown_for_update"), 0)
        self.assertFalse(self.signal.is_set())

    async def test_rejects_invalid_or_dangerous_controls_and_replay(self):
        previous = str(uuid4())
        self.receipt.write_text(json.dumps({"request_id": previous, "state": "accepted"}))
        await self.start()
        for fields in ({"request_id": previous}, {"request_id": "bad-id"}, {"action": "stop"},
                       {"cancel_active": True}, {"cancel_active": 0}, {"timeout_ms": 0},
                       {"timeout_ms": -1}, {"timeout_ms": True}, {"timeout_ms": 1.5},
                       {"timeout_ms": "50"}, {"force": True}):
            with self.subTest(fields=fields):
                request = self.send(**fields)
                data = await self.wait_receipt(request, "rejected")
                self.assertTrue(data["blocking_reasons"])
                self.assertEqual(self.origin, self.runtime.status())
                self.assertFalse(self.server.should_exit)
        replay = self.send(request_id=previous)
        self.assertIn("duplicate_request", (await self.wait_receipt(replay, "rejected"))["blocking_reasons"])
        self.request.write_bytes(b"{")
        await self.wait_receipt({"request_id": "", "action": ""}, "rejected")
        await self.assert_exit(self.send(), 75)

    async def test_original_restart_and_stop_markers_remain_compatible(self):
        await self.start()
        (self.control / "restart").touch()
        self.assertEqual(75, await asyncio.wait_for(self.serving, 2))
        self.assertTrue(self.signal.is_set())
        self.assertFalse((self.control / "restart").exists())
        self.assertFalse(self.receipt.exists())

    @unittest.skipIf(os.name == "nt", "Creating a link requires Windows developer mode")
    async def test_invalid_request_link_is_consumed_without_following_it(self):
        await self.start()
        target = self.control / "absent-request"
        self.request.symlink_to(target)
        await self.wait_receipt({"request_id": "", "action": ""}, "rejected")
        self.assertFalse(self.request.is_symlink())
        self.assertFalse(target.exists())
        self.assertFalse(self.server.should_exit)

    async def test_original_stop_marker_exits_normally(self):
        await self.start()
        (self.control / "stop").touch()
        self.assertEqual(0, await asyncio.wait_for(self.serving, 2))
        self.assertFalse(self.signal.is_set())

    async def test_generation_control_drains_ordinary_agent_and_submission_queues(self):
        queues = [SimpleNamespace(active=1) for _ in range(3)]
        for install, queue in zip(
            (self.runs.install, self.runs.install_agent_runs, self.runs.install_submissions), queues,
        ):
            queue.active_count = lambda q=queue: q.active
            queue.cancel_active = lambda: self.fail("active work was cancelled")
            install(queue)
        await self.start()
        request = self.send("shutdown_for_update")
        for count, queue in zip((3, 2, 1), queues):
            waiting = await self.wait_receipt(request, "waiting", count=count)
            self.assertEqual(["generation_runs"], waiting["blocking_reasons"])
            self.assertFalse(self.server.should_exit)
            queue.active = 0
        await self.assert_exit(request, 0)

    async def test_deadline_restores_setup_without_cancelling_or_restarting_later(self):
        queue = SimpleNamespace(active=1)
        queue.active_count = lambda: queue.active
        self.runs.install(queue)
        await self.start(setup=True)
        request = self.send(timeout_ms=150)
        await self.wait_receipt(request, "waiting", count=1)
        self.assertEqual(RuntimeStage.MAINTENANCE, self.runtime.status().stage)
        await self.wait_receipt(request, "timeout")
        self.assertEqual(self.origin, self.runtime.status())
        queue.active = 0
        await asyncio.sleep(0.3)
        self.assertFalse(self.signal.is_set())
        self.assertFalse(self.server.should_exit)
        await self.assert_exit(self.send("shutdown_for_update"), 0)

    async def test_slow_preparer_cannot_authorize_a_late_exit(self):
        entered, release = asyncio.Event(), asyncio.Event()

        async def prepare():
            entered.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                await release.wait()

        await self.start()
        self.runtime.install_restart_preparer(prepare)
        started = asyncio.get_running_loop().time()
        request = self.send(timeout_ms=300)
        try:
            await asyncio.wait_for(entered.wait(), 1)
            await self.wait_receipt(request, "waiting", count=1, reasons=["preparation"])
            await self.wait_receipt(request, "timeout")
            self.assertLess(asyncio.get_running_loop().time() - started, 0.65)
            self.assertEqual(self.origin, self.runtime.status())
        finally:
            release.set()
        await asyncio.sleep(0.1)
        self.assertFalse(self.server.should_exit)
        self.assertFalse(self.signal.is_set())
        self.assertEqual(self.origin, self.runtime.status())

    async def test_preparation_failure_rejects_without_exposing_details(self):
        def fail():
            raise RuntimeError("private workspace location")

        await self.start()
        self.runtime.install_restart_preparer(fail)
        for action in ("restart", "shutdown_for_update"):
            data = await self.wait_receipt(self.send(action), "rejected")
            self.assertTrue(data["blocking_reasons"])
            self.assertNotIn("private", str(data))
            self.assertEqual(self.origin, self.runtime.status())
            self.assertFalse(self.server.should_exit)
        (self.control / "restart").touch()
        async with asyncio.timeout(1):
            while not (self.control / "restart-rejected").exists():
                await asyncio.sleep(0.005)
        self.assertFalse(self.signal.is_set())

    async def test_ready_response_and_cancelled_preparation_are_rejections(self):
        await self.start()

        async def cancelled():
            raise asyncio.CancelledError

        def failed():
            raise TimeoutError("Storage rejected the request")

        for callback in (lambda: self.origin, lambda: self.origin.public(), cancelled, failed):
            self.runtime.install_restart_preparer(callback)
            await self.wait_receipt(self.send(), "rejected")
            self.assertEqual(self.origin, self.runtime.status())
            self.assertFalse(self.server.should_exit)

    async def test_expired_request_cannot_restart_or_be_replayed(self):
        await self.start()
        request = self.send(timeout_ms=500)
        past = time.time() - 10
        os.utime(self.request, (past, past))
        await self.wait_receipt(request, "timeout")
        await self.wait_receipt(self.send(**request), "rejected")
        self.assertFalse(self.server.should_exit)
        self.assertEqual(self.origin, self.runtime.status())

    async def test_slow_blocker_probe_cannot_delay_timeout_or_lose_recovery_stage(self):
        release = threading.Event()
        self.runs.install(SimpleNamespace(active_count=lambda: int(release.wait(0.9))))
        await self.start(recovery=True)
        started = asyncio.get_running_loop().time()
        try:
            await self.wait_receipt(self.send(timeout_ms=160), "timeout")
        finally:
            release.set()
        self.assertLess(asyncio.get_running_loop().time() - started, 0.55)
        self.assertEqual(self.origin, self.runtime.status())
        self.assertEqual("temporary", self.runtime.status().message_code)
        self.assertFalse(self.server.should_exit)

    async def test_rechecks_work_enqueued_by_preparation(self):
        queue = SimpleNamespace(active=0)
        queue.active_count = lambda: queue.active
        self.runs.install(queue)
        await self.start()
        self.runtime.install_restart_preparer(lambda: setattr(queue, "active", 1))
        request = self.send()
        await self.wait_receipt(request, "waiting", count=1, reasons=["generation_runs"])
        self.assertFalse(self.server.should_exit)
        queue.active = 0
        await self.assert_exit(request, 75)

    async def test_prior_workspace_move_keeps_ownership_during_desktop_timeout(self):
        started, release = asyncio.Event(), asyncio.Event()
        await self.start()

        async def prepare():
            started.set()
            await release.wait()
            raise WorkspaceStorageError("failed to copy")

        self.runtime.install_workspace_move_status_provider(lambda: {"stage": "copying", "finished": False})
        self.runtime.install_restart_preparer(prepare)
        prior = asyncio.create_task(self.runtime.request_restart())
        try:
            await asyncio.wait_for(started.wait(), 1)
            request = self.send("shutdown_for_update", timeout_ms=200)
            await self.wait_receipt(request, "waiting", count=1, reasons=["workspace_move"])
            await self.wait_receipt(request, "timeout")
            self.assertEqual(RuntimeStage.MAINTENANCE, self.runtime.status().stage)
            self.assertFalse(prior.done())
        finally:
            release.set()
            await prior
        self.assertEqual(RuntimeStage.READY, self.runtime.status().stage)
        self.assertFalse(self.server.should_exit)

    async def test_waits_for_matting_and_pending_workspace_work_in_the_loaded_application(self):
        await self.start(legacy=True)
        main = sys.modules["main"]
        main.MATTING_JOBS.update({
            "first": {"status": "queued"}, "second": {"status": "running"},
            "done": {"status": "succeeded"}, "error": {"status": "failed"},
        })
        other = self.control / "other"
        (other / "data").mkdir(parents=True)
        (other / "assets").mkdir()
        main.stage_workspace_open(str(other), actor_id="fixture")
        self.addCleanup(main.cancel_pending_workspace_open)
        request = self.send(timeout_ms=3000)
        data = await self.wait_receipt(request, "waiting", count=3)
        self.assertCountEqual(["matting_jobs", "workspace_switch"], data["blocking_reasons"])
        main.cancel_pending_workspace_open()
        main.MATTING_JOBS["first"]["status"] = "succeeded"
        data = await self.wait_receipt(request, "waiting", count=1)
        self.assertEqual(["matting_jobs"], data["blocking_reasons"])
        main.MATTING_JOBS["second"]["status"] = "failed"
        main.update_workspace_move_status(operation_id="move", stage="copying", finished=False)
        main.PENDING_WORKSPACE_MOVE = {"target": other}
        data = await self.wait_receipt(request, "waiting", count=1, reasons=["workspace_move"])
        main.update_workspace_move_status(operation_id="move", stage="completed", finished=True)
        await asyncio.sleep(0.08)
        self.assertFalse(self.server.should_exit)
        main.PENDING_WORKSPACE_MOVE = None
        await self.assert_exit(request, 75)

    async def test_batch_submissions_before_run_assignment_are_not_an_idle_gap(self):
        await self.start(legacy=True)
        entered, release = asyncio.Event(), asyncio.Event()

        async def submit(task, **kwargs):
            entered.set()
            await release.wait()
            return {"status": "succeeded", "run_id": str(uuid4())}

        batches = BatchGeneration(self.control / "batch.sqlite3", submit=submit)
        with patch.object(sys.modules["main"], "_BATCH_GENERATION", batches):
            submitting = asyncio.create_task(batches.start({
                "prompt_modules": [{"name": "subject", "options": ["A", "B"]}],
                "models": [{"provider_id": "fake", "model": "fake-v1"}],
                "ratios": ["1:1"],
            }, owner="fixture"))
            try:
                await asyncio.wait_for(entered.wait(), 1)
                request = self.send()
                await self.wait_receipt(request, "waiting", count=2, reasons=["generation_runs"])
            finally:
                release.set()
                await submitting
            await self.assert_exit(request, 75)

    async def test_admission_freezes_before_draining_http_and_rechecks_jobs_after_writes(self):
        started, release = asyncio.Event(), asyncio.Event()
        queue = SimpleNamespace(active=0)
        queue.active_count = lambda: queue.active
        self.runs.install(queue)

        @self.business.post("/api/save")
        async def save():
            started.set()
            await release.wait()
            queue.active += 1
            return {"saved": True}

        await self.start()
        transport = httpx.ASGITransport(app=self.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://localhost") as client:
            saving = asyncio.create_task(client.post("/api/save"))
            try:
                await asyncio.wait_for(started.wait(), 1)
                request = self.send()
                waiting = await self.wait_receipt(request, "waiting", count=1)
                self.assertEqual(["http_writes"], waiting["blocking_reasons"])
                self.assertEqual(503, (await client.post("/api/save")).status_code)
                self.assertEqual(409, (await client.post("/api/runtime/restart",
                                                         json={"cancel_active": True})).status_code)
            finally:
                release.set()
                self.assertTrue((await saving).json()["saved"])
            await self.wait_receipt(request, "waiting", reasons=["generation_runs"])
            queue.active = 0
            await self.assert_exit(request, 75)

    async def test_existing_socket_finishes_current_message_but_cannot_start_another(self):
        started, release = asyncio.Event(), asyncio.Event()
        received = []

        @self.business.websocket("/ws/canvases/test")
        async def canvas(websocket: WebSocket):
            await websocket.accept()
            try:
                while True:
                    received.append(await websocket.receive_text())
                    started.set()
                    await release.wait()
            except WebSocketDisconnect:
                pass

        await self.start()
        incoming, outgoing = asyncio.Queue(), asyncio.Queue()
        incoming.put_nowait({"type": "websocket.connect"})
        incoming.put_nowait({"type": "websocket.receive", "text": "save"})
        socket = asyncio.create_task(self.app(
            {"type": "websocket", "path": "/ws/canvases/test", "headers": [], "query_string": b""},
            incoming.get, outgoing.put,
        ))
        try:
            await asyncio.wait_for(started.wait(), 1)
            self.assertEqual("websocket.accept", outgoing.get_nowait()["type"])
            request = self.send("shutdown_for_update")
            waiting = await self.wait_receipt(request, "waiting", count=1)
            self.assertEqual(["websocket_writes"], waiting["blocking_reasons"])
            incoming.put_nowait({"type": "websocket.receive", "text": "late"})
            release.set()
            closed = await asyncio.wait_for(outgoing.get(), 1)
            self.assertEqual(1013, closed["code"])
            self.assertEqual(["save"], received)
            await self.assert_exit(request, 0)
        finally:
            release.set()
            incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})
            await socket

    async def test_ongoing_socket_open_is_counted_until_the_socket_goes_idle(self):
        entered, release = asyncio.Event(), asyncio.Event()

        @self.business.websocket("/ws/canvases/open")
        async def opening(websocket: WebSocket):
            await websocket.accept()
            entered.set()
            await release.wait()
            await websocket.receive()

        await self.start()
        incoming, outgoing = asyncio.Queue(), asyncio.Queue()
        incoming.put_nowait({"type": "websocket.connect"})
        socket = asyncio.create_task(self.app(
            {"type": "websocket", "path": "/ws/canvases/open", "headers": [], "query_string": b""},
            incoming.get, outgoing.put,
        ))
        try:
            await asyncio.wait_for(entered.wait(), 1)
            request = self.send()
            await self.wait_receipt(request, "waiting", count=1, reasons=["websocket_writes"])
            release.set()
            await self.assert_exit(request, 75)
            self.assertFalse(socket.done())
        finally:
            release.set()
            incoming.put_nowait({"type": "websocket.disconnect", "code": 1000})
            await socket

    async def test_force_shutdown_for_update_requires_explicit_action_and_cancels_stuck_blockers(self):
        cancelled = []
        queue = SimpleNamespace(active=2)
        queue.active_count = lambda: queue.active
        queue.update_blocking_count = lambda: queue.active

        async def cancel_blockers():
            cancelled.append("runs")
            queue.active = 0

        queue.cancel_update_blockers = cancel_blockers
        queue.cancel_active = lambda: self.fail("should use cancel_update_blockers")
        self.runs.install(queue)
        await self.start()

        # Mismatched action/cancel_active combinations remain rejected.
        for payload in (
            {"action": "shutdown_for_update", "cancel_active": True},
            {"action": "force_shutdown_for_update", "cancel_active": False},
        ):
            data = await self.wait_receipt(self.send(**payload), "rejected")
            self.assertEqual(["invalid_request"], data["blocking_reasons"])
            self.assertEqual(2, queue.active)

        # Explicit user-confirmed force_shutdown_for_update cancels blocking runs and exits cleanly.
        request = self.send("force_shutdown_for_update", cancel_active=True)
        await self.assert_exit(request, 0)
        self.assertEqual(["runs"], cancelled)

    async def test_force_shutdown_for_update_never_interrupts_workspace_move(self):
        queue = SimpleNamespace(active=1)
        queue.active_count = lambda: queue.active
        queue.cancel_active = lambda: self.fail("must not cancel during workspace move")
        self.runs.install(queue)
        await self.start()
        self.runtime.install_workspace_move_status_provider(
            lambda: {"stage": "copying", "finished": False}
        )
        request = self.send("force_shutdown_for_update", cancel_active=True)
        data = await self.wait_receipt(request, "rejected", count=1, reasons=["workspace_move"])
        self.assertEqual(["workspace_move"], data["blocking_reasons"])
        self.assertEqual(1, queue.active)
        self.assertFalse(self.server.should_exit)

    async def test_pausable_cloud_queue_does_not_block_graceful_update_shutdown(self):
        queue = SimpleNamespace(active=1)
        queue.active_count = lambda: queue.active
        queue.update_blocking_count = lambda: 0
        queue.cancel_active = lambda: self.fail("pausable cloud polls must not be cancelled")
        self.runs.install(queue)
        await self.start()
        await self.assert_exit(self.send("shutdown_for_update"), 0)
        self.assertEqual(1, queue.active)

    async def test_force_shutdown_cancels_matting_jobs_and_pauses_batches(self):
        await self.start(legacy=True)
        main = sys.modules["main"]
        main.MATTING_JOBS["stuck"] = {"status": "running"}
        entered, release = asyncio.Event(), asyncio.Event()

        async def submit(task, **kwargs):
            entered.set()
            await release.wait()
            return {"status": "succeeded", "run_id": str(uuid4())}

        batches = BatchGeneration(self.control / "batch-force.sqlite3", submit=submit)
        with patch.object(main, "_BATCH_GENERATION", batches):
            submitting = asyncio.create_task(batches.start({
                "prompt_modules": [{"name": "subject", "options": ["A", "B"]}],
                "models": [{"provider_id": "fake", "model": "fake-v1"}],
                "ratios": ["1:1"],
            }, owner="fixture"))
            try:
                await asyncio.wait_for(entered.wait(), 1)
                request = self.send("force_shutdown_for_update", cancel_active=True, timeout_ms=3000)
                await self.assert_exit(request, 0)
                self.assertEqual("cancelled", main.MATTING_JOBS["stuck"]["status"])
            finally:
                release.set()
                await submitting

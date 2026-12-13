import asyncio
import json
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from fastapi import HTTPException
from fastapi.testclient import TestClient

from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()

import main
from infinite_canvas.generation_runs import (
    GenerationRuns,
    ImageRun,
    ProviderGenerationExecutor,
    RecoveryRun,
)
from infinite_canvas.providers import (
    cli_impl,
    http_impl,
)
from infinite_canvas.providers.core import Completed, Failed, Pending
from infinite_canvas.providers.runtime import (
    ProviderOutput,
    ProviderRuntime,
    RecoveryExecutors,
    build_recovery_registry,
)


class _StopAtFirstPoll(RuntimeError):
    pass


class _JsonResponse:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code
        self.text = json.dumps(payload)
        self.reason_phrase = "OK"
        self.headers = {}
        self.content = b""

    def json(self):
        return self._payload

    def raise_for_status(self):
        return None


class _Effects:
    async def publish(self, _run_id, _request, output):
        return output.legacy


class ProviderRemoteCheckpointTransportTests(
    unittest.IsolatedAsyncioTestCase
):
    async def test_jimeng_rejects_an_explicit_image_model_that_cannot_edit_before_cli_call(self):
        prepare = mock.AsyncMock(return_value=("/local/reference.png", []))
        execute = mock.AsyncMock(return_value={"images": ["https://example.invalid/result.png"]})
        with (mock.patch.object(cli_impl, "jimeng_prepare_local_media", prepare),
              mock.patch.object(cli_impl, "run_jimeng_cli", execute),
              self.assertRaises(HTTPException) as raised):
            await cli_impl.generate_jimeng_provider_image(
                "draw", "1024x1024", "3.1", [{"url": "/assets/reference.png"}], {}, mock.Mock(),
            )
        self.assertEqual("image_operation_unsupported", raised.exception.detail["code"])
        prepare.assert_not_awaited()
        execute.assert_not_awaited()

    async def test_jimeng_image_rejects_reference_overflow_instead_of_truncating(self):
        references = [{"url": f"https://example.test/{index}.png"} for index in range(11)]

        with self.assertRaises(HTTPException) as raised:
            await cli_impl.generate_jimeng_provider_image(
                "draw", "1024x1024", "5.0", references, {}
            )

        self.assertEqual(422, raised.exception.status_code)
        self.assertEqual("input_maximum", raised.exception.detail["code"])
        self.assertEqual(10, raised.exception.detail["maximum"])
        self.assertEqual(11, raised.exception.detail["actual"])

    async def test_jimeng_pro_image_model_uses_upstream_1_5k_minimum(self):
        self.assertEqual(
            "5.0Pro",
            cli_impl.jimeng_normalize_image_model("Seedream 5.0 Pro"),
        )
        self.assertEqual(
            "5.0",
            cli_impl.jimeng_normalize_image_model("Seedream 5.0 Lite"),
        )
        self.assertEqual(
            "1.5k",
            cli_impl.jimeng_image_resolution("5.0Pro", "1024x1536"),
        )
        self.assertEqual(
            "1.5k",
            cli_impl.jimeng_image_resolution(
                "5.0Pro 1k", "1024x1536"
            ),
        )
        self.assertEqual(
            "1.5k",
            cli_impl.jimeng_image_resolution(
                "5.0Pro", "1024x1536", "image2image"
            ),
        )
        self.assertEqual(
            "2k",
            cli_impl.jimeng_image_resolution("5.0", "1024x1536"),
        )
        self.assertEqual(
            "2k",
            cli_impl.jimeng_image_resolution("5.0Pro", "2048x2048"),
        )
        self.assertEqual(
            "4k",
            cli_impl.jimeng_image_resolution("5.0Pro", "4096x4096"),
        )
        self.assertEqual("4.7", cli_impl.jimeng_image_model_version("4.7"))

        for expected, refs in (
            ("text2image", []),
            ("image2image", [{"url": "one.png"}]),
        ):
            with self.subTest(command=expected):
                commands = []
                checkpoints = []

                async def run(args, **_kwargs):
                    commands.append(list(args))
                    if args[0] == "query_result":
                        return {
                            "submit_id": "jimeng-pro-1",
                            "images": ["https://example.test/pro.png"],
                        }
                    return {"submit_id": "jimeng-pro-1"}

                with (
                    mock.patch.object(
                        cli_impl, "run_jimeng_cli", new=run
                    ),
                    mock.patch.object(
                        cli_impl,
                        "jimeng_prepare_local_media",
                        new=mock.AsyncMock(
                            return_value=("/tmp/reference.png", [])
                        ),
                    ),
                    mock.patch.object(
                        cli_impl, "jimeng_poll_seconds", return_value=77
                    ),
                ):
                    await cli_impl.generate_jimeng_provider_image(
                        "draw",
                        "1024x1536",
                        "Seedream 5.0 Pro",
                        refs,
                        {},
                        on_remote=checkpoints.append,
                    )

                self.assertEqual(expected, commands[0][0])
                self.assertIn("--model_version=5.0Pro", commands[0])
                self.assertIn("--resolution_type=1.5k", commands[0])

    async def test_jimeng_submit_failure_with_submit_id_is_not_checkpointed(self):
        checkpoints = []
        failure = {
            "submit_id": "jimeng-rejected-pro-1",
            "gen_status": "fail",
            "fail_reason": (
                "api error: invalid param:resolution_type, "
                "resolution_type should be in [1.5k, 2k, 4k]"
            ),
        }

        with mock.patch.object(
            cli_impl,
            "run_jimeng_cli",
            new=mock.AsyncMock(return_value=failure),
        ):
            with self.assertRaisesRegex(
                HTTPException, "invalid param:resolution_type"
            ):
                await cli_impl.generate_jimeng_provider_image(
                    "draw",
                    "1024x1536",
                    "5.0Pro",
                    [],
                    {},
                    on_remote=checkpoints.append,
                )

        self.assertEqual([], checkpoints)

    async def test_jimeng_generation_forms_submit_then_query_without_resubmit(self):
        references = {
            "one": [SimpleNamespace(url="one.png", role="")],
            "single_frame": [SimpleNamespace(url="one.png", role="first_frame")],
            "frames": [
                SimpleNamespace(url="one.png", role="first_frame"),
                SimpleNamespace(url="two.png", role="last_frame"),
            ],
            "multi": [
                SimpleNamespace(url="one.png", role=""),
                SimpleNamespace(url="two.png", role=""),
            ],
        }

        def video_payload(**changes):
            values = {
                "prompt": "move",
                "images": [],
                "videos": [],
                "audios": [],
                "duration": 5,
                "model": "",
                "multimodal": False,
                "aspect_ratio": "",
                "resolution": "720P",
            }
            values.update(changes)
            return SimpleNamespace(**values)

        video_cases = (
            ("text2video", video_payload()),
            (
                "image2video",
                video_payload(images=references["one"]),
            ),
            (
                "multimodal2video",
                video_payload(
                    images=references["one"],
                    aspect_ratio="16:9",
                ),
            ),
            (
                "frames2video",
                video_payload(images=references["single_frame"]),
            ),
            (
                "frames2video",
                video_payload(images=references["frames"]),
            ),
            (
                "multiframe2video",
                video_payload(images=references["multi"]),
            ),
            (
                "multimodal2video",
                video_payload(videos=["clip.mp4"]),
            ),
        )
        image_cases = (
            ("text2image", []),
            ("image2image", [{"url": "one.png"}]),
        )

        for expected, refs in image_cases:
            with self.subTest(kind="image", command=expected):
                commands = []
                checkpoints = []

                async def run(args, **_kwargs):
                    commands.append(list(args))
                    if args[0] == "query_result":
                        self.assertEqual(1, len(checkpoints))
                        self.assertFalse(
                            any(
                                item.startswith("--download_dir")
                                for item in args
                            )
                        )
                        return {
                            "submit_id": "jimeng-image-1",
                            "images": ["https://example.test/image.png"],
                        }
                    return {"submit_id": "jimeng-image-1"}

                with (
                    mock.patch.object(
                        cli_impl, "run_jimeng_cli", new=run
                    ),
                    mock.patch.object(
                        cli_impl,
                        "jimeng_prepare_local_media",
                        new=mock.AsyncMock(
                            return_value=("/tmp/reference.png", [])
                        ),
                    ),
                    mock.patch.object(
                        cli_impl, "jimeng_poll_seconds", return_value=77
                    ),
                    mock.patch.object(
                        cli_impl,
                        "jimeng_store_outputs",
                        new=mock.AsyncMock(
                            side_effect=AssertionError(
                                "production chain must not download early"
                            )
                        ),
                    ),
                ):
                    result = await cli_impl.generate_jimeng_provider_image(
                        "draw",
                        "1024x1536",
                        "",
                        refs,
                        {},
                        on_remote=checkpoints.append,
                    )

                self.assertEqual(expected, commands[0][0])
                self.assertIn("--ratio=2:3", commands[0])
                self.assertIn("--poll=0", commands[0])
                self.assertEqual("query_result", commands[1][0])
                self.assertEqual(
                    "https://example.test/image.png",
                    result[0]["value"],
                )

        for expected, payload in video_cases:
            with self.subTest(kind="video", command=expected):
                commands = []
                checkpoints = []

                async def run(args, **_kwargs):
                    commands.append(list(args))
                    if args[0] == "query_result":
                        self.assertEqual(1, len(checkpoints))
                        self.assertFalse(
                            any(
                                item.startswith("--download_dir")
                                for item in args
                            )
                        )
                        return {
                            "submit_id": "jimeng-video-1",
                            "videos": ["https://example.test/video.mp4"],
                        }
                    return {"submit_id": "jimeng-video-1"}

                with (
                    mock.patch.object(
                        cli_impl, "run_jimeng_cli", new=run
                    ),
                    mock.patch.object(
                        cli_impl,
                        "jimeng_prepare_local_media",
                        new=mock.AsyncMock(
                            return_value=("/tmp/reference.bin", [])
                        ),
                    ),
                    mock.patch.object(
                        cli_impl, "jimeng_poll_seconds", return_value=77
                    ),
                    mock.patch.object(
                        cli_impl,
                        "jimeng_store_outputs",
                        new=mock.AsyncMock(
                            side_effect=AssertionError(
                                "production chain must not download early"
                            )
                        ),
                    ),
                ):
                    result = await cli_impl.generate_jimeng_video(
                        payload,
                        {},
                        on_remote=checkpoints.append,
                    )

                self.assertEqual(expected, commands[0][0])
                self.assertIn("--poll=0", commands[0])
                self.assertEqual("query_result", commands[1][0])
                self.assertEqual(
                    ["https://example.test/video.mp4"],
                    result["videos"],
                )

    async def test_jimeng_legacy_facade_keeps_original_poll_and_download(self):
        commands = []

        async def run(args, **_kwargs):
            commands.append(list(args))
            return {"images": ["https://example.test/image.png"]}

        with (
            mock.patch.object(cli_impl, "run_jimeng_cli", new=run),
            mock.patch.object(
                cli_impl, "jimeng_poll_seconds", return_value=77
            ),
            mock.patch.object(
                cli_impl,
                "jimeng_store_outputs",
                new=mock.AsyncMock(
                    return_value=["/assets/output/image.png"]
                ),
            ),
        ):
            result = await cli_impl.generate_jimeng_provider_image(
                "draw", "1024x1024", "", [], {}
            )

        self.assertIn("--poll=77", commands[0])
        self.assertEqual(
            "/assets/output/image.png", result[0]["value"]
        )

    async def test_jimeng_recovery_without_output_stays_pending(self):
        query = mock.AsyncMock(
            return_value={
                "submit_id": "jimeng-pending-1",
                "queue_info": {"queue_idx": 3},
            }
        )
        with mock.patch.object(
            cli_impl, "jimeng_query_result", new=query
        ):
            result = await cli_impl.recover_jimeng_media(
                None, "jimeng-pending-1", "image"
            )

        self.assertEqual("pending", result["status"])
        self.assertEqual("jimeng-pending-1", result["submit_id"])
        self.assertFalse(result["remote_history_missing"])
        query.assert_awaited_once_with(
            "jimeng-pending-1", "image", download=False
        )

    async def test_jimeng_recovery_marks_querying_task_without_remote_history(self):
        query = mock.AsyncMock(
            return_value={
                "submit_id": "jimeng-orphan-1",
                "logid": "log-1",
                "gen_status": "querying",
            }
        )
        with mock.patch.object(
            cli_impl, "jimeng_query_result", new=query
        ):
            result = await cli_impl.recover_jimeng_media(
                None, "jimeng-orphan-1", "image"
            )

        self.assertEqual("pending", result["status"])
        self.assertTrue(result["remote_history_missing"])

    async def test_http_image_run_restarts_through_recovery_registry(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / "runs.json"

            class Initial:
                def __init__(self):
                    self.submits = 0

                async def execute(self, _request, checkpoint=None):
                    self.submits += 1
                    checkpoint(
                        Pending("http-image-1", status="pending")
                    )
                    return Pending(
                        "http-image-1", status="pending"
                    )

            initial = Initial()
            first = GenerationRuns(
                executor=initial,
                effects=_Effects(),
                store_path=lambda: store,
            )
            pending = await first.start(
                ImageRun(
                    prompt="draw",
                    settings={"provider_id": "apimart"},
                ),
                owner="designer-1",
            )

            recovery_calls = []

            async def recover(_provider, task_id):
                recovery_calls.append(task_id)
                return {
                    "status": "succeeded",
                    "task_id": task_id,
                    "images": ["https://example.test/result.png"],
                }

            runtime = ProviderRuntime(
                provider_lookup=lambda provider_id: {
                    "id": provider_id,
                    "protocol": "apimart",
                },
                image_registry=SimpleNamespace(),
                recovery_registry=build_recovery_registry(
                    RecoveryExecutors(
                        http=recover,
                    )
                ),
            )
            restarted = GenerationRuns(
                executor=ProviderGenerationExecutor(runtime),
                effects=_Effects(),
                store_path=lambda: store,
            )
            completed = await restarted.resume(
                pending.id,
                owner="designer-1",
            )

        self.assertEqual("succeeded", completed.status)
        self.assertEqual(["http-image-1"], recovery_calls)
        self.assertEqual(1, initial.submits)
        self.assertEqual(
            ["https://example.test/result.png"],
            completed.result["images"],
        )

    async def test_http_checkpoints_task_id_before_first_poll(self):
        events = []
        checkpoints = []

        class FakeClient:
            def __init__(self, *_args, **_kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, *_args):
                return False

            async def post(self, *_args, **_kwargs):
                events.append("submit-response")
                return _JsonResponse(
                    {"task_id": "http-task-1", "status": "queued"}
                )

        def checkpoint(result):
            checkpoints.append(result)
            events.append("checkpoint")

        async def first_poll(_client, task_id, _provider):
            events.append("first-poll")
            self.assertEqual("http-task-1", task_id)
            if events[:2] != ["submit-response", "checkpoint"]:
                raise AssertionError(
                    "HTTP provider polled before checkpointing task_id"
                )
            raise _StopAtFirstPoll("stop after ordering assertion")

        provider = {
            "id": "fake-http",
            "protocol": "openai",
            "base_url": "https://http-provider.example/v1",
            "api_key": "fake-key",
        }
        ports = replace(
            main._PROVIDER_PORTS.http_impl,
            AI_BASE_URL=provider["base_url"],
            get_api_provider=lambda _provider_id: provider,
            provider_env_key_value=lambda _provider_id: "fake-key",
            provider_endpoint_url=lambda _provider, _field, default: (
                f"https://http-provider.example{default}"
            ),
        )
        with (
            http_impl.bind_ports(ports),
            mock.patch.object(http_impl.httpx, "AsyncClient", FakeClient),
        ):
            with self.assertRaisesRegex(
                _StopAtFirstPoll, "ordering assertion"
            ):
                await http_impl.generate_http_provider_image(
                    "prompt",
                    "1024x1024",
                    "",
                    "fake-model",
                    [],
                    "fake-http",
                    wait_for_task=first_poll,
                    on_remote=checkpoint,
                )

        self.assertEqual(
            ["submit-response", "checkpoint", "first-poll"], events
        )
        self.assertEqual("http-task-1", checkpoints[0].remote_ref)


class GenerationRecoveryHttpContractTests(unittest.TestCase):
    def test_failed_recovery_payloads_remain_http_200(self):
        class FailedRecovery:
            async def execute(self, request, checkpoint=None):
                del checkpoint
                legacy = {
                    "status": "failed",
                    "task_id": request.remote_ref,
                    "error": "image failed",
                }
                return Failed(
                    error=legacy["error"],
                    raw=ProviderOutput(legacy=legacy),
                )

        with tempfile.TemporaryDirectory() as directory:
            runs = GenerationRuns(
                executor=FailedRecovery(),
                effects=_Effects(),
                store_path=lambda: Path(directory) / "runs.json",
            )
            actor = {"id": "designer-1", "role": "designer"}
            with (
                mock.patch.object(main, "_GENERATION_RUNS", runs),
                mock.patch.object(
                    main, "require_current_user", return_value=actor
                ),
                mock.patch.object(main, "current_user", return_value=actor),
                mock.patch.object(
                    main.AUTH_SYSTEM,
                    "needs_initial_setup",
                    return_value=False,
                ),
                mock.patch.object(
                    main.AUTH_SYSTEM,
                    "user_for_session",
                    return_value=actor,
                ),
            ):
                client = TestClient(main.app)
                try:
                    image = client.post(
                        "/api/image-task-query",
                        json={
                            "provider_id": "fake-http",
                            "task_id": "image-task-1",
                        },
                    )
                finally:
                    client.close()

        self.assertEqual(200, image.status_code)
        self.assertEqual(
            {
                "status": "failed",
                "task_id": "image-task-1",
                "error": "image failed",
            },
            image.json(),
        )


class CanvasGenerationRecoveryGetTests(unittest.IsolatedAsyncioTestCase):
    async def test_restart_gets_resume_in_background_and_coalesce(self):
        class InitialPending:
            async def execute(self, request, checkpoint=None):
                del checkpoint
                return Pending(
                    "image-remote-1",
                    raw={"task_id": "image-remote-1"},
                )

        class BlockingRecovery:
            def __init__(self):
                self.calls = []
                self.release = asyncio.Event()

            async def execute(self, request, checkpoint=None):
                del checkpoint
                self.calls.append(request)
                await self.release.wait()
                return Completed(
                    ProviderOutput(
                        media=("recovered.png",),
                        legacy={"images": ["recovered.png"]},
                    )
                )

        with tempfile.TemporaryDirectory() as directory:
            store = Path(directory) / "runs.json"
            first = GenerationRuns(
                executor=InitialPending(),
                effects=_Effects(),
                store_path=lambda: store,
            )
            image = await first.start(
                ImageRun(
                    prompt="image",
                    settings={"provider_id": "fake-http"},
                ),
                owner="designer-1",
                public_metadata={
                    "type": "online-image",
                    "provider_id": "fake-http",
                    "model": "fake-model",
                },
            )

            recovery = BlockingRecovery()
            restarted = GenerationRuns(
                executor=recovery,
                effects=_Effects(),
                store_path=lambda: store,
            )
            actor = {"id": "designer-1", "role": "designer"}
            original = main._GENERATION_RUNS
            main._GENERATION_RUNS = restarted
            try:
                with mock.patch.object(
                    main, "require_current_user", return_value=actor
                ):
                    image_first = await main.get_canvas_image_task(
                        image.id
                    )
                    image_repeat = await main.get_canvas_image_task(
                        image.id
                    )

                await asyncio.sleep(0.01)
                self.assertEqual(1, len(recovery.calls))
                self.assertEqual(
                    1,
                    sum(
                        isinstance(item, RecoveryRun)
                        for item in recovery.calls
                    ),
                )
                self.assertEqual("running", image_first["status"])
                self.assertEqual("running", image_repeat["status"])
                self.assertEqual("online-image", image_first["type"])
            finally:
                recovery.release.set()
                for _ in range(50):
                    await asyncio.sleep(0.01)
                    if restarted.active_count() == 0:
                        break
                main._GENERATION_RUNS = original


if __name__ == "__main__":
    unittest.main()

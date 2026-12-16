"""Device login and quota routing tests. Never launch or modify a real Google session."""
import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient
from PIL import Image

from infinite_canvas.agy_accounts import AgyAccounts, AgyQuotaExhausted, quota_rejection
from infinite_canvas.auth_system import background_actor
from infinite_canvas.providers import cli_impl, http_impl
from tests.runtime_env import ensure_test_workspace, unload_main


ADMIN = {"id": "owner", "role": "admin"}
QUOTA = "429 RESOURCE_EXHAUSTED: image generation quota exhausted; resetTime=2099-01-02T03:04:05Z"


class AgyAccountTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name) / "sessions"
        self.accounts = AgyAccounts(self.root, lambda: "/bin/agy")
        self.identities = {None: "primary@example.test"}
        self.accounts._command = self.command
        self.actor = background_actor(ADMIN)
        self.actor.__enter__()
        self.addCleanup(self.actor.__exit__, None, None, None)

    async def command(self, home, *, login=False):
        if login:
            self.assertIsNotNone(home)
            self.assertNotIn(home, self.identities)
            self.identities[home] = self.next_email
        return self.identities.get(home, "")

    async def add(self, name="backup@example.test"):
        self.next_email = name
        snapshot = await self.accounts.manage("owner", "add")
        self.assertTrue(snapshot["pending"])
        await self.accounts._pending
        return await self.accounts.manage("owner")

    async def test_duplicates_isolation_preference_restart_and_remove(self):
        await self.add()
        duplicate = await self.add("PRIMARY@example.test")
        self.assertEqual("agy_duplicate", duplicate["error"])
        self.assertEqual(2, len(duplicate["accounts"]))
        self.assertEqual(1, len([p for p in self.root.iterdir() if p.is_dir()]))
        key = duplicate["accounts"][1]["id"]
        primary = await self.accounts.manage("owner", "primary", key)
        self.assertEqual("", primary["error"])
        await self.accounts.manage("owner", "auto", enabled=False)
        self.assertNotIn("@", self.accounts.settings.read_text())
        self.accounts = AgyAccounts(self.root, lambda: "/bin/agy")
        self.accounts._command = self.command
        state = await self.accounts.manage("owner")
        self.assertFalse(state["auto"])
        self.assertEqual(key, state["accounts"][0]["id"])
        send = AsyncMock(side_effect=AgyQuotaExhausted(QUOTA))
        with self.assertRaises(AgyQuotaExhausted):
            await self.accounts.run("image", "auto", send)
        send.assert_awaited_once_with(self.root / key)
        for invalid in ("local", "../other", "missing"):
            with self.assertRaises(HTTPException):
                await self.accounts.manage("owner", "remove", invalid)
        await self.accounts.manage("owner", "remove", key)
        self.assertFalse((self.root / key).exists())
        self.assertFalse(self.accounts.settings.exists())
        self.assertEqual("primary@example.test", self.identities[None])

    async def test_invalid_settings_and_removal_failure_do_not_silently_drop_a_session(self):
        key = (await self.add())["accounts"][1]["id"]
        with (patch("infinite_canvas.agy_accounts.shutil.rmtree", side_effect=PermissionError),
              self.assertRaises(HTTPException) as raised):
            await self.accounts.manage("owner", "remove", key)
        self.assertEqual("agy_remove_failed", raised.exception.detail["code"])
        self.assertTrue((self.root / key).is_dir())
        config = json.loads(self.accounts.settings.read_text())
        config["accounts"].append(config["accounts"][0])
        self.accounts.settings.write_text(json.dumps(config))
        send = AsyncMock()
        with self.assertRaises(HTTPException) as invalid:
            await self.accounts.run("image", "auto", send)
        self.assertEqual("agy_invalid_profile", invalid.exception.detail["code"])
        send.assert_not_awaited()

    async def test_quota_falls_through_once_per_account_then_returns_to_primary(self):
        await self.add()
        state = await self.add("third@example.test")
        homes = [None] + [self.root / row["id"] for row in state["accounts"][1:]]
        send = AsyncMock(side_effect=[AgyQuotaExhausted(QUOTA), AgyQuotaExhausted(),
                                      "third", "third", "chat", "other", "recovered"])
        with patch("infinite_canvas.agy_accounts.time.time", return_value=10) as now:
            self.assertEqual("third", await self.accounts.run("image", "auto", send))
            self.assertEqual("third", await self.accounts.run("image", "auto", send))
            self.assertEqual("chat", await self.accounts.run("chat", "auto", send))
            self.assertEqual("other", await self.accounts.run("image", "other", send))
            now.return_value = 5_000_000_000
            self.assertEqual("recovered", await self.accounts.run("image", "auto", send))
        self.assertEqual(homes + [homes[-1], None, None, None],
                         [call.args[0] for call in send.await_args_list])

    async def test_all_exhausted_no_loop_no_resubmission(self):
        await self.add()
        send = AsyncMock(side_effect=AgyQuotaExhausted(QUOTA))
        for _ in range(2):
            with self.assertRaises(AgyQuotaExhausted) as failure:
                await self.accounts.run("image", "auto", send)
            self.assertEqual(429, failure.exception.status_code)
        self.assertEqual(2, send.await_count)

    async def test_no_fallback_on_ambiguous_or_other_failures(self):
        await self.add()
        for status in (400, 401, 403, 422, 429, 502, 503, 504):
            send = AsyncMock(side_effect=HTTPException(status, "rate limit"))
            with self.assertRaises(HTTPException):
                await self.accounts.run("image", "auto", send)
            send.assert_awaited_once_with(None)
        for error in ("503 no capacity", "429 RESOURCE_EXHAUSTED", "rate limit exceeded",
                      "400 quota exhausted", "timeout: quota exhausted", "PERMISSION_DENIED quota exhausted"):
            self.assertIsNone(quota_rejection({"status": "ERROR", "error": error}))
        self.assertIsNone(quota_rejection({"status": "SUCCESS", "result": QUOTA}, QUOTA))
        self.assertIsNone(quota_rejection({"text": QUOTA}, QUOTA))
        self.assertIsInstance(quota_rejection({"status": "ERROR", "result": QUOTA}), AgyQuotaExhausted)
        self.assertIsInstance(quota_rejection({"error": "429 RESOURCE_EXHAUSTED resetTime=2099-01-02T03:04:05Z"}),
                              AgyQuotaExhausted)

    async def test_image_retry_reads_only_the_selected_profile_and_stops_on_partial_output(self):
        backup = self.root / (await self.add())["accounts"][1]["id"]
        native = self.root / "native"
        conversation = "1584d0b1-7ccd-4783-9cbb-cf9c6958b62e"
        calls = []
        partial = False

        async def generate(prompt, *, profile_home, **options):
            calls.append((profile_home, prompt))
            result = {"conversation_id": conversation, "status": "ERROR", "error": QUOTA}
            name = prompt.split("ImageName: ")[1].splitlines()[0]
            if profile_home or partial:
                brain = profile_home / ".gemini/antigravity-cli/brain" if profile_home else native
                directory = brain / conversation
                directory.mkdir(parents=True, exist_ok=True)
                Image.new("RGB", (8, 8), "red").save(directory / "unrelated.png")
                Image.new("RGB", (8, 8), "blue").save(directory / f"{name}_1.png")
                if not partial:
                    result = {"conversation_id": conversation, "status": "SUCCESS"}
            return {"raw": result, "text": result.get("error", "done")}

        def publish(source):
            with Image.open(source) as picture:
                self.assertEqual((0, 0, 255), picture.getpixel((0, 0)))
            return "/assets/output/example.png"

        ports = SimpleNamespace(AGY_ACCOUNTS=self.accounts, GEMINI_CLI_DEFAULT_IMAGE_MODELS=["auto"])
        with (cli_impl.bind_ports(ports),
              patch.object(cli_impl, "run_gemini_cli", generate),
              patch.object(cli_impl, "gemini_cli_executable", return_value="/bin/agy"),
              patch.object(cli_impl, "antigravity_cli_brain_directory", return_value=native),
              patch.object(cli_impl, "gemini_cli_image_timeout", return_value=15),
              patch.object(cli_impl, "gemini_cli_reference_paths", AsyncMock(return_value=([], []))),
              patch.object(cli_impl, "codex_postprocess_image_to_requested_size", return_value=None),
              patch.object(cli_impl, "gemini_cli_publish_output", side_effect=publish) as output):
            await cli_impl.generate_gemini_cli_provider_image("test", "1024x1024", "auto")
            self.assertEqual([(None, calls[0][1]), (backup, calls[0][1])], calls)
            partial = True
            with self.assertRaises(HTTPException):
                await cli_impl.generate_gemini_cli_provider_image("test", "1024x1024", "other")
            self.assertEqual([None, backup, None], [home for home, _ in calls])
            output.assert_called_once()

    async def test_login_is_cancelable_and_shared_home_is_rejected(self):
        async def waiting(home, *, login=False):
            if login:
                await asyncio.Event().wait()
            return self.identities.get(home, "")
        self.accounts._command = waiting
        await self.accounts.manage("owner", "add")
        with self.assertRaises(HTTPException):
            await self.accounts.manage("owner", "add")
        await self.accounts.manage("owner", "cancel")
        self.assertEqual([], list(self.root.iterdir()))
        self.accounts._command = AsyncMock(return_value="primary@example.test")
        with self.assertRaises(HTTPException) as raised:
            await self.accounts.manage("owner", "add")
        self.assertEqual("agy_shared_login", raised.exception.detail["code"])
        self.assertEqual([], list(self.root.iterdir()))

    async def test_other_actors_and_changed_identity_cannot_use_profile(self):
        await self.add()
        send = AsyncMock()
        for role in ("admin", "designer"):
            with background_actor({"id":"different", "role":role}), self.assertRaises(HTTPException) as error:
                await self.accounts.run("image", "auto", send)
            self.assertEqual(403, error.exception.status_code)
        self.identities[None] = "another@example.test"
        with self.assertRaises(HTTPException):
            await self.accounts.run("image", "auto", send)
        send.assert_not_awaited()

    async def test_target_cannot_be_removed_until_the_running_call_finishes(self):
        key = (await self.add())["accounts"][1]["id"]
        await self.accounts.manage("owner", "primary", key)
        started = asyncio.Event()
        finished = asyncio.Event()

        async def execute(home):
            started.set()
            await finished.wait()
            return home

        task = asyncio.create_task(self.accounts.run("image", "auto", execute))
        await started.wait()
        with self.assertRaises(HTTPException) as error:
            await self.accounts.manage("owner", "remove", key)
        self.assertEqual("agy_busy", error.exception.detail["code"])
        finished.set()
        self.assertEqual(self.root / key, await task)

    async def test_chat_exit_error_continues_under_isolated_home_without_inheriting_api_keys(self):
        state = await self.add()
        second = self.root / state["accounts"][1]["id"]
        responses = [
            SimpleNamespace(returncode=1, communicate=AsyncMock(return_value=(b"", QUOTA.encode()))),
            SimpleNamespace(returncode=0, communicate=AsyncMock(return_value=(
                json.dumps(dict(type="result", status="SUCCESS", result="answer")).encode(), b""))),
        ]
        original = os.environ.get("HOME")
        with (patch.dict(os.environ, GEMINI_API_KEY="fixture", AGY_ADC_AUTH="true"),
              cli_impl.bind_ports(SimpleNamespace(AGY_ACCOUNTS=self.accounts, GEMINI_CLI_DEFAULT_CHAT_MODELS=["auto"])),
              http_impl.bind_ports(SimpleNamespace(BASE_DIR=str(self.root))),
              patch.object(http_impl, "gemini_cli_executable", return_value="/bin/agy"),
              patch.object(cli_impl, "gemini_cli_timeout", return_value=10),
              patch.object(cli_impl, "gemini_cli_chat_prompt", return_value=("hello", [])),
              patch.object(cli_impl, "gemini_cli_reference_paths", AsyncMock(return_value=([], []))),
              patch.object(http_impl.asyncio, "create_subprocess_exec", AsyncMock(side_effect=responses)) as create):
            text, _ = await cli_impl.gemini_cli_chat_text(SimpleNamespace())
        self.assertEqual("answer", text)
        self.assertIsNone(create.await_args_list[0].kwargs["env"])
        env = create.await_args_list[1].kwargs["env"]
        self.assertNotIn("GEMINI_API_KEY", env)
        self.assertNotIn("AGY_ADC_AUTH", env)
        self.assertEqual(str(second), env["HOME"])
        self.assertEqual(original, os.environ.get("HOME"))


class AgyAccountHttpTests(unittest.TestCase):
    def test_local_admin_only_and_cache_is_private(self):
        from tests.test_main_account_integration import MainAccountIntegrationTests
        self.addCleanup(ensure_test_workspace)
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ):
            app, _ = MainAccountIntegrationTests._load_main(directory)
            try:
                admin = app.AUTH_SYSTEM.create_initial_admin(username="qa-admin", password="example-test-password")
                with TestClient(app.app) as client, patch.object(app.AGY_ACCOUNTS, "_command", AsyncMock(return_value="me@example.test")):
                    path = "/api/gemini-cli/accounts"
                    self.assertEqual(401, client.get(path).status_code)
                    client.post("/api/auth/login", json={"username":admin["username"],"password":"example-test-password"})
                    response = client.get(path)
                    self.assertEqual(200, response.status_code)
                    self.assertEqual("no-store", response.headers["cache-control"])
                    self.assertEqual("me@example.test", response.json()["accounts"][0]["email"])
                    self.assertEqual(422, client.post(path, json={"action":"shell"}).status_code)
                    with patch.object(app, "local_client", return_value=False):
                        self.assertEqual(403, client.get(path).status_code)
                        self.assertEqual(403, client.post(path, json={"action":"add"}).status_code)
            finally:
                unload_main()

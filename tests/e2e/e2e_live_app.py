"""Disposable full-stack Reroll AI Canvas app + deterministic local AI provider for E2E tests.

Starts the real FastAPI + SQLite + WebSocket application against a temporary
workspace directory on ephemeral loopback ports. No real workspace data,
credentials, or external AI providers are touched.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import struct
import sys
import tempfile
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

import uvicorn
from fastapi.responses import JSONResponse, RedirectResponse
from tests.runtime_env import configure_test_workspace


def _make_solid_png_bytes(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    """Create a valid, deterministic RGB PNG without external image dependencies."""
    r, g, b = rgb
    row = b"\x00" + bytes([r, g, b]) * width
    raw = row * height

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, level=6))
        + chunk(b"IEND", b"")
    )


def _start_mock_provider_server(model_id: str, chat_model_id: str, *, canvas_batch: bool = False):
    """Run a tiny loopback OpenAI-compatible AI provider for deterministic E2E generation."""
    recorded_requests: list[dict] = []
    batch_failure = threading.Event()
    if canvas_batch:
        batch_failure.set()
    lock = threading.Lock()

    class MockProviderHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_json(self, status: int, payload: dict):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            path = self.path.split("?", 1)[0]
            if path == "/__requests":
                with lock:
                    snapshot = list(recorded_requests)
                self._send_json(200, {"requests": snapshot})
                return
            if path in {"/v1/models", "/models"}:
                self._send_json(
                    200,
                    {
                        "object": "list",
                        "data": [
                            {"id": model_id, "object": "model"},
                            {"id": chat_model_id, "object": "model"},
                        ],
                    },
                )
                return
            self._send_json(404, {"error": {"message": f"Unknown mock path: {path}"}})

        def do_POST(self):
            path = self.path.split("?", 1)[0]
            if canvas_batch and path == "/__allow_batch_retry":
                batch_failure.clear()
                self._send_json(200, {"ok": True})
                return
            length = int(self.headers.get("Content-Length") or "0")
            raw_body = self.rfile.read(length) if length > 0 else b""
            content_type = (self.headers.get("Content-Type") or "").lower()
            if "application/json" in content_type:
                try:
                    parsed = json.loads(raw_body.decode("utf-8") or "{}")
                except json.JSONDecodeError:
                    parsed = {}
            else:
                decoded_preview = raw_body.decode("latin-1", errors="ignore")
                extracted_prompt = ""
                marker = 'name="prompt"'
                if marker in decoded_preview:
                    after = decoded_preview.split(marker, 1)[1]
                    parts = after.split("\r\n\r\n", 1)
                    if len(parts) == 2:
                        extracted_prompt = parts[1].split("\r\n--", 1)[0].strip()
                parsed = {
                    "raw_bytes": len(raw_body),
                    "content_type": content_type,
                    "prompt": extracted_prompt,
                    "has_image_field": 'name="image"' in decoded_preview,
                }

            with lock:
                recorded_requests.append({"method": "POST", "path": path, "body": parsed})

            if path in {
                "/v1/images/generations",
                "/images/generations",
                "/v1/images/edits",
                "/images/edits",
            }:
                prompt = str(parsed.get("prompt") or "e2e-image")
                if canvas_batch and prompt.startswith("Batch queued"):
                    time.sleep(1)
                if batch_failure.is_set() and prompt == "Batch retry test":
                    self._send_json(400, {"error": {
                        "message": "E2E batch retry fixture", "payload": "upstream-fixture-payload",
                    }})
                    return
                digest = hashlib.sha256(prompt.encode("utf-8")).digest()
                rgb = (60 + digest[0] % 150, 60 + digest[1] % 150, 60 + digest[2] % 150)
                count = max(1, min(int(parsed.get("n") or 1), 4))
                png_b64 = base64.b64encode(_make_solid_png_bytes(160, 120, rgb)).decode("ascii")
                self._send_json(
                    200,
                    {
                        "created": 1765000000,
                        "data": [
                            {"b64_json": png_b64, "revised_prompt": prompt}
                            for _ in range(count)
                        ],
                    },
                )
                return

            if path in {"/v1/chat/completions", "/chat/completions"}:
                messages = parsed.get("messages") if isinstance(parsed, dict) else []
                joined_text = json.dumps(messages, ensure_ascii=False)
                has_image_input = "image_url" in joined_text or "input_image" in joined_text
                reply = (
                    "E2E reversed prompt: serene studio composition with crisp geometric color blocks and soft studio key light."
                    if has_image_input
                    else "Refined cinematic studio scene, volumetric twilight glow, crisp focal detail, balanced composition."
                )
                self._send_json(
                    200,
                    {
                        "id": "e2e-chat-1",
                        "object": "chat.completion",
                        "choices": [
                            {
                                "index": 0,
                                "message": {
                                    "role": "assistant",
                                    "content": reply,
                                },
                                "finish_reason": "stop",
                            }
                        ],
                        "usage": {
                            "prompt_tokens": 24,
                            "completion_tokens": 18,
                            "total_tokens": 42,
                        },
                    },
                )
                return

            self._send_json(404, {"error": {"message": f"Unknown mock POST path: {path}"}})

    server = ThreadingHTTPServer(("127.0.0.1", 0), MockProviderHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


def main() -> int:
    mode = (os.environ.get("E2E_BOOT_MODE") or "seeded").strip().lower()
    admin_username = os.environ.get("E2E_ADMIN_USERNAME") or "e2e_admin"
    admin_password = os.environ.get("E2E_ADMIN_PASSWORD") or "RerollE2E!2026"
    canvas_batch = os.environ.get("E2E_CANVAS_BATCH") == "1"
    provider_id = "e2e-openai" if canvas_batch else "e2e-stub"
    image_model_id = "e2e-image-v1"
    chat_model_id = "e2e-chat-v1"

    mock_server = _start_mock_provider_server(image_model_id, chat_model_id, canvas_batch=canvas_batch)
    stub_port = mock_server.server_address[1]
    stub_base_url = f"http://127.0.0.1:{stub_port}"

    with tempfile.TemporaryDirectory(prefix="reroll-e2e-") as directory:
        root = Path(directory)
        state_dir = root / "state"
        instance_dir = root / "instance"
        workspace_dir = root / "workspace"
        os.environ["INFINITE_CANVAS_STATE_DIR"] = str(state_dir)
        os.environ["INFINITE_CANVAS_INSTANCE_STATE_DIR"] = str(instance_dir)
        configure_test_workspace(workspace_dir, state_dir)

        from infinite_canvas.content import WorkspaceContent
        from infinite_canvas.sqlite_workspace_bootstrap import bootstrap_fresh_workspace_sqlite
        from infinite_canvas.workspace import WorkspaceService
        from infinite_canvas.workspace_storage import WorkspaceStorage

        service = WorkspaceService(WorkspaceStorage(root / "installation", state_dir=state_dir))
        bootstrap_fresh_workspace_sqlite(
            WorkspaceContent(service.current()),
            workspace_id=service.ensure_identity(),
        )

        import main as application

        if mode == "fresh":
            # In production, launcher.py wraps main.py to handle /api/runtime/restart and /startup.
            # In this single-process E2E harness, the temporary workspace is already live in memory.
            @application.app.post("/api/runtime/restart")
            async def e2e_runtime_restart():
                return JSONResponse({"ok": True, "restarting": False})

            @application.app.get("/startup")
            async def e2e_startup_redirect():
                return RedirectResponse("/setup", status_code=302)
        else:
            application.AUTH_SYSTEM.create_user(
                username=admin_username,
                password=admin_password,
                role="admin",
                display_name="E2E Admin",
            )
            os.environ[application.provider_key_env(provider_id)] = "e2e-local-stub-key"
            provider = {
                "id": provider_id,
                "name": "OpenAI" if canvas_batch else "E2E Stub Studio",
                "protocol": "openai",
                "image_request_mode": "openai",
                "base_url": stub_base_url,
                "api_key": "e2e-local-stub-key",
                "enabled": True,
                "image_models": [image_model_id],
                "video_models": [],
                "chat_models": [chat_model_id],
            }
            providers = [provider]
            if canvas_batch:
                os.environ[application.provider_key_env("e2e-google")] = "e2e-local-stub-key"
                providers.append({**provider,"id":"e2e-google","name":"Google","chat_models":[]})
            application.save_api_providers(providers)
            application.save_prompt_optimization_settings(
                Path(application.api_providers_file()).with_name("prompt-optimization.json"),
                application.PromptOptimizationSettings(
                    image={"provider": provider_id, "model": chat_model_id},
                    video={"provider": provider_id, "model": chat_model_id},
                ),
            )

        sock = socket.socket()
        sock.bind(("127.0.0.1", int(os.environ.get("E2E_PORT") or "0")))
        sock.listen(128)
        port = sock.getsockname()[1]

        print(
            json.dumps(
                {
                    "port": port,
                    "stub_port": stub_port,
                    "mode": mode,
                    "workspace_dir": str(workspace_dir),
                    "admin_username": admin_username,
                    "admin_password": admin_password,
                    "provider_id": provider_id,
                    "image_model_id": image_model_id,
                    "chat_model_id": chat_model_id,
                }
            ),
            flush=True,
        )

        try:
            uvicorn.Server(
                uvicorn.Config(
                    application.app,
                    log_level="warning",
                    ws_ping_interval=None,
                    ws_ping_timeout=None,
                )
            ).run(sockets=[sock])
        except KeyboardInterrupt:
            pass
        finally:
            try:
                application.release_workspace_occupation()
            finally:
                mock_server.shutdown()
                mock_server.server_close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

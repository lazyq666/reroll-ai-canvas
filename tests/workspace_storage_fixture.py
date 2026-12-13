"""Disposable local workspaces and a loopback server with real restart semantics."""

import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time

import httpx

from infinite_canvas.auth_system import AuthSystem
from infinite_canvas.canvas_store import CanvasIntent
from infinite_canvas.content import WorkspaceContent
from infinite_canvas.sqlite_workspace_bootstrap import bootstrap_fresh_workspace_sqlite
from infinite_canvas.workspace import WorkspaceService
from infinite_canvas.workspace_storage import WorkspaceStorage
from infinite_canvas.workspace_storage_composition import compose_workspace_storage


ROOT = Path(__file__).resolve().parents[1]
ADMIN = {"username": "storage-admin", "password": "fixture-password"}
CANVAS = "local-sample"
CONTENT = "保留这段文字 · Local canvas"
RESIDUE = {
    "handoff.json": b'{"state":"active","server_id":"previous"}',
    "handoff-previous-computer.json": b'{"state":"sealed"}',
    "handoff (conflicted copy).json": b"invalid and intentionally ignored",
}


def seed_workspace(root, name, actor, mode="sqlite"):
    folder = root / name
    folder.mkdir(parents=True)
    storage = WorkspaceStorage(ROOT, state_dir=root / "state")
    storage.save_parent(folder)
    service = WorkspaceService(storage)
    workspace_id = service.ensure_identity()
    content = WorkspaceContent(service.current())
    document = {
        "id": CANVAS, "title": name, "kind": "smart", "visibility": "shared",
        "owner_id": actor["id"], "owner_username": actor["username"],
        "nodes": [{"id": "note", "type": "text", "text": CONTENT, "x": 120, "y": 56}],
        "connections": [], "revision": 0, "project": "default",
    }
    if mode == "sqlite":
        bootstrap_fresh_workspace_sqlite(content, workspace_id=workspace_id)
        store = compose_workspace_storage(content, workspace_id=workspace_id).canvas_store
        store.commit(CANVAS, actor, CanvasIntent.create_canvas(document, operation_id="seed-local-canvas"))
    else:
        content.smart_canvases.mkdir(parents=True, exist_ok=True)
        content.smart_canvas(CANVAS).write_text(json.dumps(document), encoding="utf-8")
    control = folder / ".infinite-canvas-service"
    control.mkdir(exist_ok=True)
    for filename, data in RESIDUE.items():
        (control / filename).write_bytes(data)
    return folder


def seed(root, mode="sqlite"):
    actor = AuthSystem(root / "instance/auth.db").create_user(**ADMIN, role="admin")
    existing = seed_workspace(root, "existing", actor)
    (root / "moved").mkdir()
    unsupported = root / "unsupported"
    (unsupported / "data").mkdir(parents=True)
    (unsupported / "assets").mkdir()
    (unsupported / "data/storage-authority.json").write_text(
        json.dumps({"canvas": "turso", "generation_runs": "turso", "batch_generation": "turso"}),
        encoding="utf-8",
    )
    source = seed_workspace(root, "OneDrive/local", actor, mode)
    orphan = source / "assets/output/orphan.png"
    orphan.parent.mkdir(parents=True, exist_ok=True)
    orphan.write_bytes(b"fixture only")
    return source, existing, unsupported


def start(root, port=0, *, state="state"):
    if not port:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
    env = {k: os.environ[k] for k in ("PATH", "SYSTEMROOT", "LANG", "TMPDIR") if k in os.environ}
    env.update({
        "INFINITE_CANVAS_STATE_DIR": str(root / state),
        "INFINITE_CANVAS_INSTANCE_STATE_DIR": str(root / "instance"),
        "INFINITE_CANVAS_CACHE_DIR": str(root / "cache"),
        "INFINITE_CANVAS_FAST_TEST_KDF": "1",
        "INFINITE_CANVAS_HOST": "127.0.0.1",
        "INFINITE_CANVAS_PORT": str(port),
        "HOME": str(root), "USERPROFILE": str(root), "PYTHONDONTWRITEBYTECODE": "1",
    })
    process = subprocess.Popen(
        [sys.executable, "-m", "tests.workspace_storage_fixture", "--serve"],
        cwd=ROOT, env=env, stdin=subprocess.DEVNULL, stdout=sys.stderr,
    )
    return process, f"http://127.0.0.1:{port}"


def ready(process, url):
    deadline = time.monotonic() + 25
    with httpx.Client(base_url=url, trust_env=False, timeout=2) as client:
        while process.poll() is None and time.monotonic() < deadline:
            try:
                status = client.get("/api/runtime/status").json()
                if status["stage"] != "starting":
                    return status
            except httpx.TransportError:
                pass
            time.sleep(.05)
    raise RuntimeError(f"Fixture failed to start, exit {process.poll()}")


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def serve():
    from infinite_canvas import workspace_storage
    from infinite_canvas.__main__ import main

    # Only substitute the native file picker. Keep all inspection and mutation routes.
    root = Path(os.environ["INFINITE_CANVAS_STATE_DIR"]).parent

    def pick():
        selection = (root / "pick").read_text(encoding="utf-8")
        if selection not in {"existing", "unsupported", "moved"}:
            raise ValueError("Unknown fixture")
        return str(root / selection)

    workspace_storage.choose_workspace_parent_directory = pick
    return main()


def browser_fixture():
    from infinite_canvas.__main__ import RESTART_EXIT_CODE

    closed = threading.Event()

    def watch_input():
        sys.stdin.read()
        closed.set()

    threading.Thread(target=watch_input, daemon=True).start()
    with tempfile.TemporaryDirectory(prefix="storage-browser-") as tmp:
        root = Path(tmp).resolve()
        seed(root)
        port = 0
        while not closed.is_set():
            process, url = start(root, port)
            try:
                status = ready(process, url)
                if status["stage"] != "ready":
                    raise RuntimeError(status)
                port = int(url.rsplit(":", 1)[1])
                print(json.dumps({"root": str(root), "url": url, "pid": process.pid}), flush=True)
                while process.poll() is None and not closed.wait(.1):
                    pass
                if not closed.is_set() and process.returncode != RESTART_EXIT_CODE:
                    raise RuntimeError(f"Unexpected server exit {process.returncode}")
            finally:
                stop(process)


if __name__ == "__main__":
    raise SystemExit(serve() if "--serve" in sys.argv else browser_fixture())

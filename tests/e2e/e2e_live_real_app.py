"""Disposable Reroll AI Canvas app wired read-only to local machine providers for Live API E2E.

Safety guarantees:
- Never writes to or locks the user's real workspace or device state directory.
- Loads provider definitions (`api_providers.json`, `available_models.json`) and
  keys (`api.env`) strictly read-only into an ephemeral temporary workspace.
- Enforces a hard server-side generation budget cap (default & ceiling: 20 units)
  via FastAPI middleware so runaway loops or retries cannot exceed budget.
- Exposes `/api/__e2e_live__/ledger` for billing/usage reconciliation.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

import uvicorn
from fastapi import Request
from fastapi.responses import JSONResponse
from infinite_canvas.workspace_storage import application_state_directory
from tests.runtime_env import configure_test_workspace

HARD_BUDGET_CEILING = 20

GENERATION_POST_PATHS = {
    "/api/canvas-image-tasks",
    "/api/canvas-video",
    "/api/canvas-video-tasks",
    "/api/canvas-llm",
    "/api/canvas-llm-tasks",
    "/api/canvas-layer-decomposition-tasks",
    "/api/batch-generation/batches",
    "/api/music-lab/generate",
}


def _parse_api_env_readonly(env_path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not env_path.is_file():
        return values
    for raw_line in env_path.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and val:
            values[key] = val
    return values


def _discover_local_config() -> tuple[Path, Path | None, dict[str, str]]:
    override_state = os.environ.get("E2E_SOURCE_STATE_DIR", "").strip()
    state_dir = Path(override_state) if override_state else Path(application_state_directory(str(ROOT)))
    env_values = _parse_api_env_readonly(state_dir / "api.env")

    source_data_dir: Path | None = None
    storage_json = state_dir / "workspace-storage.json"
    if storage_json.is_file():
        try:
            storage_data = json.loads(storage_json.read_text(encoding="utf-8"))
            parent = Path(str(storage_data.get("parent_dir") or ""))
            candidate = parent / "data"
            if candidate.is_dir():
                source_data_dir = candidate
        except Exception:
            source_data_dir = None
    return state_dir, source_data_dir, env_values


def _estimate_request_units(path: str, payload: dict) -> int:
    if path == "/api/batch-generation/batches":
        tasks = payload.get("tasks")
        if isinstance(tasks, list) and tasks:
            return max(1, len(tasks))
        total = 1
        prompt_modules = payload.get("prompt_modules")
        if isinstance(prompt_modules, list):
            for mod in prompt_modules:
                if not isinstance(mod, dict):
                    continue
                opts = mod.get("options") or mod.get("values") or []
                if isinstance(opts, list) and opts:
                    total *= len(opts)
        image_vars = payload.get("image_variables")
        if isinstance(image_vars, list):
            for var in image_vars:
                if not isinstance(var, dict):
                    continue
                items = var.get("images") or var.get("items") or var.get("options") or []
                if isinstance(items, list) and items:
                    total *= len(items)
        models = payload.get("models")
        if isinstance(models, list) and models:
            total *= len(models)
        ratios = payload.get("ratios")
        if isinstance(ratios, list) and ratios:
            total *= len(ratios)
        excluded = payload.get("excluded")
        if isinstance(excluded, list):
            total = max(1, total - len(excluded))
        settings = payload.get("settings")
        if isinstance(settings, dict):
            raw_n = settings.get("count") or settings.get("n") or 1
            try:
                total *= max(1, int(raw_n))
            except (TypeError, ValueError):
                pass
        return max(1, total)
    if path in {"/api/canvas-image-tasks", "/api/canvas-video", "/api/canvas-video-tasks"}:
        raw_count = payload.get("count") or payload.get("n") or 1
        try:
            return max(1, int(raw_count))
        except (TypeError, ValueError):
            return 1
    return 1


def main() -> int:
    try:
        requested_max = int(os.environ.get("E2E_LIVE_MAX_GENERATIONS", str(HARD_BUDGET_CEILING)))
    except ValueError:
        requested_max = HARD_BUDGET_CEILING
    max_budget = max(1, min(HARD_BUDGET_CEILING, requested_max))

    admin_username = os.environ.get("E2E_ADMIN_USERNAME") or "e2e_live_admin"
    admin_password = os.environ.get("E2E_ADMIN_PASSWORD") or "RerollLive!2026"

    source_state_dir, source_data_dir, env_values = _discover_local_config()
    for key, val in env_values.items():
        os.environ.setdefault(key, val)

    with tempfile.TemporaryDirectory(prefix="reroll-e2e-live-") as directory:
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
        current_ws = service.current()
        bootstrap_fresh_workspace_sqlite(
            WorkspaceContent(current_ws),
            workspace_id=service.ensure_identity(),
        )

        # Copy read-only provider & model configuration from local machine into disposable workspace.
        copied_configs: list[str] = []
        state_dir.mkdir(parents=True, exist_ok=True)
        for state_filename in ("provider-connections.json",):
            src_state = source_state_dir / state_filename
            if src_state.is_file():
                shutil.copy2(src_state, state_dir / state_filename)
                copied_configs.append(state_filename)
        if source_data_dir is not None:
            target_data_dir = Path(current_ws.api_providers).parent
            target_data_dir.mkdir(parents=True, exist_ok=True)
            for filename in ("api_providers.json", "available_models.json", "prompt-optimization.json"):
                src = source_data_dir / filename
                if src.is_file():
                    shutil.copy2(src, target_data_dir / filename)
                    copied_configs.append(filename)

        import main as application

        application.AUTH_SYSTEM.create_user(
            username=admin_username,
            password=admin_password,
            role="admin",
            display_name="E2E Live Admin",
        )

        # Thread-safe server-side budget enforcement & billing ledger.
        ledger_lock = threading.Lock()
        ledger_state = {
            "max_budget": max_budget,
            "hard_ceiling": HARD_BUDGET_CEILING,
            "used_units": 0,
            "blocked_requests": 0,
            "entries": [],
        }

        @application.app.middleware("http")
        async def live_budget_guard_middleware(request: Request, call_next):
            path = request.url.path
            if request.method.upper() == "GET" and path == "/api/__e2e_live__/ledger":
                with ledger_lock:
                    return JSONResponse(
                        status_code=200,
                        content={
                            "max_budget": ledger_state["max_budget"],
                            "hard_ceiling": ledger_state["hard_ceiling"],
                            "used_units": ledger_state["used_units"],
                            "remaining_units": max(0, ledger_state["max_budget"] - ledger_state["used_units"]),
                            "blocked_requests": ledger_state["blocked_requests"],
                            "entries": list(ledger_state["entries"]),
                        },
                    )
            if request.method.upper() == "POST" and path in GENERATION_POST_PATHS:
                raw_body = await request.body()
                try:
                    payload = json.loads(raw_body.decode("utf-8") or "{}")
                    if not isinstance(payload, dict):
                        payload = {}
                except Exception:
                    payload = {}
                units = _estimate_request_units(path, payload)
                provider_id = str(payload.get("provider_id") or payload.get("provider") or "")
                model = str(payload.get("model") or "")
                if path == "/api/batch-generation/batches" and not model:
                    models_list = payload.get("models")
                    if isinstance(models_list, list) and models_list:
                        first_model = models_list[0]
                        if isinstance(first_model, dict):
                            provider_id = str(first_model.get("provider_id") or provider_id)
                            model = str(first_model.get("model") or first_model.get("id") or "")
                        else:
                            model = str(first_model)

                with ledger_lock:
                    if ledger_state["used_units"] + units > max_budget:
                        ledger_state["blocked_requests"] += 1
                        return JSONResponse(
                            status_code=429,
                            content={
                                "detail": "live_e2e_budget_exceeded",
                                "message": (
                                    f"Live E2E hard budget cap reached: requested {units} unit(s), "
                                    f"used {ledger_state['used_units']} / {max_budget}."
                                ),
                                "max_budget": max_budget,
                                "used_units": ledger_state["used_units"],
                                "requested_units": units,
                            },
                        )
                    ledger_state["used_units"] += units
                    entry = {
                        "seq": len(ledger_state["entries"]) + 1,
                        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                        "path": path,
                        "provider_id": provider_id,
                        "model": model,
                        "units": units,
                        "status_code": None,
                        "duration_ms": None,
                    }
                    ledger_state["entries"].append(entry)

                t0 = time.monotonic()
                response = await call_next(request)
                elapsed_ms = int((time.monotonic() - t0) * 1000)
                with ledger_lock:
                    entry["status_code"] = response.status_code
                    entry["duration_ms"] = elapsed_ms
                return response

            return await call_next(request)

        @application.app.get("/api/__e2e_live__/ledger")
        async def live_budget_ledger():
            with ledger_lock:
                return {
                    "max_budget": ledger_state["max_budget"],
                    "hard_ceiling": ledger_state["hard_ceiling"],
                    "used_units": ledger_state["used_units"],
                    "remaining_units": max(0, ledger_state["max_budget"] - ledger_state["used_units"]),
                    "blocked_requests": ledger_state["blocked_requests"],
                    "entries": list(ledger_state["entries"]),
                }

        providers_summary = []
        for p in application.load_api_providers():
            pid = str(p.get("id") or "")
            providers_summary.append(
                {
                    "id": pid,
                    "name": p.get("name") or pid,
                    "enabled": p.get("enabled", True),
                    "protocol": p.get("protocol") or "openai",
                    "base_url": p.get("base_url") or p.get("url") or "",
                    "image_request_mode": p.get("image_request_mode") or "openai",
                    "has_key": bool(application.provider_env_key_value(pid)),
                    "image_models": list(p.get("image_models") or []),
                    "video_models": list(p.get("video_models") or []),
                    "chat_models": list(p.get("chat_models") or []),
                }
            )
        catalog_models_summary = []
        grouped_models = application.available_models(include_hidden=False)
        if isinstance(grouped_models, dict):
            for kind, items in grouped_models.items():
                for entry in items or []:
                    if not isinstance(entry, dict):
                        continue
                    catalog_models_summary.append(
                        {
                            "id": str(entry.get("id") or ""),
                            "name": str(entry.get("name") or entry.get("model") or ""),
                            "kind": str(entry.get("type") or entry.get("kind") or kind or "image"),
                            "provider_id": str(entry.get("provider_id") or ""),
                            "model": str(entry.get("model") or ""),
                        }
                    )
        catalog_revision = str(getattr(application.MODEL_CAPABILITY_CATALOG, "revision", "") or "")

        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        port = sock.getsockname()[1]

        print(
            json.dumps(
                {
                    "port": port,
                    "mode": "live",
                    "max_budget": max_budget,
                    "workspace_dir": str(workspace_dir),
                    "source_state_dir": str(source_state_dir),
                    "source_data_dir": str(source_data_dir) if source_data_dir else None,
                    "copied_configs": copied_configs,
                    "loaded_env_key_names": sorted(env_values.keys()),
                    "admin_username": admin_username,
                    "admin_password": admin_password,
                    "providers": providers_summary,
                    "available_models": catalog_models_summary,
                    "catalog_revision": catalog_revision,
                },
                ensure_ascii=False,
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
        finally:
            application.release_workspace_occupation()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

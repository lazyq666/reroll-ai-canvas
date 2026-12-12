"""Process-owned Generation Runs for the selected Workspace's direct Agent API."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import json

from .generation_effect_dispatcher import GenerationRunStoreExecutor
from .generation_run_lifecycle import AsyncGenerationRunLifecycleStore, map_generation_run_lifecycle
from .generation_run_store import GenerationRunStoreError, SqliteGenerationRunStore
from .generation_runs import GenerationRuns


LEGACY_AGENT_SURFACE = "agent-image"


def agent_request_key(surface: str, request_id: str) -> str:
    # Keep trailing whitespace significant through GenerationRuns key normalization.
    return f"{surface}:{json.dumps(request_id, ensure_ascii=False)}"


class AgentGenerationRunStore(SqliteGenerationRunStore):
    def _initialize(self):
        if any(self.database_path.with_name(self.database_path.name + suffix).is_symlink()
               for suffix in ("", "-wal", "-shm", "-journal")):
            raise GenerationRunStoreError("invalid_path", "Agent Run database must stay in its Workspace")
        super()._initialize()

    def import_legacy_images(self, *, json_path=None, sqlite_store=None):
        marker = "legacy_agent_images_imported"
        with self._connect() as connection:
            if connection.execute(
                "SELECT 1 FROM generation_run_store_metadata WHERE key=?", (marker,),
            ).fetchone():
                return
        if sqlite_store is not None:
            records = sqlite_store.load_surface(LEGACY_AGENT_SURFACE)
        elif json_path is not None and json_path.is_file():
            payload = json.loads(json_path.read_text(encoding="utf-8"))
            records = (map_generation_run_lifecycle(run).state for run in payload.get("runs", [])
                       if isinstance(run, dict) and run.get("public_metadata", {}).get("surface") == LEGACY_AGENT_SURFACE)
        else:
            records = ()
        for run in records:
            # An interrupted import can continue without overwriting newer Agent state.
            if self.load(run.run_id) is None:
                request_id = run.public_metadata.get("request_id")
                if isinstance(request_id, str) and request_id:
                    run = replace(run, key=agent_request_key(LEGACY_AGENT_SURFACE, request_id))
                self.save(run)
        with self._connect() as connection:
            connection.execute(
                "INSERT INTO generation_run_store_metadata(key, value) VALUES (?, '1')", (marker,),
            )
            connection.commit()


class AgentGenerationRuntime:
    def __init__(self, runs, lifecycle, store_executor):
        self.runs = runs
        self._lifecycle = lifecycle
        self._store_executor = store_executor
        self._close_task = None

    @classmethod
    async def open(cls, path, *, workspace_id, executor, effects, legacy_json=None, legacy_store=None):
        store_executor = GenerationRunStoreExecutor()
        try:
            store = await store_executor.call(AgentGenerationRunStore, path, workspace_id=workspace_id)
            await store_executor.call(store.import_legacy_images, json_path=legacy_json, sqlite_store=legacy_store)
            lifecycle = AsyncGenerationRunLifecycleStore(store=store, store_executor=store_executor)
            runs = GenerationRuns(executor=executor, effects=effects, lifecycle_store=lifecycle)
            await runs.restore_lifecycle_authority(limit=None, persist_recovered_failures=True)
            await runs.resume_active()
            return cls(runs, lifecycle, store_executor)
        except BaseException:
            await store_executor.close()
            raise

    async def close(self):
        if self._close_task is None:
            self._close_task = asyncio.create_task(self._close())
        try:
            await asyncio.shield(self._close_task)
        except asyncio.CancelledError:
            await self._close_task
            raise

    async def _close(self):
        try:
            await self.runs.stop()
        finally:
            try:
                await self._lifecycle.close()
            finally:
                await self._store_executor.close()

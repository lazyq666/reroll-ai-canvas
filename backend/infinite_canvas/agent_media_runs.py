"""Account-scoped submission, receipts and downloads for direct Agent Runs."""
from __future__ import annotations

import asyncio
import copy
import dataclasses
from collections import defaultdict

from fastapi.responses import FileResponse

from .agent_generation_runtime import agent_request_key
from .agent_model_routing import is_auto_provider
from .generation_effect_dispatcher import GenerationRunStoreExecutorClosed
from .generation_runs import (
    ACTIVE_STATUSES, Background, GenerationRunError, GenerationRunLifecycleProjectionError,
)
from .media import finish_media_io
from .provider_diagnostics import MEDIA_FAILURE_REASONS, public_failure_details


class AgentMediaRuns:
    def __init__(self, api):
        self.api = api
        self._submission_locks = defaultdict(asyncio.Lock)

    @staticmethod
    def language(request):
        return "zh" if request.headers.get("accept-language", "").lower().startswith("zh") else "en"

    @staticmethod
    def message(code, language):
        from .agent_installer import catalog
        messages = catalog(language, namespace="agent.cli.")
        return messages.get("agent.cli." + code, messages.get("agent.cli.api_error", code))

    @staticmethod
    def fail(code, details=None, status=422):
        from .agent_api import AgentError
        raise AgentError(code, details, status)

    @property
    def surface(self):
        return f"agent-{self.kind}"

    @property
    def model_kind(self):
        """Model family and fallback metadata key, independent of the API route."""
        return self.kind

    def service(self):
        resolve = self.api.generation_runs or self.api.image_runs
        runs = resolve() if callable(resolve) else None
        if runs is None or not callable(getattr(self.api, f"compile_{self.kind}")):
            self.fail(f"{self.kind}_runs_unavailable", status=503)
        return runs

    def permission(self, actor, token):
        if "run" not in token.get("scopes", []):
            self.fail("run_scope_required", status=403)
        if actor.get("role") not in ("admin", "designer"):
            self.fail("forbidden", status=403)

    NON_ROUTABLE_INPUT_ERRORS = frozenset({
        "prompt_too_long",
        "prompt_required",
        "invalid_request",
        "invalid_request_id",
        "invalid_refs",
        "invalid_reference_role",
        "media_unavailable",
        "media_size_limit",
        "invalid_image",
        "unsupported_media",
        "explicit_ratio_required",
        "auto_ratio_requires_one_image",
    })

    def validate_identity(self, body, *, prompt_required=True):
        for key in ("request_id", "model"):
            if not isinstance(body.get(key), str) or not body[key].strip() or len(body[key]) > 160:
                self.fail("invalid_request", {"field": key})
        provider_id = body.get("provider_id")
        if provider_id is None or (isinstance(provider_id, str) and not provider_id.strip()):
            body["provider_id"] = "auto"
        elif not isinstance(provider_id, str) or len(provider_id) > 160:
            self.fail("invalid_request", {"field": "provider_id"})
        elif provider_id.strip().lower() == "auto":
            body["provider_id"] = "auto"
        if not body["request_id"].isprintable():
            self.fail("invalid_request_id")
        if not isinstance(body.get("prompt"), str) or (prompt_required and not body["prompt"].strip()):
            self.fail("prompt_required")

    def input_reference(self, ref, index, *, allow_role=False):
        fields = {"media_id", "name", "role"} if allow_role else {"media_id", "name"}
        if (not isinstance(ref, dict) or set(ref) - fields
                or not isinstance(ref.get("media_id"), str) or not ref["media_id"]
                or not isinstance(ref.get("name", ""), str)):
            self.fail("invalid_refs")
        name = ref.get("name", "")
        if len(name) > 512 or "/" in name or "\\" in name:
            self.fail("invalid_refs")
        return {"index": index, "media_id": ref["media_id"], "name": name}

    def require_model(self, value):
        if not any(row.get("provider_id") == value["provider_id"] and row.get("model") == value["model"]
                   and row.get("kind") == self.model_kind for row in self.api.models()):
            self.fail("model_unavailable", status=409)

    def compile(self, actor, value):
        from .agent_api import AgentError

        if not is_auto_provider(value.get("provider_id")):
            return self._compile_single(actor, value)
        candidates, skipped_unready = self.api.route_candidates(value["model"], self.model_kind)
        if not candidates and not skipped_unready:
            self.fail("model_unavailable", status=409)
        if not candidates:
            self.fail("model_unavailable", {"skipped": skipped_unready}, status=409)
        compiled = []
        skipped = list(skipped_unready)
        for candidate in candidates:
            candidate_value = {
                **value,
                "provider_id": candidate["provider_id"],
                "model": candidate["model"],
            }
            try:
                req, meta = self._compile_single(actor, candidate_value)
            except AgentError as error:
                if error.code in self.NON_ROUTABLE_INPUT_ERRORS:
                    raise
                skipped.append({
                    "provider_id": candidate["provider_id"],
                    "model": candidate["model"],
                    "reason": error.code,
                    **({"details": error.details} if error.details else {}),
                })
                continue
            compiled.append((req, meta))
        if not compiled:
            self.fail(
                "no_capable_provider",
                {"model": value["model"], "skipped": skipped},
                status=422,
            )
        primary_request, primary_metadata = compiled[0]
        routing = {
            "mode": "auto",
            "requested_model": value["model"],
            "selected_provider": primary_metadata["provider_id"],
            "selected_model": primary_metadata["model"],
            "candidate_providers": [meta["provider_id"] for _, meta in compiled],
            "attempted_providers": [primary_metadata["provider_id"]],
            "skipped": skipped,
        }
        primary_metadata = {**primary_metadata, "routing": routing}
        if len(compiled) > 1 and dataclasses.is_dataclass(primary_request):
            field_names = {f.name for f in dataclasses.fields(primary_request)}
            if "fallback_requests" in field_names:
                primary_request = dataclasses.replace(
                    primary_request,
                    fallback_requests=tuple(req for req, _ in compiled[1:]),
                    fallback_metadata=tuple(meta for _, meta in compiled[1:]),
                )
        return primary_request, primary_metadata

    async def submit(self, actor, token, body, language="en"):
        from .agent_api import digest
        self.permission(actor, token)
        value = self.request(body)
        signature = digest(value)
        owner = str(actor["id"])
        key = agent_request_key(self.surface, value["request_id"])
        runs = self.service()
        try:
            # Serialize receipt checks for idempotency while generation runs independently.
            async with self._submission_locks[owner]:
                existing = await runs.find_by_key(owner=owner, key=key)
                if existing is not None:
                    if existing.public_metadata.get("input_hash") != signature:
                        self.fail("request_conflict", status=409)
                    run = existing
                else:
                    request, metadata = await finish_media_io(self.compile, actor, value)
                    run = await runs.start(request, owner=owner, key=key, delivery=Background(),
                        public_metadata={"surface": self.surface, "request_id": value["request_id"],
                                         "input_hash": signature, f"{self.model_kind}_request": metadata})
                    await runs.wait_for_lifecycle_projection(through_current=True)
        except GenerationRunStoreExecutorClosed:
            self.fail(f"{self.kind}_runs_unavailable", status=503)
        except GenerationRunLifecycleProjectionError:
            self.fail("api_error", status=503)
        except GenerationRunError:
            self.fail(f"{self.kind}_run_submission_failed", status=409)
        return await self.public(run, language)

    async def lookup(self, actor, token, request_id):
        self.permission(actor, token)
        if not request_id or len(request_id) > 160 or not request_id.isprintable():
            self.fail("invalid_request_id")
        try:
            run = await self.service().find_by_key(
                owner=str(actor["id"]), key=agent_request_key(self.surface, request_id),
            )
        except GenerationRunStoreExecutorClosed:
            self.fail(f"{self.kind}_runs_unavailable", status=503)
        if run is None or run.public_metadata.get("surface") != self.surface:
            self.fail("run_not_found", status=404)
        return run

    async def query(self, actor, token, run_id):
        self.permission(actor, token)
        runs = self.service()
        owner = str(actor["id"])
        try:
            run = await runs.query(run_id, owner=owner)
            if run.public_metadata.get("surface") != self.surface:
                self.fail("run_not_found", status=404)
            if run.status in ACTIVE_STATUSES and run.recoverable and run.error:
                run = await runs.resume(run.id, owner=owner, delivery=Background())
        except GenerationRunStoreExecutorClosed:
            self.fail(f"{self.kind}_runs_unavailable", status=503)
        except GenerationRunError:
            self.fail("run_not_found", status=404)
        return run

    def _output(self, run, index):
        outputs = self.outputs(run)
        if index < 0 or index >= len(outputs):
            self.fail("output_unavailable", status=404)
        value = outputs[index]
        path = self.api.available_media_path(value.get("url") if isinstance(value, dict) else value)
        if path is None:
            self.fail("output_unavailable", status=404)
        metadata, headers = self.inspect_output(path)
        return path, metadata, headers

    def _describe_outputs(self, run):
        outputs = []
        for index in range(len(self.outputs(run))):
            path, metadata, _ = self._output(run, index)
            outputs.append({
                "download_url": f"/api/agent/v1/{self.kind}-runs/{run.id}/outputs/{index}",
                "name": path.name,
                **metadata,
            })
        if not outputs:
            self.fail("output_unavailable", status=404)
        return outputs

    async def public(self, run, language="en"):
        from .agent_api import AgentError
        metadata = copy.deepcopy(run.public_metadata.get(f"{self.model_kind}_request", {}))
        status = "succeeded" if run.status == "succeeded" else "pending" if run.status in ACTIVE_STATUSES else "failed"
        result = {"status": status, "request_id": run.public_metadata.get("request_id"), "run_id": run.id,
                  **metadata, "outputs": [], "error": None}
        if status == "succeeded":
            try:
                result["outputs"] = await finish_media_io(self._describe_outputs, run)
            except AgentError:
                error = await asyncio.to_thread(self.public_error, "output_unavailable", language)
                result.update(status="failed", error=error)
        elif status == "failed":
            details = run.public_metadata.get("provider_failure")
            if details is None or details in ({"http_status": 429}, {"http_status": 409}, {"http_status": 502}):
                # Older receipts have only the stored text and a generic 500 for internal errors.
                details = public_failure_details(run.status_code if run.status_code != 500 else 0, run.error)
            reason = details.get("reason")
            message_key = reason if reason in MEDIA_FAILURE_REASONS or reason in (
                "transparency_unsupported", "monthly_spending_cap", "agy_quota_exhausted", "agy_accounts_disabled",
            ) else "generation_failed"
            result["error"] = {
                "code": "generation_failed",
                "message": await asyncio.to_thread(self.message, message_key, language),
                "details": details,
            }
        return result

    def public_error(self, code, language):
        return {"code": code, "message": self.message(code, language), "details": {}}

    async def download(self, actor, token, run_id, index):
        run = await self.query(actor, token, run_id)
        path, metadata, headers = await finish_media_io(self._output, run, index)
        return FileResponse(path, filename=path.name, media_type=metadata["mime"], headers=headers)

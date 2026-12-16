"""Compile direct Agent video requests with Account-owned media."""
from __future__ import annotations

import mimetypes

from fastapi import HTTPException
from PIL import Image, UnidentifiedImageError
from pydantic import ValidationError

from .agent_media_runs import AgentMediaRuns
from .media import plausible_audio, plausible_video


REFERENCE_MODES = {"image_to_video", "multimodal_all_around", "first_last_frames"}
FRAME_ROLES = ("first_frame", "last_frame")
VIDEO_SETTINGS = (
    "aspect_ratio", "resolution", "duration", "fps", "generate_audio", "camera_fixed",
    "enhance_prompt", "enable_upsample", "watermark", "seed", "reference_mode",
)


class AgentVideoRuns(AgentMediaRuns):
    kind = "video"

    def request(self, body):
        if set(body) - {"request_id", "provider_id", "model", "prompt", "images", "videos",
                        "audios", *FRAME_ROLES, *VIDEO_SETTINGS}:
            self.fail("invalid_request")
        self.validate_identity(body)
        inputs = []
        for kind in ("image", "video", "audio"):
            items = body.get(kind + "s", [])
            if not isinstance(items, list) or len(items) > 100:
                self.fail("invalid_refs")
            for item in items:
                ref = self.input_reference(item, len(inputs) + 1, allow_role=kind == "image")
                role = item.get("role", "")
                if role not in ("", *FRAME_ROLES):
                    self.fail("invalid_reference_role")
                inputs.append({**ref, "kind": kind, "role": role})
        for role in FRAME_ROLES:
            if role in body:
                ref = self.input_reference(body[role], len(inputs) + 1)
                inputs.append({**ref, "kind": "image", "role": role})
        value = {key: body[key] for key in ("request_id", "provider_id", "model", "prompt", *VIDEO_SETTINGS)
                 if key in body}
        field_types = {field: int for field in ("duration", "fps", "seed")}
        field_types.update({field: bool for field in ("generate_audio", "camera_fixed", "enhance_prompt", "enable_upsample", "watermark")})
        field_types.update({field: str for field in ("aspect_ratio", "resolution", "reference_mode")})
        for field, expected in field_types.items():
            if field in value and (
                type(value[field]) is not expected or expected is str and not value[field].strip()
            ):
                self.fail("invalid_request", {"field": field})
        roles = [item["role"] for item in inputs if item["role"]]
        mixed_media = any(item["kind"] != "image" for item in inputs)
        mode = value.get("reference_mode")
        if mode is not None and mode not in REFERENCE_MODES:
            self.fail("parameter_value", {"field": "reference_mode", "allowed": sorted(REFERENCE_MODES)})
        if mode == "first_last_frames" or (mode is None and roles):
            if not roles or len(roles) != len(inputs) or len(set(roles)) != len(roles):
                self.fail("invalid_reference_role")
            inputs.sort(key=lambda item: FRAME_ROLES.index(item["role"]))
            value["reference_mode"] = "first_last_frames"
        elif roles or (mixed_media and mode == "image_to_video"):
            self.fail("invalid_reference_role")
        elif mixed_media:
            value["reference_mode"] = "multimodal_all_around"
        return {**value, "inputs": [{**item, "index": index} for index, item in enumerate(inputs, 1)]}

    def _compile_single(self, actor, value):
        if len(value["prompt"]) > self.api.video_prompt_maximum:
            self.fail("prompt_too_long", {"maximum": self.api.video_prompt_maximum})
        self.require_model(value)
        capability = self.api.capability(value["provider_id"], value["model"], "video.generate")
        available = self.api.uploaded_media(actor["id"]) if value["inputs"] else {}
        refs = {"image": [], "video": [], "audio": []}
        inputs = []
        for item in value["inputs"]:
            media = available.get(item["media_id"])
            kind, details = item["kind"], {"index": item["index"]}
            path = self.api.available_media_path(media.get("url")) if media and media.get("kind") == kind else None
            if path is None:
                self.fail("media_unavailable", details, 404)
            try:
                if not 0 < path.stat().st_size <= self.api.max_upload_bytes:
                    self.fail("media_size_limit", details, 413)
                if kind == "image":
                    with Image.open(path) as image:
                        width, height = image.size
                        image.load()
                    ref = {**media, "name": item["name"] or media["name"], "role": item["role"],
                           "natural_w": width, "natural_h": height}
                else:
                    with path.open("rb") as source:
                        header = source.read(512)
                    validator = plausible_video if kind == "video" else plausible_audio
                    if not validator(header, path.suffix.lower()):
                        self.fail("unsupported_media", details)
                    ref = media["url"]
            except (OSError, UnidentifiedImageError, Image.DecompressionBombError):
                self.fail("invalid_image" if kind == "image" else "media_unavailable", details)
            refs[kind].append(ref)
            inputs.append({**item, "name": item["name"] or media["name"]})
        settings = self.settings(value, capability, len(refs["image"]))
        try:
            run = self.api.compile_video({
                **{key: value[key] for key in ("prompt", "provider_id", "model")},
                **settings, **{kind + "s": items for kind, items in refs.items()},
                "catalog_revision": capability["catalog_revision"],
            })
        except ValidationError:
            self.fail("capability_validation_failed")
        except HTTPException as error:
            detail = error.detail if isinstance(error.detail, dict) else {}
            self.fail(detail.get("code", "capability_validation_failed"), detail, error.status_code)
        return run, {"provider_id": value["provider_id"], "model": value["model"],
                     "operation": "video.generate", "settings": settings, "inputs": inputs}

    def settings(self, value, capability, image_count):
        commands = capability.get("media_contract", {}).get("commands", {})
        mode = value.get("reference_mode") or (
            "multimodal_all_around" if image_count and "multimodal2video" in commands else "image_to_video"
        )
        command = {
            "first_last_frames": "frames2video",
            "multimodal_all_around": "multimodal2video",
            "image_to_video": "image2video" if image_count else "text2video",
        }[mode]
        if commands and command not in commands:
            self.fail("mode_unsupported", {"field": "reference_mode"})
        contract = commands.get(command, {})
        parameters = capability.get("parameters", {})
        settings = {field: value[field] for field in VIDEO_SETTINGS if field in value}
        settings["reference_mode"] = mode
        for field, command_field, fallback in (
            ("aspect_ratio", "aspect_ratios", "16:9"), ("resolution", "video_resolutions", ""),
        ):
            rule = parameters.get(field, {})
            allowed = contract.get(command_field) or rule.get("values") or []
            if field == "aspect_ratio" and contract and not contract.get(command_field):
                if field in settings:
                    self.fail("parameter_not_applicable", {"field": field})
                settings[field] = ""
                continue
            if field in settings:
                match = next((item for item in allowed if item.casefold() == settings[field].casefold()), None)
                if allowed and match is None:
                    self.fail("parameter_value", {"field": field, "allowed": allowed})
                if match is not None:
                    settings[field] = match
            else:
                default = rule.get("default") or fallback
                settings[field] = default if default in allowed else (allowed[0] if allowed and field == "aspect_ratio" else "")
        duration = contract.get("duration_seconds") or parameters.get("duration_seconds", {})
        if "duration" not in settings:
            default = duration.get("default") or 5
            default = max(duration.get("minimum") or 1, default)
            settings["duration"] = min(duration.get("maximum") or default, default)
        minimum, maximum = duration.get("minimum"), duration.get("maximum")
        if (minimum is not None and settings["duration"] < minimum
                or maximum is not None and settings["duration"] > maximum):
            self.fail("parameter_value", {"field": "duration", **duration})
        audio_default = parameters.get("generate_audio", {}).get("default")
        if isinstance(audio_default, bool):
            settings.setdefault("generate_audio", audio_default)
        return settings

    @staticmethod
    def outputs(run):
        if run.status == "succeeded" and isinstance(run.result, dict):
            return run.result.get("videos") or run.result.get("urls") or (
                [run.result["url"]] if run.result.get("url") else []
            )
        return []

    def inspect_output(self, path):
        try:
            mime = mimetypes.guess_type(path.name)[0]
            with path.open("rb") as source:
                if not plausible_video(source.read(512), path.suffix.lower()):
                    self.fail("output_unavailable", status=404)
        except OSError:
            self.fail("output_unavailable", status=404)
        return {"mime": mime or "application/octet-stream"}, {"X-Content-Type-Options": "nosniff"}

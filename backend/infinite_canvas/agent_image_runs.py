"""Compile direct Agent image requests and inspect their managed outputs."""
from __future__ import annotations

from fastapi import HTTPException
from PIL import Image, UnidentifiedImageError
from pydantic import ValidationError

from .agent_media_runs import AgentMediaRuns
from .image_capabilities import AUTOMATIC_ASPECT_RATIO_TOLERANCE, normalize_image_aspect
from .image_originals import SVG_HEADERS, inspect_image


class AgentImageRuns(AgentMediaRuns):
    kind = "image"
    options = ("quality", "thinking_level", "background", "output_format", "output_compression",
               "frame_size", "frame_count", "frame_duration_ms", "svg", "n")

    @staticmethod
    def controls(capability):
        """Expose the direct Run controls separately from Canvas authoring fields."""
        rules = capability.get("parameters", {})
        modes = list(rules.get("background", {}).get("values", []))
        toggle = rules.get("transparent_png", {})
        if True in toggle.get("values", []) and "transparent" not in modes:
            modes.append("transparent")
        return {"background": modes, "auto_ratio_tolerance": AUTOMATIC_ASPECT_RATIO_TOLERANCE}

    def request(self, body):
        if set(body) - {"request_id", "prompt", "provider_id", "model", "images", "ratio", "resolution",
                        "transparent_png", *self.options}:
            self.fail("invalid_request")
        self.validate_identity(body)
        images = body.get("images", [])
        if not isinstance(images, list) or len(images) > 100:
            self.fail("invalid_refs")
        inputs = [self.input_reference(image, index) for index, image in enumerate(images, 1)]
        value = {**body, "images": inputs}
        if "transparent_png" in value:
            if not isinstance(value["transparent_png"], bool) or "background" in value:
                self.fail("invalid_request", {"field": "transparent_png"})
            if value.pop("transparent_png"):
                value["background"] = "transparent"
        for key in ("ratio", "resolution"):
            if key in value and value[key] is not None and (not isinstance(value[key], str) or not value[key].strip()):
                self.fail("invalid_request", {"field": key})
            value[key] = value.get(key)
        return value

    def capability(self, value):
        self.require_model(value)
        operation = "image.edit" if value["images"] else "image.generate"
        capability = self.api.capability(
            value["provider_id"], value["model"], operation,
            hints={**value, "image_count": len(value["images"])},
        )
        return operation, capability

    def references(self, actor, inputs):
        available = self.api.uploaded_media(actor["id"]) if inputs else {}
        # Only media explicitly imported by this Account may enter this flat
        # request. Canvas-only attachments need a Canvas authorization boundary.
        refs = []
        for item in inputs:
            media = available.get(item["media_id"])
            if not media or media.get("kind") != "image":
                self.fail("media_unavailable", {"index": item["index"]}, 404)
            path = self.api.available_media_path(media.get("url"))
            if path is None:
                self.fail("media_unavailable", {"index": item["index"]}, 404)
            try:
                if path.stat().st_size > self.api.max_upload_bytes:
                    self.fail("media_size_limit", {"index": item["index"]}, 413)
                with Image.open(path) as image:
                    width, height = image.size
                    image.load()
            except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
                self.fail("invalid_image", {"index": item["index"]})
            refs.append({**media, "name": item["name"] or media.get("name", ""),
                         "natural_w": width, "natural_h": height})
        return refs

    def parameter(self, capability, field, requested):
        definition = capability.get("parameters", {}).get(field)
        applicable = isinstance(definition, dict) and definition.get("values") != []
        if not applicable:
            if requested is not None:
                self.fail("parameter_not_applicable", {"field": field, "allowed": []})
            return None
        options = definition.get("values", [])
        if requested is None:
            default = definition.get("default")
            if default not in (None, ""):
                return default
            if definition.get("required"):
                self.fail("parameter_required", {"field": field, "allowed": options})
            return None
        for option in options:
            if isinstance(option, str) and option.casefold() == requested.casefold():
                return option
        if options:
            self.fail("parameter_value", {"field": field, "allowed": options})
        return requested

    def image_options(self, capability, value):
        # Resolve the provider-specific control only after the idempotency lookup.
        # Retries must keep the same request identity even if the catalog changes.
        options = {key: value[key] for key in self.options if key in value}
        rules = capability.get("parameters", {})
        for field in ("background", "thinking_level", "output_format"):
            if field not in options:
                continue
            if not isinstance(options[field], str) or not options[field].strip():
                self.fail("invalid_request", {"field": field})
            options[field] = options[field].strip().lower()
        if options.get("background") == "transparent":
            if "transparent" not in rules.get("background", {}).get("values", []):
                del options["background"]
                options["transparent_png"] = True
            # Models with a fixed PNG output do not accept a format selector.
            if "output_format" in rules:
                options["output_format"] = "png"
            else:
                options.pop("output_format", None)
        return options

    def _compile_single(self, actor, value):
        if len(value["prompt"]) > self.api.image_prompt_maximum:
            self.fail("prompt_too_long", {"maximum": self.api.image_prompt_maximum})
        operation, capability = self.capability(value)
        refs = self.references(actor, value["images"])
        animated = value.get("output_format") == "gif"
        if not animated and "frame_size" in value:
            self.fail("image_format_conflict")
        if not animated and len(refs) > 1 and (value["ratio"] is None or value["ratio"].casefold() == "auto"):
            self.fail("explicit_ratio_required")
        reference_aspect_ratio = ""
        if animated:
            if value["ratio"] or value["resolution"]:
                self.fail("image_format_conflict")
            ratio = None
        elif value["ratio"] is not None and value["ratio"].casefold() == "auto":
            if len(refs) != 1:
                self.fail("auto_ratio_requires_one_image")
            ratio, _ = normalize_image_aspect(refs[0]["natural_w"], refs[0]["natural_h"],
                capability.get("parameters", {}).get("aspect_ratio", {}).get("values", []),
                tolerance=AUTOMATIC_ASPECT_RATIO_TOLERANCE)
            if ratio is None:
                self.fail("auto_ratio_unavailable")
            reference_aspect_ratio = f'{refs[0]["natural_w"]}:{refs[0]["natural_h"]}'
        else:
            ratio = self.parameter(capability, "aspect_ratio", value["ratio"])
        resolution = None if animated else self.parameter(capability, "resolution_tier", value["resolution"])
        parameters = {"count": value.get("n", 1)} if "count" in capability.get("parameters", {}) else {}
        if ratio is not None:
            parameters["aspect_ratio"] = ratio
        if resolution is not None:
            parameters["resolution_tier"] = resolution
        report = self.api.catalog.validate(capability, input_counts={"text": 1, "image": len(refs)},
                    parameters=parameters, catalog_revision=capability.get("catalog_revision", ""))
        if not report["valid"]:
            self.fail("capability_validation_failed", {"errors": report["errors"]})
        command = {"prompt": value["prompt"], "provider_id": value["provider_id"], "model": value["model"],
            "ratio": ratio, "resolution": resolution, "reference_aspect_ratio": reference_aspect_ratio,
            "references": refs, "catalog_revision": capability["catalog_revision"]}
        command.update(self.image_options(capability, value))
        try:
            request = self.api.compile_image(command)
        except ValidationError:
            self.fail("capability_validation_failed")
        except HTTPException as error:
            details = error.detail if isinstance(error.detail, dict) else {}
            code = details.get("code", "capability_validation_failed")
            self.fail(code, {k: v for k, v in details.items() if k in {"field", "allowed", "errors"}}, error.status_code)
        return request, {"provider_id": value["provider_id"], "model": value["model"], "operation": operation,
            "settings": {"requested_ratio": value["ratio"], "ratio": ratio,
                "requested_resolution": value["resolution"], "resolution": resolution,
                **{key: request.settings[key] for key in (
                    "quality", "thinking_level", "background", "output_format", "output_compression", "frame_size", "frame_count", "frame_duration_ms", "svg_model"
                ) if key in request.settings},
                **({"background": "transparent"} if request.settings.get("transparent_png") else {})},
            "inputs": [{**item, "name": item["name"] or ref.get("name", "")} for item, ref in zip(value["images"], refs)]}

    @staticmethod
    def outputs(run):
        if run.status == "succeeded" and isinstance(run.result, dict):
            return run.result.get("images") or []
        return []

    def inspect_output(self, path):
        try:
            metadata = inspect_image(path.read_bytes(), inspect_alpha=True)
        except (OSError, ValueError, UnidentifiedImageError, Image.DecompressionBombError):
            self.fail("output_unavailable", status=404)
        return metadata, SVG_HEADERS if metadata["format"] == "svg" else None

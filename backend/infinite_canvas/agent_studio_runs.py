"""Headless repair and decomposition runs, using the shared Agent image queue."""
from __future__ import annotations

import base64
import io
import json

from fastapi import HTTPException
from fastapi.responses import FileResponse, Response
from pydantic import ValidationError

from .agent_image_runs import AgentImageRuns
from .agent_repair_selection import grid_image, preview_image, selection_mask
from .image_repair import (
    BINARY_MASK_SOURCE_MAX_PIXELS, ImageRepairError, binary_mask_request_size,
    open_binary_repair_inputs, open_media, repair_layers,
)
from .layered_psd import (
    LayeredPsdError, build_layer_run_psd, build_rgba_psd, full_canvas_psd_fits, layer_run_items,
)
from .media import finish_media_io
from .workspace_storage import WorkspaceStorageError


def _png(image):
    stream = io.BytesIO()
    image.save(stream, "PNG")
    return stream.getvalue()


def _preview(image):
    return {"preview_size": list(image.size),
            "image": {"mimeType": "image/png", "data": base64.b64encode(_png(image)).decode("ascii")}}


class _StudioRuns(AgentImageRuns):
    model_kind = "image"
    fields = {"model", "provider_id", "request_id", "prompt", "images"}

    def descriptor(self, run, index, role, filename, mime="image/png", **details):
        return {"download_url": f"/api/agent/v1/{self.kind}-runs/{run.id}/outputs/{index}",
                "name": filename, "role": role, "mime": mime, **details}

    async def download(self, actor, token, run_id, index):
        run = await self.query(actor, token, run_id)
        if run.status != "succeeded" or index < 0:
            self.fail("output_unavailable", status=404)
        try:
            return await finish_media_io(self.render, run, index)
        except (LayeredPsdError, ImageRepairError, OSError, MemoryError, OverflowError):
            self.fail("output_unavailable", status=404)

    @staticmethod
    def psd(content, name):
        return Response(content, media_type="image/vnd.adobe.photoshop", headers={
            "Content-Disposition": f'attachment; filename="{name}"',
            "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        })

    def request(self, body):
        if set(body) - self.fields:
            self.fail("invalid_request")
        value = {"prompt": "", **body}
        self.validate_identity(value, prompt_required=self.kind == "repair")
        if len(value["prompt"]) > self.api.image_prompt_maximum:
            self.fail("prompt_too_long", {"maximum": self.api.image_prompt_maximum})
        images = value.get("images")
        if not isinstance(images, list) or not 1 <= len(images) <= (1 if self.kind == "layer" else 100):
            self.fail("invalid_refs")
        value["images"] = [self.input_reference(ref, i) for i, ref in enumerate(images, 1)]
        if type(value.get(self.export_option, False)) is not bool:
            self.fail("invalid_request", {"field": self.export_option})
        return value

    def _compile_single(self, actor, value):
        self.require_model(value)
        cap = self.api.capability(value["provider_id"], value["model"], self.operation)
        if cap.get("support_state") != "supported":
            self.fail("model_unavailable")
        intent, settings = self.options_for(value, cap)
        settings[self.export_option] = value.get(self.export_option, False)
        try:
            compile_run = getattr(self.api, f"compile_{self.kind}")
            request = compile_run({**intent, "provider_id": value["provider_id"], "model": value["model"],
                                   "prompt": value["prompt"], "catalog_revision": cap["catalog_revision"]})
        except ValidationError:
            self.fail("capability_validation_failed")
        except HTTPException as error:
            details = error.detail if isinstance(error.detail, dict) else {}
            self.fail(details.get("code", "capability_validation_failed"),
                      {k: v for k, v in details.items() if k in {"field", "allowed", "maximum", "minimum"}},
                      error.status_code)
        return request, {"provider_id": value["provider_id"], "model": value["model"],
                         "operation": self.operation, "settings": settings, "inputs": value["images"]}


class AgentRepairRuns(_StudioRuns):
    kind = "repair"
    operation = "image.edit"
    export_option = "psd"
    fields = _StudioRuns.fields | {"shapes", "expand", "mask", "n", "psd"}

    def request(self, body):
        value = super().request(body)
        shapes, expand = value.get("shapes", []), value.get("expand", 0)
        if (not isinstance(shapes, list) or bool(shapes) == ("mask" in value)
                or type(expand) is not int or expand < 0 or "mask" in value and expand):
            self.fail("invalid_repair_selection")
        if "mask" in value:
            value["mask"] = self.input_reference(value["mask"], len(value["images"]) + 1)
        if type(value.get("n", 1)) is not int or not 1 <= value.get("n", 1) <= 8:
            self.fail("invalid_repair_count")
        return value

    def grid(self, actor, body):
        if set(body) - {"image", "crop"}:
            self.fail("invalid_request")
        ref, = self.references(actor, [self.input_reference(body.get("image"), 1)])
        try:
            source = open_media(ref, self.api.available_media_path,
                                max_pixels=BINARY_MASK_SOURCE_MAX_PIXELS, single_frame=True)
            return {"original_size": list(source.size), **_preview(grid_image(source, body.get("crop")))}
        except ImageRepairError as error:
            self.fail(str(error))

    def preview(self, actor, body):
        render = body.pop("preview_mask", False)
        if type(render) is not bool:
            self.fail("invalid_request")
        value = self.request({"request_id": "preview", **body})
        request, metadata = self.compile(actor, value)
        response = {"status": "validated", **metadata}
        if render:
            recipe = request.settings["local_repair"]
            try:
                image, mask = open_binary_repair_inputs(recipe["source"], recipe["mask"], self.api.available_media_path)
                response.update(_preview(preview_image(image, mask)))
            except ImageRepairError as error:
                self.fail(str(error))
        return response

    def compile(self, actor, value):
        # Resolve inputs once, after the idempotency lookup and before trying providers.
        inputs = value["images"] + ([value["mask"]] if "mask" in value else [])
        base, *extra = self.references(actor, inputs)
        if value.get("psd") and not full_canvas_psd_fits(base["natural_w"], base["natural_h"], 2):
            self.fail("repair_psd_size")
        mask, settings = self._prepare_mask(value, base, extra.pop() if "mask" in value else None)
        refs = [{**base, "role": "base_image"}, {**mask, "role": "mask"}, *extra]
        return super().compile(actor, {**value, "references": refs, "settings": settings, "images": inputs})

    def _prepare_mask(self, value, base, mask):
        # Release full-resolution pixels before the native compiler validates candidates.
        try:
            if mask is not None:
                source, _ = open_binary_repair_inputs(base, mask, self.api.available_media_path)
            else:
                source = open_media(base, self.api.available_media_path,
                                    max_pixels=BINARY_MASK_SOURCE_MAX_PIXELS, single_frame=True)
                if source.getchannel("A").getextrema()[0] != 255:
                    self.fail("repair_base_opaque")
                selection = selection_mask(source.size, value["shapes"], value.get("expand", 0))
                mask = self.api.media().import_bytes(_png(selection), name="selection.png", content_type="image/png").public()
            settings = {"original_size": list(source.size), "request_size": list(binary_mask_request_size(source.size)),
                        "n": value.get("n", 1), "binary_mask": True}
        except ImageRepairError as error:
            self.fail(str(error))
        except WorkspaceStorageError:
            self.fail("media_unavailable")
        return mask, settings

    def options_for(self, value, cap):
        if not cap.get("supports_binary_mask"):
            self.fail("repair_model_unavailable")
        maximum = cap.get("parameters", {}).get("count", {}).get("maximum", 1)
        if value.get("n", 1) > maximum:
            self.fail("invalid_repair_count", {"maximum": maximum})
        return {"n": value.get("n", 1), "references": value["references"]}, dict(value["settings"])

    def _describe_outputs(self, run):
        composites = super()._describe_outputs(run)
        outputs = [{**item, "role": "composite"} for item in composites]
        for i, item in enumerate(composites):
            outputs.append(self.descriptor(run, len(outputs), "psd", f"repair-{run.id}-{i + 1}.psd",
                                           "image/vnd.adobe.photoshop", width=item["width"], height=item["height"]))
        return outputs

    def render(self, run, index):
        count = len(self.outputs(run))
        if index < count:
            path, metadata, headers = self._output(run, index)
            return FileResponse(path, filename=path.name, media_type=metadata["mime"], headers=headers)
        ordinal = index - count
        items = run.result.get("image_items", [])
        if ordinal >= count or ordinal >= len(items):
            self.fail("output_unavailable", status=404)
        saved = items[ordinal].get("local_repair")
        if not saved:
            self.fail("output_unavailable", status=404)
        if not full_canvas_psd_fits(saved["width"], saved["height"], 2):
            self.fail("repair_psd_size")
        recipe, source, patch, bounds = repair_layers(saved, self.api.available_media_path)
        exported = build_rgba_psd(recipe["width"], recipe["height"], [
            {"name": "Original", "image": source, "bounds": (0, 0, *source.size)},
            {"name": "Repair", "image": patch, "bounds": bounds},
        ])
        return self.psd(exported.content, f"repair-{run.id}-{ordinal + 1}.psd")


class AgentLayerRuns(_StudioRuns):
    kind = "layer"
    operation = "image.layer_decomposition"
    export_option = "save_layers"
    fields = _StudioRuns.fields | {"resolution", "thinking_level", "save_layers"}

    def request(self, body):
        value = super().request(body)
        for field in ("resolution", "thinking_level"):
            if field in value and (not isinstance(value[field], str) or not value[field].strip()):
                self.fail("invalid_request", {"field": field})
        return value

    def compile(self, actor, value):
        refs = self.references(actor, value["images"])
        return super().compile(actor, {**value, "references": refs})

    def options_for(self, value, cap):
        mode = cap["media_contract"]["layer_decomposition_mode"]
        if mode == "prompt" and not value["prompt"].strip():
            self.fail("prompt_required")
        resolution = self.parameter(cap, "resolution_tier", value.get("resolution"))
        thinking = self.parameter(cap, "thinking_level", value.get("thinking_level"))
        settings = {"layer_decomposition_mode": mode, "resolution": resolution,
                    "requested_resolution": value.get("resolution")}
        if thinking:
            settings["thinking_level"] = thinking
        return {"references": value["references"], "resolution": resolution, "thinking_level": thinking}, settings

    def _artifacts(self, run):
        try:
            items = layer_run_items(run.result)
        except LayeredPsdError:
            self.fail("output_unavailable", status=404)
        manifest = run.result["manifest"]
        width, height = manifest["canvas_width"], manifest["canvas_height"]
        stem = f"layers-{run.id}"
        outputs = [self.descriptor(run, 0, "psd", stem + ".psd", "image/vnd.adobe.photoshop",
                                   width=width, height=height)]
        files = []
        entries = []
        for ordinal, item in enumerate(items):
            media = item["media"]
            path = self.api.available_media_path(media.get("url"))
            if path is None:
                self.fail("output_unavailable", status=404)
            files.append(path)
            name = f"{stem}-base.png" if ordinal == 0 else f"{stem}-{ordinal:02d}.png"
            size = {"width": media.get("pixel_width", width), "height": media.get("pixel_height", height)}
            outputs.append(self.descriptor(run, len(outputs), item["role"], name, **size))
            entries.append({"file": name, "name": item["name"], "z_index": item["z_index"],
                            "bbox": item["absolute_bbox"], **size})
        outputs.append(self.descriptor(run, len(outputs), "manifest", stem + ".json", "application/json"))
        # The private manifest includes storage URLs and provider metadata.
        public = {"manifest_version": manifest["manifest_version"], "canvas_width": width,
                  "canvas_height": height, "base": entries[0], "layers": entries[1:]}
        return outputs, files, public

    def _describe_outputs(self, run):
        return self._artifacts(run)[0]

    def render(self, run, index):
        outputs, files, manifest = self._artifacts(run)
        if index >= len(outputs):
            self.fail("output_unavailable", status=404)
        output = outputs[index]
        if output["role"] == "psd":
            exported = build_layer_run_psd(run.result, resolve_media=self.api.available_media_path)
            return self.psd(exported.content, output["name"])
        if output["role"] == "manifest":
            return Response(json.dumps(manifest, ensure_ascii=False, indent=2), media_type=output["mime"],
                            headers={"Cache-Control": "no-store"})
        return FileResponse(files[index - 1], filename=output["name"], media_type=output["mime"])

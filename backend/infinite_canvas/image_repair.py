"""Local repair geometry and compositing in original-image pixels.

The source and generated patch remain immutable Managed Media. A recipe is
stored on the resulting image, so a later adjustment never resamples a prior
composite. Feathering affects alpha only, using the same soft edge brush
as the browser preview.
"""
from __future__ import annotations

import copy
import math
from collections.abc import Mapping
from typing import Any, Callable

from PIL import Image, ImageChops, ImageOps

def require_matching_aspect(size, target):
    """Allow at most one output pixel of aspect-ratio rounding, never a cover crop."""
    w, h = size
    tw, th = target
    if abs(w * th - h * tw) > max(tw, th):
        raise ImageRepairError("repair_aspect_mismatch")


MAX_DIMENSION = 30000
MAX_PIXELS = 40_000_000
BINARY_MASK_VERSION = 3
BINARY_MASK_MIN_PIXELS = 250_000
BINARY_MASK_MAX_PIXELS = 4_194_304
BINARY_MASK_SOURCE_MAX_PIXELS = 8192 ** 2


class ImageRepairError(ValueError):
    pass


def _number(value: Any, minimum: float, maximum: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ImageRepairError("repair_invalid")
    if not math.isfinite(value) or not minimum <= value <= maximum:
        raise ImageRepairError("repair_invalid")
    return float(value)


def _media(value: Any) -> dict:
    if not isinstance(value, Mapping):
        raise ImageRepairError("repair_media_missing")
    url = str(value.get("url") or "")
    if not url.startswith(("/assets/", "/api/storage-files/")):
        raise ImageRepairError("repair_media_missing")
    return {key: value[key] for key in ("url", "media_id", "output_media_id", "name", "natural_w", "natural_h") if key in value}


def validate_recipe(value: Any, *, require_patch: bool = True) -> dict:
    if not isinstance(value, Mapping) or value.get("version") not in (1, 2, BINARY_MASK_VERSION):
        raise ImageRepairError("repair_invalid")
    width = int(_number(value.get("width"), 1, MAX_DIMENSION))
    height = int(_number(value.get("height"), 1, MAX_DIMENSION))
    binary = value["version"] == BINARY_MASK_VERSION
    if width * height > (BINARY_MASK_SOURCE_MAX_PIXELS if binary else MAX_PIXELS):
        raise ImageRepairError("repair_too_large")
    result = {"version": value["version"], "width": width, "height": height, "source": _media(value.get("source"))}
    if binary:
        if set(value) - {"version", "width", "height", "source", "mask", "patch"} or (not require_patch and "patch" in value):
            raise ImageRepairError("repair_invalid")
        result["mask"] = _media(value.get("mask"))
        if require_patch:
            result["patch"] = _media(value.get("patch"))
        return result
    for name in ("crop", "transform"):
        box = value.get(name)
        if not isinstance(box, Mapping):
            raise ImageRepairError("repair_invalid")
        box = {
            "x": round(_number(box.get("x"), -MAX_DIMENSION, MAX_DIMENSION)),
            "y": round(_number(box.get("y"), -MAX_DIMENSION, MAX_DIMENSION)),
            "width": max(1, round(_number(box.get("width"), 1, MAX_DIMENSION))),
            "height": max(1, round(_number(box.get("height"), 1, MAX_DIMENSION))),
        }
        if box["width"] * box["height"] > MAX_PIXELS:
            raise ImageRepairError("repair_too_large")
        if box["x"] >= width or box["y"] >= height or box["x"] + box["width"] <= 0 or box["y"] + box["height"] <= 0:
            raise ImageRepairError("repair_invalid")
        result[name] = box
    limit = min(result["transform"]["width"], result["transform"]["height"])
    result["feather"] = _number(value.get("feather", 0), 0, limit if result["version"] == 2 else limit / 2)
    if "preserve_geometry" in value:
        if not isinstance(value["preserve_geometry"], bool):
            raise ImageRepairError("repair_invalid")
        result["preserve_geometry"] = value["preserve_geometry"]
    if require_patch:
        result["patch"] = _media(value.get("patch"))
    return result


def open_media(media: dict, resolve_media: Callable, *, max_pixels: int = MAX_PIXELS, single_frame=False) -> Image.Image:
    try:
        path = resolve_media(media["url"])
        if not path:
            raise ImageRepairError("repair_media_missing")
        with Image.open(path) as image:
            if image.width * image.height > max_pixels or max(image.size) > MAX_DIMENSION:
                raise ImageRepairError("repair_too_large")
            if single_frame and getattr(image, "is_animated", False):
                raise ImageRepairError("repair_invalid")
            return ImageOps.exif_transpose(image).convert("RGBA")
    except ImageRepairError:
        raise
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise ImageRepairError("repair_media_missing") from exc


def _pixel_limited_mask_size(size: tuple[int, int]) -> tuple[int, int]:
    width, height = size
    if max(width, height) > 8 * min(width, height):
        raise ImageRepairError("repair_aspect_mismatch")
    pixels = width * height
    if pixels < BINARY_MASK_MIN_PIXELS:
        scale = math.sqrt(BINARY_MASK_MIN_PIXELS / pixels)
        return math.ceil(width * scale), math.ceil(height * scale)
    if pixels > BINARY_MASK_MAX_PIXELS:
        scale = math.sqrt(BINARY_MASK_MAX_PIXELS / pixels)
        width, height = math.floor(width * scale), math.floor(height * scale)
        return min(width, 8 * height), min(height, 8 * width)
    return size


def binary_mask_request_size(size: tuple[int, int]) -> tuple[int, int]:
    width, height = _pixel_limited_mask_size(size)
    # Area alone is too permissive near 2K. Gemini rejected 1533x2735
    # and suggested 1504x2683. Budget partial 32px blocks conservatively,
    # then fit the original aspect inside the smaller box without cropping.
    step = 32
    if math.ceil(width / step) * math.ceil(height / step) * step**2 <= BINARY_MASK_MAX_PIXELS:
        return width, height
    bound_w, bound_h = width // step * step, height // step * step
    source_w, source_h = size
    return min(bound_w, bound_h * source_w // source_h), min(bound_h, bound_w * source_h // source_w)


def open_binary_mask(media: dict, resolve_media: Callable, size: tuple[int, int]) -> Image.Image:
    path = resolve_media(_media(media)["url"])
    if not path:
        raise ImageRepairError("repair_media_missing")
    try:
        with Image.open(path) as encoded:
            if encoded.format != "PNG" or getattr(encoded, "is_animated", False):
                raise ImageRepairError("repair_mask_binary")
            oriented_size = encoded.size[::-1] if encoded.getexif().get(274) in (5, 6, 7, 8) else encoded.size
            if oriented_size != size:
                raise ImageRepairError("repair_mask_dimensions")
            if encoded.mode not in {"1", "L", "LA", "P", "RGB", "RGBA"}:
                raise ImageRepairError("repair_mask_binary")
            oriented = ImageOps.exif_transpose(encoded)
            if oriented.mode in {"1", "L"} and "transparency" not in oriented.info:
                mask = oriented.convert("L")
            else:
                red, green, blue, alpha = oriented.convert("RGBA").split()
                if alpha.getextrema()[0] != 255 or any(
                    ImageChops.difference(red, channel).getbbox() for channel in (green, blue)
                ):
                    raise ImageRepairError("repair_mask_binary")
                mask = red
            histogram = mask.histogram()
            if any(histogram[1:255]):
                raise ImageRepairError("repair_mask_binary")
            if not histogram[255]:
                raise ImageRepairError("repair_mask_empty")
            return mask
    except ImageRepairError:
        raise
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise ImageRepairError("repair_mask_binary") from exc


def open_binary_repair_inputs(base: dict, mask: dict, resolve_media: Callable) -> tuple[Image.Image, Image.Image]:
    source = open_media(_media(base), resolve_media, max_pixels=BINARY_MASK_SOURCE_MAX_PIXELS, single_frame=True)
    binary_mask_request_size(source.size)
    if source.getchannel("A").getextrema()[0] != 255:
        raise ImageRepairError("repair_base_opaque")
    return source, open_binary_mask(mask, resolve_media, source.size)


def prepare_binary_mask_inputs(base: dict, mask: dict, resolve_media: Callable) -> tuple[Image.Image, Image.Image]:
    source, selection = open_binary_repair_inputs(base, mask, resolve_media)
    size = binary_mask_request_size(source.size)
    source = source.convert("RGB")
    if source.size == size:
        return source, selection
    resized_mask = selection.resize(size, Image.Resampling.NEAREST)
    if resized_mask.getbbox() is None:
        # A sparse stroke can fall between sample points when reducing the mask.
        resized_mask = selection.resize(size, Image.Resampling.BOX).point([0, *([255] * 255)])
    return source.resize(size, Image.Resampling.LANCZOS), resized_mask


def binary_repair_prompt(prompt: str) -> str:
    return (
        f"{prompt.strip()}\n\n"
        "Render the requested edit within the white mask. Match nearby materials, "
        "light direction and perspective. Add natural contact shadows within the selected area where appropriate."
    )


def feather_alpha(image: Image.Image, feather: float, *, version: int = 2) -> Image.Image:
    if feather <= 0:
        return image
    width, height = image.size
    def ramp(length):
        values = []
        for i in range(length):
            distance = min(i + .5, length - i - .5)
            t = min(1, distance / feather if version == 1 else 2 * distance / feather)
            alpha = t if version == 1 else t * t * (3 - 2 * t)
            values.append(int(alpha * 255 + .5))
        return bytes(values)
    horizontal = Image.frombytes("L", (width, 1), ramp(width)).resize((width, height))
    vertical = Image.frombytes("L", (1, height), ramp(height)).resize((width, height))
    edge = (ImageChops.darker if version == 1 else ImageChops.multiply)(horizontal, vertical)
    image.putalpha(ImageChops.multiply(image.getchannel("A"), edge))
    return image


def repair_layers(value: Any, resolve_media: Callable) -> tuple[dict, Image.Image, Image.Image, tuple[int, int, int, int]]:
    recipe = validate_recipe(value)
    if recipe["version"] == BINARY_MASK_VERSION:
        source, mask = open_binary_repair_inputs(recipe["source"], recipe["mask"], resolve_media)
        if source.size != (recipe["width"], recipe["height"]):
            raise ImageRepairError("repair_source_changed")
        patch = open_media(recipe["patch"], resolve_media, single_frame=True)
        # Saved v3 repairs may still contain a patch from the old area-only fit.
        if patch.size not in (binary_mask_request_size(source.size), _pixel_limited_mask_size(source.size)):
            raise ImageRepairError("repair_result_dimensions")
        if patch.size != source.size:
            patch = patch.resize(source.size, Image.Resampling.LANCZOS)
        patch.putalpha(ImageChops.multiply(patch.getchannel("A"), mask))
        return recipe, source, patch, (0, 0, *source.size)
    source = open_media(recipe["source"], resolve_media)
    if source.size != (recipe["width"], recipe["height"]):
        raise ImageRepairError("repair_source_changed")
    box = recipe["transform"]
    patch = open_media(recipe["patch"], resolve_media)
    if recipe.get("preserve_geometry"):
        crop = recipe["crop"]
        require_matching_aspect(patch.size, (crop["width"], crop["height"]))
        require_matching_aspect((box["width"], box["height"]), (crop["width"], crop["height"]))
        patch = patch.resize((box["width"], box["height"]), Image.Resampling.LANCZOS)
    else:
        # Existing saved repairs retain their original interpretation.
        patch = ImageOps.fit(patch, (box["width"], box["height"]), method=Image.Resampling.LANCZOS)
    patch = feather_alpha(patch, recipe["feather"], version=recipe["version"])
    left, top = max(0, box["x"]), max(0, box["y"])
    right, bottom = min(source.width, box["x"] + box["width"]), min(source.height, box["y"] + box["height"])
    patch = patch.crop((left - box["x"], top - box["y"], right - box["x"], bottom - box["y"]))
    return recipe, source, patch, (left, top, right, bottom)


def compose_repair(value: Any, resolve_media: Callable) -> tuple[Image.Image, dict]:
    recipe, source, patch, bounds = repair_layers(value, resolve_media)
    source.alpha_composite(patch, bounds[:2])
    return source, copy.deepcopy(recipe)

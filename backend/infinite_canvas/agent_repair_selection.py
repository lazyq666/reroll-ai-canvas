"""Render Agent repair selections in the oriented source image's coordinates."""
from __future__ import annotations

import math

from PIL import Image, ImageChops, ImageDraw, ImageFont

from .image_repair import ImageRepairError, MAX_DIMENSION


def _coordinates(values, *, polygon=False):
    if not isinstance(values, list):
        raise ImageRepairError("invalid_repair_selection")
    count = len(values)
    valid_count = (6 <= count <= 1024 and count % 2 == 0) if polygon else count == 4
    if not valid_count or any(type(v) not in (int, float) or not 0 <= v <= MAX_DIMENSION for v in values):
        raise ImageRepairError("invalid_repair_selection")
    return values


def _box(values, size):
    x1, y1, x2, y2 = _coordinates(values)
    if not (x1 < x2 <= 1000 and y1 < y2 <= 1000):
        raise ImageRepairError("invalid_repair_selection")
    w, h = size
    return (math.floor(x1 * w / 1000), math.floor(y1 * h / 1000),
            math.ceil(x2 * w / 1000), math.ceil(y2 * h / 1000))


def _expand(mask, radius):
    # Separable square dilation. Each shift overlaps the last filled interval,
    # so large margins need only logarithmically many passes and never wrap.
    for axis in (0, 1):
        filled = 0
        while filled < radius:
            step = min(filled * 2 + 1, radius - filled)
            combined = mask
            for offset in (-step, step):
                shifted = Image.new("L", mask.size)
                shifted.paste(mask, (offset, 0) if axis == 0 else (0, offset))
                combined = ImageChops.lighter(combined, shifted)
            mask = combined
            filled += step
    return mask


def selection_mask(size, shapes, expand=0):
    """Return a strict, non-antialiased black and white union of the shapes."""
    width, height = size
    if (not isinstance(shapes, list) or not 1 <= len(shapes) <= 64
            or type(expand) is not int or not 0 <= expand <= max(size)):
        raise ImageRepairError("invalid_repair_selection")
    mask = Image.new("L", size)
    draw = ImageDraw.Draw(mask)
    for shape in shapes:
        if not isinstance(shape, dict) or set(shape) - {"type", "coords", "unit"}:
            raise ImageRepairError("invalid_repair_selection")
        kind = shape.get("type")
        values = _coordinates(shape.get("coords"), polygon=kind == "polygon")
        if kind == "polygon":
            unit = shape.get("unit", "norm")
            if unit not in ("px", "norm"):
                raise ImageRepairError("invalid_repair_selection")
            points = []
            for x, y in zip(values[::2], values[1::2]):
                if unit == "norm":
                    x, y = x * width / 1000, y * height / 1000
                if x > width or y > height:
                    raise ImageRepairError("invalid_repair_selection")
                points.append((min(int(x), width - 1), min(int(y), height - 1)))
            area = sum(x * b - y * a for (x, y), (a, b) in zip(points, points[1:] + points[:1]))
            if not area:
                raise ImageRepairError("invalid_repair_selection")
            draw.polygon(points, fill=255)
            continue
        if "unit" in shape:
            raise ImageRepairError("invalid_repair_selection")
        if kind == "box":
            left, top, right, bottom = _box(values, size)
            draw.rectangle((left, top, right - 1, bottom - 1), fill=255)
        elif kind == "rect":
            x, y, w, h = values
            if not w or not h or x + w > width or y + h > height:
                raise ImageRepairError("invalid_repair_selection")
            draw.rectangle((int(x), int(y), math.ceil(x + w) - 1, math.ceil(y + h) - 1), fill=255)
        elif kind == "ellipse":
            cx, cy, rx, ry = values
            if cx >= width or cy >= height or not 0 < rx <= width or not 0 < ry <= height:
                raise ImageRepairError("invalid_repair_selection")
            draw.ellipse((cx - rx, cy - ry, cx + rx, cy + ry), fill=255)
        else:
            raise ImageRepairError("invalid_repair_selection")
    if not mask.getbbox():
        raise ImageRepairError("repair_mask_empty")
    return _expand(mask, expand)


def preview_image(source, mask):
    preview = source.convert("RGB")
    preview.paste((255, 0, 0), mask=mask.point([0] * 255 + [112]))
    preview.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    return preview


def _ticks(start, end, full, length):
    """Choose round labels in source coordinates, even for an off-center crop."""
    first = start * 1000 / full
    span = (end - start) * 1000 / full
    target = span / max(1, min(10, length // 100))
    power = 10 ** math.floor(math.log10(target))
    step = min((power * factor for factor in (1, 2, 2.5, 5, 10)), key=lambda n: abs(n - target))
    low = math.ceil(first / step - 1e-9)
    high = math.floor((first + span) / step + 1e-9)
    if length < 80 or low > high:
        yield length // 2, f"{first + span / 2:.3f}".rstrip("0").rstrip(".")
        return
    for index in range(low, high + 1):
        mark = index * step
        pos = round((mark - first) * (length - 1) / span)
        yield pos, f"{mark:.3f}".rstrip("0").rstrip(".")


def grid_image(source, crop=None):
    """Zoom into a box while keeping labels in full-image coordinates."""
    left, top, right, bottom = _box(crop, source.size) if crop is not None else (0, 0, *source.size)
    view = source.crop((left, top, right, bottom)).convert("RGB")
    scale = 1600 / max(view.size)
    view = view.resize(tuple(max(1, round(length * scale)) for length in view.size), Image.Resampling.LANCZOS)
    # Leave the edges of the image visible, including targets near a corner.
    x0, y0 = 76, 36
    x1, y1 = x0 + view.width - 1, y0 + view.height - 1
    frame = Image.new("RGB", (x0 + view.width + 36, y0 + view.height + 18), "#0d1a2b")
    frame.paste(view, (x0, y0))
    draw = ImageDraw.Draw(frame, "RGBA")
    font = ImageFont.load_default(size=17)
    for vertical, start, end, full, length in (
        (True, left, right, source.width, view.width),
        (False, top, bottom, source.height, view.height),
    ):
        for pos, label in _ticks(start, end, full, length):
            if vertical:
                line = (x0 + pos, y0 - 5, x0 + pos, y1)
                draw.text((x0 + pos, 15), label, font=font, anchor="mm", fill="white")
            else:
                line = (x0 - 5, y0 + pos, x1, y0 + pos)
                draw.text((x0 - 12, y0 + pos), label, font=font, anchor="rm", fill="white")
            draw.line(line, fill=(0, 0, 0, 145), width=3)
            draw.line(line, fill=(100, 245, 255, 235))
    return frame

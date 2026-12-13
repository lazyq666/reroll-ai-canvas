"""Account-scoped, read-only search over persisted Canvas history."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Literal
from urllib.parse import quote, unquote, urlencode, urlsplit, urlunsplit

from fastapi import Depends, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from .agent_inputs import IMAGE_PARAMS, IMAGE_RATIOS, VIDEO_PARAMS, display_media, draft_prompt, fingerprint, task_state
from .canvas_store import CORPUS_MEDIA_URL_FIELDS, CORPUS_NODE_REFERENCE_FIELDS, corpus_media_urls, corpus_source_canvas_ids


CORPUS_MEDIA_PREFIX = "corpus_"
AGENT_CORPUS_PATH = "/api/agent/v1/corpus/search"
BROWSER_CORPUS_PATH = "/api/corpus/search"
NO_STORE = {"Cache-Control": "private, no-store"}
MEDIA_KINDS = {"image", "video", "text", "audio"}
RESULT_KINDS = {"solutions": "solution", "prompts": "prompt", "assets": "asset", "media": "asset"}
STATUS_NAMES = {
    "success": "succeeded", "successful": "succeeded", "completed": "succeeded",
    "done": "succeeded", "failure": "failed", "error": "failed", "canceled": "cancelled",
}


@dataclass(frozen=True)
class CorpusQuery:
    q: str = ""
    kind: str = "all"
    media_kind: str = "all"
    model: str = ""
    canvas_id: str = ""
    succeeded_only: bool = False
    limit: int = 30
    offset: int = 0


def _text(*values):
    return next((value for value in values if isinstance(value, str) and value.strip()), "")


def _fields(value):
    return value if isinstance(value, dict) else {}


def _items(value):
    return value if isinstance(value, list) else []


def _timestamp(*values):
    for value in values:
        try:
            if int(value) > 0:
                return int(value)
        except (ValueError, TypeError, OverflowError):
            continue
    return 0


def _normalized(text):
    return " ".join(unicodedata.normalize("NFKC", text).casefold().split())


def _status(value):
    value = _normalized(_text(value))
    return STATUS_NAMES.get(value, value)


def _asset_url(value):
    """Accept stored media URLs, never arbitrary internal routes or file paths."""
    if not isinstance(value, str) or not value or re.search(r"[\x00-\x20\x7f\\]", value):
        return ""
    try:
        url = urlsplit(value)
        if url.scheme in ("https", "http") and url.hostname and not (url.username or url.password):
            return urlunsplit(url._replace(fragment=""))
    except ValueError:
        return ""
    if url.netloc or url.scheme or not url.path.startswith((
        "/assets/", "/api/storage-files/generated/", "/api/storage-files/upload/", "/api/storage-files/local/",
        "/api/prompt-libraries/covers/",
    )):
        return ""
    path = unquote(url.path)
    if any(part in ("", ".", "..") for part in path[1:].split("/")) or re.search(r"[\x00-\x1f\x7f\\]", path):
        return ""
    return quote(path, safe="/")


def _asset_key(url):
    parsed = urlsplit(url)
    path = unquote(parsed.path)
    if not parsed.netloc and path.startswith("/api/storage-files/"):
        kind, _, relative = path.removeprefix("/api/storage-files/").partition("/")
        directory = {"generated": "output", "upload": "input", "local": "uploads"}[kind]
        path = f"/assets/{directory}/{relative}"
    return urlunsplit((parsed.scheme, parsed.netloc.lower(), path, "", ""))


def _thumbnail(url, kind):
    if not url or kind not in {"image", "video"}:
        return ""
    if url.startswith(("/assets/", "/api/storage-files/")) and PurePosixPath(url).suffix.lower() in {
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".bmp", ".tif", ".tiff",
        ".mp4", ".webm", ".mov", ".m4v", ".avi", ".mkv",
    }:
        return "/api/media-preview?" + urlencode({"w": 320, "url": url})
    return url if kind == "image" else ""


def _settings(node, log, media_kind):
    snapshot = _fields(node.get("generationInputSnapshot"))
    stored = _fields(node.get("runSettings")) or _fields(snapshot.get("settings"))
    request = _fields(log.get("request"))
    mapping = VIDEO_PARAMS if media_kind == "video" else IMAGE_PARAMS if media_kind == "image" else {}
    allowed = set(mapping.values()) | {
        "engine", "apiKind", "model", "provider_id", "videoProvider", "videoModel",
        "customRatio", "pixelWidth", "pixelHeight", "videoSeed", "videoUseFrameRoles",
    }
    run_settings = {
        key: value for key, value in stored.items()
        if key in allowed and isinstance(value, (str, int, float, bool))
    }
    params = {
        name: run_settings[key] for name, key in mapping.items()
        if key in run_settings and run_settings[key] != ""
    }
    # Logs can outlive their original node. The saved request owns that run's values.
    aliases = {"n": "count", "duration": "duration_seconds", "size": "custom_size", "ratio": "aspect_ratio"}
    recipe_fields = set(mapping) | {"seed"}
    for key, value in request.items():
        name = aliases.get(key, key)
        if name in recipe_fields and isinstance(value, (str, int, float, bool)) and value != "":
            if key == "size" and {"aspect_ratio", "resolution_tier"} <= params.keys():
                continue
            params[name] = value
    if media_kind == "video" and "videoSeed" in run_settings:
        params.setdefault("seed", run_settings["videoSeed"])
    if media_kind == "image":
        ratio = params.get("aspect_ratio")
        if isinstance(ratio, str):
            params["aspect_ratio"] = _text(run_settings.get("customRatio"), ratio) if ratio == "custom" else IMAGE_RATIOS.get(ratio, ratio)
        if "resolution_tier" in params:
            params["resolution_tier"] = str(params["resolution_tier"]).upper()
        width, height = run_settings.get("pixelWidth"), run_settings.get("pixelHeight")
        if width and height:
            params.setdefault("custom_size", f"{width}x{height}")
    if params.get("custom_size"):
        params.pop("aspect_ratio", None)
        params.pop("resolution_tier", None)
    provider_key, model_key = ("videoProvider", "videoModel") if media_kind == "video" else ("provider_id", "model")
    provider = _text(request.get("provider_id"), request.get("provider"), run_settings.get(provider_key), run_settings.get("provider_id"))
    model = _text(request.get("model"), run_settings.get(model_key), run_settings.get("model"), log.get("model"))
    return run_settings, {"kind": media_kind, "model": {"provider_id": provider, "model": model}, "params": params}


class CanvasCorpus:
    def __init__(self, read_corpus):
        self.read_corpus = read_corpus

    def search(self, actor, query: CorpusQuery):
        results = []
        wanted_kind = RESULT_KINDS.get(query.kind)
        wanted_model = _normalized(query.model)
        keywords = _normalized(query.q)
        for item in self._entries(actor, query.canvas_id):
            if wanted_kind and item["kind"] != wanted_kind:
                continue
            if query.media_kind != "all" and query.media_kind not in item["media_kinds"]:
                continue
            if wanted_model and wanted_model not in _normalized(item["model"]):
                continue
            if query.succeeded_only and item["status"] != "succeeded":
                continue
            score = self._relevance(item, keywords)
            if score is not None:
                results.append((score, item))
        results.sort(key=lambda row: (row[0], row[1]["created_at"], row[1]["id"]), reverse=True)
        limit = max(1, min(100, query.limit))
        offset = max(0, query.offset)
        end = offset + limit
        return {
            "items": [item for _, item in results[offset:end]],
            "total": len(results),
            "limit": limit,
            "offset": offset,
            "next_offset": end if len(results) > end else None,
        }

    def detail(self, actor, item_id, canvas_id=""):
        return next((item for item in self._entries(actor, canvas_id) if item["id"] == item_id), None)

    def media(self, actor, media_id, canvas_id=""):
        return next((
            item["media"] for item in self._entries(actor, canvas_id)
            if item["kind"] == "asset" and item["media"]["media_id"] == media_id
        ), None)

    @staticmethod
    def _relevance(item, query):
        if not query:
            return 0
        fields = [
            (item["title"], 12), (item["node_title"], 10), (item["model"], 8),
            (item["canvas_title"], 6), (item["prompt"], 5),
            (item.get("model_prompt", ""), 4), (item.get("draft_prompt", ""), 4),
            (item.get("negative_prompt", ""), 3), (item.get("text", ""), 3),
        ]
        haystacks = [(_normalized(value), weight) for value, weight in fields if value]
        if not all(any(word in value for value, _ in haystacks) for word in query.split()):
            return None
        return sum(weight * (3 if value == query else 2 if value.startswith(query) else 1)
                   for value, weight in haystacks if query in value) or 1

    def _entries(self, actor, canvas_id):
        source = self.read_corpus(actor, canvas_id)
        protected = {_asset_key(url) for value in source.protected_urls if (url := _asset_url(value))}
        for canvas in source.canvases:
            yield from _CanvasEntries(canvas, source.accessible_ids, protected).entries()


class _CanvasEntries:
    def __init__(self, canvas, accessible_ids, protected):
        self.canvas = canvas
        self.canvas_id = str(canvas["id"])
        self.accessible_ids = accessible_ids
        self.protected = protected
        self.nodes = {
            node["id"]: node for node in _items(canvas.get("nodes"))
            if isinstance(node, dict) and isinstance(node.get("id"), str) and node["id"]
        }

    def entries(self):
        assets = {}
        for entry, media in self._history():
            yield entry
            for item, origin in media:
                key = (entry["node_id"], item["media_id"], origin)
                prior = assets.get(key)
                if not prior or (entry["status"] == "succeeded", entry["created_at"]) > (
                    prior["status"] == "succeeded", prior["created_at"],
                ):
                    assets[key] = self._asset_entry(entry, item, origin)
        yield from assets.values()

    def _entry(self, kind, key, node, *, title="", status="", created_at=0):
        canvas_id = self.canvas_id
        item_id = fingerprint([canvas_id, *key])
        node_id = _text(node.get("id"))
        canvas_url = "/static/smart-canvas.html?" + urlencode({"id": canvas_id})
        return {
            "id": item_id,
            "kind": kind,
            "title": title or _text(node.get("title")),
            "status": status,
            "created_at": created_at,
            "canvas_id": canvas_id,
            "canvas_title": _text(self.canvas.get("title")),
            "canvas_url": canvas_url,
            "node_url": canvas_url + "&" + urlencode({"node_id": node_id}) if node_id else "",
            "node_id": node_id,
            "node_title": _text(node.get("title")),
            "node": ({
                "id": node_id, "type": _text(node.get("type")), "x": node.get("x", 0), "y": node.get("y", 0),
                "width": node.get("w", node.get("width")), "height": node.get("h", node.get("height")),
            } if node_id else None),
            "detail_path": f"{AGENT_CORPUS_PATH}/{item_id}?" + urlencode({"canvas_id": canvas_id}),
            "prompt": "",
            "model": "",
            "media_kinds": [],
            "thumbnail_url": "",
        }

    def _media(self, raw, *, inline_text=""):
        data = {"url": raw} if isinstance(raw, str) else _fields(raw)
        origins = corpus_source_canvas_ids(data)
        if any(cid not in self.accessible_ids for cid in origins):
            return None
        urls = [_asset_url(value) for value in corpus_media_urls([data])]
        if any(_asset_key(url) in self.protected for url in urls if url):
            return None
        display = display_media(dict(data, url=_text(data.get("url"), data.get("path"), data.get("src"))))
        url = _asset_url(display.get("url"))
        if not url and not inline_text:
            return None
        kind = _text(data.get("kind"), data.get("type"))
        if inline_text:
            kind = "text"
        elif kind not in MEDIA_KINDS:
            kind = display_media({"url": url})["kind"]
        media_id = CORPUS_MEDIA_PREFIX + fingerprint([self.canvas_id, url or inline_text])
        download = f"/api/agent/v1/media/{media_id}/content?" + urlencode({"canvas": self.canvas_id})
        thumbnail = _asset_url(_text(*(data.get(key) for key in CORPUS_MEDIA_URL_FIELDS[-4:])))
        media = {
            "media_id": media_id, "kind": kind,
            "name": _text(data.get("name"), data.get("filename")) or ("output.txt" if inline_text else unquote(PurePosixPath(urlsplit(url).path).name)),
            "url": url or download,
            "thumbnail_url": thumbnail or _thumbnail(url, kind),
            "download_url": download if inline_text or url.startswith(("/assets/", "/api/storage-files/")) else "",
            "width": _timestamp(data.get("width"), data.get("natural_w"), data.get("w")) or None,
            "height": _timestamp(data.get("height"), data.get("natural_h"), data.get("h")) or None,
            "canvas_id": self.canvas_id,
            "source_canvas_id": origins[0] if origins else self.canvas_id,
        }
        for target, fields in {
            "role": ("role",), "label": ("label", "binding_label", "alias"),
        }.items():
            if value := _text(*(data.get(field) for field in fields)):
                media[target] = value
        if inline_text:
            media["text"] = inline_text
        return media

    def _media_items(self, *groups):
        media = {}
        for group in groups:
            for raw in _items(group):
                if (item := self._media(raw)) is not None:
                    media.setdefault((item["media_id"], item.get("role"), item.get("label")), item)
        return list(media.values())

    def _references(self, node, log):
        snapshot = _fields(node.get("generationInputSnapshot"))
        return self._media_items(
            log.get("refs"), node.get("runInputRefs"), snapshot.get("refs"),
            *(node.get(field) for field in CORPUS_NODE_REFERENCE_FIELDS[1:]),
        )

    def _solution(self, node, log, outputs, *, location=None):
        snapshot = _fields(node.get("generationInputSnapshot"))
        stored = _fields(node.get("runSettings")) or _fields(snapshot.get("settings"))
        request = _fields(log.get("request"))
        kind = _text(log.get("kind"), next((item["kind"] for item in outputs), ""),
                     node.get("outputKind"), stored.get("apiKind"))
        if kind not in MEDIA_KINDS:
            kind = "video" if request.get("duration") or request.get("duration_seconds") else _text(node.get("referenceGenerationKind"), "image")
        prompt = _text(node.get("runPrompt"), log.get("prompt"), snapshot.get("prompt"), draft_prompt(node), node.get("text"))
        model_prompt = _text(node.get("runModelPrompt"), log.get("prompt"), snapshot.get("prompt"), prompt)
        references = self._references(node, log)
        if log:
            key = ("log", _text(log.get("id"), log.get("log_id")))
            status = _status(log.get("status"))
        else:
            key = ("node-run", node["id"])
            status = _status(node.get("task_state")) or task_state(node)
            if node.get("textGenerationPending"):
                status = "pending"
            elif node.get("textGenerationOutput") and node.get("text") and status == "draft":
                status = "succeeded"
        entry = self._entry(
            "solution", key, location or node, status=status,
            created_at=_timestamp(log.get("createdAt"), log.get("created_at"), node.get("runFinishedAt"),
                                  node.get("runAt"), self.canvas.get("updated_at")),
        )
        settings, recipe = _settings(node, log, kind)
        recipe.update(prompt=model_prompt, references=references)
        entry.update(
            prompt=prompt, model_prompt=model_prompt, draft_prompt=_text(node.get("promptDraftText")),
            model=recipe["model"]["model"], run_settings=settings, recipe=recipe, references=references,
            outputs=outputs, media_kinds=sorted({kind, *(item["kind"] for item in outputs)}),
            thumbnail_url=next((item["thumbnail_url"] for item in outputs if item["thumbnail_url"]), ""),
        )
        return entry, [(item, "generated") for item in outputs] + [(item, "reference") for item in references]

    def _history(self):
        node_outputs = {nid: self._media_items(node.get("images")) for nid, node in self.nodes.items()}
        run_by_url = {
            _asset_key(item["url"]): node for nid, node in self.nodes.items()
            if self._has_run(node) for item in node_outputs[nid]
        }
        covered = set()
        for log in _items(self.canvas.get("logs")):
            if not isinstance(log, dict):
                continue
            node_id = _text(log.get("nodeId"), log.get("node_id"))
            location = self.nodes.get(node_id, {})
            outputs = self._media_items(log.get("outputs"))
            matching_nodes = (run_by_url.get(_asset_key(item["url"])) for item in outputs)
            match = next((node for node in matching_nodes if node), {})
            if not match and _text(log.get("prompt")) in (
                _text(location.get("runModelPrompt")), _text(_fields(location.get("generationInputSnapshot")).get("prompt")),
            ) and log.get("prompt"):
                match = location
            if match and (outputs or match.get("textGenerationOutput")):
                covered.add(match["id"])
                if match.get("textGenerationOutput") and not outputs and _status(log.get("status")) == "succeeded":
                    outputs = self._inline_output(match)
            yield self._solution(match, log, outputs, location=match or location)

        for nid, node in self.nodes.items():
            outputs = node_outputs[nid] or self._inline_output(node)
            draft = _text(node.get("promptDraftText"), node.get("llmInstruction"),
                          node.get("text") if not node.get("textGenerationOutput") else "")
            if self._has_run(node) and nid not in covered:
                yield self._solution(node, {}, outputs)
            elif not self._has_run(node) and outputs:
                base = self._entry("asset", ("node-media", nid), node, status="available",
                                   created_at=_timestamp(node.get("createdAt"), self.canvas.get("updated_at")))
                yield from ((self._asset_entry(base, item, "upload"), []) for item in outputs)
            if draft and draft not in (
                _text(node.get("runPrompt")), _text(_fields(node.get("generationInputSnapshot")).get("prompt")),
            ):
                refs = self._references(node, {})
                entry = self._entry("prompt", ("node-prompt", nid), node, status="draft",
                                    created_at=_timestamp(node.get("updatedAt"), self.canvas.get("updated_at")))
                entry.update(prompt=draft, references=refs, outputs=[], media_kinds=["text"])
                yield entry, [(item, "reference") for item in refs]
            elif not self._has_run(node):
                refs = self._references(node, {})
                base = self._entry("asset", ("node-media", nid), node, status="available",
                                   created_at=_timestamp(self.canvas.get("updated_at")))
                yield from ((self._asset_entry(base, item, "reference"), []) for item in refs)

        for template in _items(self.canvas.get("prompt_templates")):
            if not isinstance(template, dict):
                continue
            positive = _text(template.get("positive"), template.get("text"))
            negative = _text(template.get("negative"), template.get("negative_prompt"))
            if not positive and not negative:
                continue
            entry = self._entry(
                "prompt", ("template", _text(template.get("id")) or fingerprint([positive, negative])),
                {}, title=_text(template.get("name"), template.get("title")), status="template",
                created_at=_timestamp(template.get("updated_at"), template.get("created_at"), self.canvas.get("updated_at")),
            )
            cover = self._media(template.get("cover"))
            entry.update(prompt=positive, negative_prompt=negative, references=[], outputs=[], media_kinds=["text"],
                         thumbnail_url=cover["thumbnail_url"] if cover else "")
            yield entry, []

    @staticmethod
    def _has_run(node):
        return bool(node.get("referenceGenerationKind") or node.get("runAt") or node.get("runSettings")
                    or node.get("runPrompt") or node.get("runModelPrompt") or node.get("generationInputSnapshot")
                    or node.get("generationOutputNode") or node.get("textGenerationOutput"))

    def _inline_output(self, node):
        if not node.get("textGenerationOutput") or node.get("textGenerationPending"):
            return []
        item = self._media({}, inline_text=_text(node.get("text")))
        return [item] if item else []

    def _asset_entry(self, entry, media, origin):
        asset = self._entry("asset", ("media", entry["node_id"], origin, media["media_id"]),
                            entry["node"] or {}, title=media["name"], status=entry["status"],
                            created_at=entry["created_at"])
        asset.update(
            model=entry["model"], prompt=entry["prompt"], prompt_summary=entry["prompt"][:180],
            node_title=entry["node_title"], media_kinds=[media["kind"]],
            thumbnail_url=media["thumbnail_url"], media=media, origin=origin,
        )
        if "text" in media:
            asset["text"] = media["text"]
        return asset


def install_corpus_routes(app, corpus):
    def filters(
        q: str = Query("", max_length=1000),
        kind: Literal["all", "solutions", "prompts", "assets", "media"] = "all",
        media_kind: Literal["all", "image", "video", "text"] = "all",
        model: str = Query("", max_length=240),
        canvas_id: str = Query("", max_length=240),
        succeeded_only: bool = False,
        limit: int = Query(30, ge=1, le=100),
        offset: int = Query(0, ge=0),
    ):
        return CorpusQuery(q, kind, media_kind, model, canvas_id, succeeded_only, limit, offset)

    def actor_for(request):
        actor = getattr(request.state, "user", None)
        if not actor:
            raise HTTPException(status_code=401, detail="unauthorized")
        if actor.get("role") not in {"admin", "designer"} or actor.get("status", "active") != "active":
            raise HTTPException(status_code=403, detail="forbidden")
        return actor

    def search(request: Request, query: CorpusQuery = Depends(filters)):
        return JSONResponse(corpus.search(actor_for(request), query), headers=NO_STORE)

    def detail(item_id: str, request: Request, canvas_id: str = Query("", max_length=240)):
        item = corpus.detail(actor_for(request), item_id, canvas_id)
        if item is None:
            return JSONResponse({"code": "corpus_not_found"}, status_code=404, headers=NO_STORE)
        return JSONResponse(item, headers=NO_STORE)

    for path in (AGENT_CORPUS_PATH, BROWSER_CORPUS_PATH):
        app.add_api_route(path, search, methods=["GET"])
        app.add_api_route(path + "/{item_id}", detail, methods=["GET"])

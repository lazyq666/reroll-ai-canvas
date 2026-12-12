"""Local filesystem boundary and versioned API client. Never logs credentials."""

import copy
import difflib
from email.message import EmailMessage
import hashlib
import fnmatch
import json
import mimetypes
import os
import re
from pathlib import Path
import time
from typing import TypedDict
from urllib.parse import quote, urlsplit
import uuid

try:
    import httpx
except ImportError:
    httpx = None

from cli_http import Client, TransportError
from credentials import Credentials
from targets import canonical_url


TRANSPORT_ERRORS = (TransportError, httpx.TransportError) if httpx else (TransportError,)
PAIRING_ERRORS = {
    'agent_access_disabled', 'authorization_denied', 'credential_already_used', 'forbidden',
    'pairing_closed', 'pairing_code_invalid', 'pairing_code_required', 'pairing_not_approved',
    'pairing_request_limit', 'pairing_update_required', 'target_changed', 'token_limit',
}


class RequestOptions(TypedDict, total=False):
    timeout: float


class BridgeError(ValueError):
    def __init__(self, code, details=None):
        self.code, self.details = code, details or {}
        super().__init__(code)


class Bridge:
    def __init__(self, url, token="", roots=(), download_directory=None, client=None, *,
                 client_name="MCP Agent", credential_directory=None, binding=None):
        self.url = canonical_url(url)
        try:
            self.credentials = None if token else Credentials(
                self.url, client_name, credential_directory, scope=binding.credential_scope if binding else '',
            )
        except (OSError, ValueError, TypeError, AttributeError):
            raise BridgeError('credential_store_unavailable') from None
        self.token = self.credentials.data['token'] if self.credentials else token
        if client is not None:
            self.client = client
        elif httpx:
            self.client = httpx.Client(base_url=self.url + '/', timeout=60, follow_redirects=False, trust_env=False)
        else:
            self.client = Client(self.url)
        if binding:
            self.client.headers.update(binding.headers)
        self.client.headers['Authorization'] = 'Bearer ' + self.token
        self.roots = [Path(r).expanduser().resolve(strict=True) for r in roots]
        self.download_directory = (
            Path(download_directory or Path.home() / "Downloads" / "Reroll")
            .expanduser()
            .resolve()
        )
        self.target = None

    def info(self, *, token=None):
        try:
            headers = {'Authorization': 'Bearer ' + token} if token else None
            response = self.client.get('api/agent/v1/info', headers=headers, timeout=5)
        except TRANSPORT_ERRORS:
            raise BridgeError('server_unreachable') from None
        data = response.json()
        if not isinstance(data, dict):
            raise BridgeError('invalid_response')
        if not response.is_success:
            raise BridgeError(data.get('code', 'api_error'))
        return data

    def mark_approved(self):
        if self.credentials and not self.credentials.data['approved']:
            try:
                self.credentials.data['approved'] = True
                self.credentials.save()
            except OSError:
                raise BridgeError('credential_store_unavailable') from None

    def reset_credential(self):
        credentials = self.credentials
        if credentials is None:
            raise BridgeError('unauthorized')
        try:
            credentials.reset()
        except OSError:
            raise BridgeError('credential_store_unavailable') from None
        self.target = None
        self.token = credentials.data['token']
        self.client.headers['Authorization'] = 'Bearer ' + self.token

    def authorize(self):
        if not self.credentials or self.credentials.data['approved']:
            return
        try:
            self.info()
        except BridgeError as error:
            if error.code != 'unauthorized':
                raise
            raise BridgeError('authorization_required', {
                'url': self.url,
                'client_name': self.credentials.name,
                'instruction': 'Sign in at this URL, create a pairing code in Agent access, and run reroll login with this client name as REROLL_CLIENT_NAME. Confirm the terminal device code in Agent access.',
            }) from None
        self.mark_approved()

    def pairing_post(self, action, body):
        try:
            response = self.client.post('api/agent/pairing/' + action, headers={'Authorization': ''},
                                        json=body, timeout=5)
        except TRANSPORT_ERRORS:
            raise BridgeError('server_unreachable') from None
        if response.status_code in (404, 405) or action == 'request' and response.status_code == 401:
            raise BridgeError('pairing_update_required')
        try:
            data = response.json()
        except ValueError:
            raise BridgeError('invalid_response') from None
        if not isinstance(data, dict):
            raise BridgeError('invalid_response')
        if not response.is_success:
            code = data.get('code')
            raise BridgeError(code if isinstance(code, str) and code in PAIRING_ERRORS else 'pairing_failed')
        return data

    def login(self, code, *, on_device_code=None, clock=time.monotonic, sleep=time.sleep):
        try:
            info = self.info()
        except BridgeError as error:
            if error.code != 'unauthorized' or self.credentials is None:
                raise
        else:
            self.mark_approved()
            return info
        if not code or not re.fullmatch(r'rp_[A-Za-z0-9_-]{32}', code):
            raise BridgeError('pairing_code_invalid' if code else 'authorization_required', {'url': self.url})
        # The candidate belongs to this login attempt. Persist it only after the
        # signed-in owner confirms this device and the service proves the grant.
        candidate = Credentials.new()['token']
        request = self.pairing_post('request', {
            'token_hash': hashlib.sha256(candidate.encode()).hexdigest(),
            'name': self.credentials.name, 'code': code,
        })
        device_code = request.get('device_code')
        expires_in = request.get('expires_in')
        if (request.get('state') != 'pending' or not isinstance(device_code, str)
                or not re.fullmatch(r'[A-F0-9]{4}(?:-[A-F0-9]{4}){3}', device_code)
                or type(expires_in) is not int or not 1 <= expires_in <= 300):
            raise BridgeError('invalid_response')
        deadline = clock() + expires_in
        if on_device_code is not None:
            on_device_code(device_code)
        proof = {'token': candidate}
        while clock() < deadline:
            try:
                state = self.pairing_post('status', proof).get('state')
                if state == 'approved':
                    try:
                        self.pairing_post('complete', proof)
                    except BridgeError as error:
                        # A successful completion can lose its HTTP response.
                        if error.code != 'pairing_not_approved':
                            raise
                    info = self.info(token=candidate)
                    break
                if state == 'denied':
                    raise BridgeError('authorization_denied')
                if state == 'expired':
                    raise BridgeError('pairing_expired')
                if state != 'pending':
                    raise BridgeError('invalid_response')
            except BridgeError as error:
                if error.code != 'server_unreachable':
                    raise
            sleep(min(1, max(0, deadline - clock())))
        else:
            raise BridgeError('pairing_expired')
        self.credentials.data = {'token': candidate, 'approved': True}
        try:
            self.credentials.save()
        except OSError:
            raise BridgeError('credential_store_unavailable') from None
        self.token = candidate
        self.client.headers['Authorization'] = 'Bearer ' + candidate
        self.target = None
        return info

    def request(self, method, path, *, body=None, params=None, key=None, files=None, deadline=None, clock=time.monotonic):
        self.authorize()
        headers = (
            {"Idempotency-Key": key or uuid.uuid4().hex} if method != "GET" else {}
        )
        for attempt in range(3):
            try:
                if files:
                    for value in files.values():
                        value[1].seek(0)
                timeout_options: RequestOptions = {}
                if deadline is not None:
                    remaining = deadline - clock()
                    if remaining <= 0:
                        raise TimeoutError()
                    timeout_options['timeout'] = min(60, remaining)
                response = self.client.request(
                    method,
                    "api/agent/v1/" + path.lstrip("/"),
                    json=body,
                    params=params,
                    headers=headers,
                    files=files,
                    **timeout_options,
                )
                break
            except TRANSPORT_ERRORS:
                if deadline is not None and clock() >= deadline:
                    raise TimeoutError() from None
                if attempt == 2:
                    raise BridgeError("server_unreachable") from None
                delay = 0.2 * (attempt + 1)
                if deadline is not None:
                    delay = min(delay, max(0, deadline - clock()))
                time.sleep(delay)
        if not response.is_success:
            try:
                data = response.json()
            except ValueError:
                raise BridgeError(
                    "api_error", {"status": response.status_code}
                ) from None
            if not isinstance(data, dict):
                data = {}
            if data.get('code') == 'unauthorized' and self.credentials:
                self.reset_credential()
                raise BridgeError('authorization_revoked', {'instruction': 'Run reroll login to renew browser authorization.'})
            raise BridgeError(data.get("code", "api_error"), data.get("details", {"status": response.status_code}))
        return response.json()

    def search_corpus(self, query, *, kind='all', media_kind='all', model='', canvas_id='',
                      succeeded_only=False, limit=30, offset=0):
        return self.request('GET', 'corpus/search', params={
            'q': query, 'kind': kind, 'media_kind': media_kind, 'model': model,
            'canvas_id': canvas_id, 'succeeded_only': str(succeeded_only).lower(),
            'limit': limit, 'offset': offset,
        })

    def direct_run(self, *, run_id=None, request_id=None, kind=None, **options):
        """Find a direct Run and the route that owns it."""
        suffix = quote(run_id, safe="") if run_id is not None else "by-request"
        if request_id is not None:
            options["params"] = {"request_id": request_id}
        for candidate in (kind,) if kind else ("image", "video"):
            try:
                return candidate, self.request("GET", f"{candidate}-runs/{suffix}", **options)
            except BridgeError as error:
                if error.code == "run_not_found" or (
                    error.code == "api_error" and error.details.get("status") == 404
                ) or (kind is None and error.code == f"{candidate}_runs_unavailable"):
                    continue
                raise
        raise BridgeError("run_not_found")

    def direct_write(self, path, *, key=None, deadline=None, clock=time.monotonic, sleep=time.sleep, **options):
        """Retry explicit rate-limit rejections with the original write identity."""
        key = key or uuid.uuid4().hex
        if not key.isascii() or key != key.strip():
            key = hashlib.sha256(key.encode()).hexdigest()
        for attempt in range(3):
            try:
                return self.request("POST", path, key=key, deadline=deadline, clock=clock, **options)
            except BridgeError as error:
                retry_after = error.details.get("retry_after")
                if (error.code != "rate_limited" or type(retry_after) is not int
                        or not 1 <= retry_after <= 60 or attempt == 2):
                    raise
                if deadline is not None and clock() + retry_after >= deadline:
                    raise
                sleep(retry_after)

    def local_path(self, value):
        raw = Path(value).expanduser()
        if ".." in raw.parts:
            raise BridgeError("local_path_forbidden")
        try:
            path = raw.resolve(strict=True)
        except OSError:
            raise BridgeError("local_file_missing") from None
        if (
            not any(path.is_relative_to(root) for root in self.roots)
            or not path.is_file()
        ):
            raise BridgeError("local_path_forbidden")
        return path

    def find(self, pattern="*", kind="", query=""):
        found = []
        visited = set()
        for root in self.roots:
            for directory, dirs, names in os.walk(root, followlinks=False):
                dirs[:] = [
                    d
                    for d in dirs
                    if not d.startswith(".") and not Path(directory, d).is_symlink()
                ]
                for name in names:
                    if name.startswith(".") or not fnmatch.fnmatch(
                        name.casefold(), pattern.casefold()
                    ):
                        continue
                    try:
                        path = self.local_path(str(Path(directory, name)))
                    except BridgeError:
                        continue
                    if path in visited:
                        continue
                    visited.add(path)
                    media_kind = (mimetypes.guess_type(name)[0] or "").split("/")[0]
                    if (
                        media_kind not in ("image", "video", "audio", "text")
                        or kind
                        and kind != media_kind
                    ):
                        continue
                    info = path.stat()
                    found.append(
                        {
                            "path": str(path),
                            "name": name,
                            "kind": media_kind,
                            "size": info.st_size,
                            "modified_at": info.st_mtime,
                            "similarity": (
                                difflib.SequenceMatcher(
                                    None, query.casefold(), path.stem.casefold()
                                ).ratio()
                                if query
                                else 1
                            ),
                        }
                    )
        return {
            "files": sorted(found, key=lambda x: (-float(x["similarity"]), x["name"]))[:200]
        }

    def canvas(self, value=""):
        if value:
            return self.use_canvas(value)["canvas"]["id"]
        if self.target is None:
            self.target = self.request("GET", "context/target")["canvas"]
        return self.target["id"]

    def use_canvas(self, value):
        try:
            result = self.request("GET", "context/resolve-canvas", params={"value": value})
        except BridgeError as error:
            if error.code != 'api_error' or error.details.get('status') not in (404, 405):
                raise
        else:
            self.target = result["canvas"]
            return result
        # Older servers only expose the Canvas list.
        items = self.request("GET", "canvases")["canvases"]
        matches = [c for c in items if c["id"] == value] or [
            c for c in items if value.casefold() in c["name"].casefold()
        ]
        if len(matches) != 1:
            raise BridgeError("canvas_ambiguous", {"candidates": matches})
        self.target = matches[0]
        return {"canvas": self.target}

    def import_media(self, path):
        source = self.local_path(path)
        # The path is confined locally. Only basename and bytes cross the wire.
        with source.open("rb") as stream:
            return self.request(
                "POST",
                "media",
                files={
                    "file": (
                        source.name,
                        stream,
                        mimetypes.guess_type(source.name)[0]
                        or "application/octet-stream",
                    )
                },
            )

    def recipes(self, tasks, dry_run=False):
        result = copy.deepcopy(tasks)
        uploaded = {}
        for task in result:
            for source in task.get("refs", {}).values():
                if "file" not in source:
                    continue
                path = self.local_path(source.pop("file"))
                if dry_run:
                    source["file"] = {
                        "name": path.name,
                        "kind": (mimetypes.guess_type(path.name)[0] or "").split("/")[
                            0
                        ],
                        "size": path.stat().st_size,
                    }
                else:
                    if path not in uploaded:
                        uploaded[path] = self.import_media(str(path))
                    source["media"] = uploaded[path]["media_id"]
        return result

    def submit(
        self, tasks, canvas="", title="", dry_run=False, kind="generation", key=None
    ):
        canvas_id = self.canvas(canvas)
        recipes = self.recipes(tasks, dry_run=dry_run)
        return self.request(
            "POST",
            f'canvases/{quote(canvas_id,safe="")}/submissions',
            body={"tasks": recipes, "title": title, "dry_run": dry_run, "type": kind},
            key=key,
        )

    @staticmethod
    def valid_download_url(value):
        if not isinstance(value, str):
            return False
        parsed = urlsplit(value)
        if parsed.scheme or parsed.netloc or parsed.fragment:
            return False
        media = re.fullmatch(r'/api/agent/v1/media/[A-Za-z0-9_-]+/content', parsed.path)
        run = re.fullmatch(r'/api/agent/v1/(?:image|video)-runs/[A-Za-z0-9_-]+/outputs/[0-9]+', parsed.path)
        return bool(media or run and not parsed.query)

    def download(self, tasks):
        self.download_directory.mkdir(parents=True, exist_ok=True)
        saved = []
        for task in tasks:
            for output in task.get("outputs", []):
                url = output.get("download_url", "")
                if not self.valid_download_url(url):
                    raise BridgeError("invalid_download_url")
                with self.client.stream("GET", url) as response:
                    if not response.is_success:
                        raise BridgeError("download_failed")
                    name = output.get("name")
                    if not name:
                        headers = EmailMessage()
                        disposition = response.headers.get('content-disposition')
                        if disposition:
                            headers['Content-Disposition'] = disposition
                        name = headers.get_filename() or 'output'
                    basename = Path(name.replace('\\', '/')).name
                    filename = re.sub(r'[\x00-\x1f<>:"/\\|?*]', '_', basename).strip(' .') or 'output'
                    path = self.download_directory / filename
                    index = 1
                    while True:
                        try:
                            stream = path.open("xb")
                            break
                        except FileExistsError:
                            path = self.download_directory / f"{Path(filename).stem} ({index}){Path(filename).suffix}"
                            index += 1
                    try:
                        with stream:
                            for chunk in response.iter_bytes():
                                stream.write(chunk)
                    except BaseException:
                        path.unlink(missing_ok=True)
                        raise
                saved.append(str(path))
        return {"files": saved}

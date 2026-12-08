"""Permanent invariant regression tests converted from backend counterexamples (CE-01..CE-12).

Every test replays the previously discovered minimal counterexamples (plus edge
cases) against production code and asserts the underlying invariant holds.
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import socket
import sqlite3
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()

from infinite_canvas import (
    asset_library,
    auth_system,
    canvas_permissions,
    frontend_assets,
    generation_output,
    image_dimensions,
    image_formats,
    local_generation_submissions,
    media_cleanup,
    media_naming,
    outbound_security,
)

REPO_ROOT = Path(__file__).resolve().parents[1]


class TestBackendInvariantCounterexamples(unittest.TestCase):
    """Minimal reproducible counterexamples for backend implicit invariants."""

    # ------------------------------------------------------------------
    # CE-01: SSRF filter rejects multicast, CGNAT, and IPv6-embedded non-public IPs
    # backend/infinite_canvas/outbound_security.py:55
    # ------------------------------------------------------------------
    def test_ce01_outbound_security_rejects_multicast_and_embedded_non_public_ips(self) -> None:
        blocked_urls = (
            "http://224.0.0.1/ssrf",
            "http://239.255.255.250/ssrf",
            "http://[ff0e::1]/ssrf",
            "http://[64:ff9b::127.0.0.1]/ssrf",
            "http://[64:ff9b::169.254.169.254]/ssrf",
            "http://[64:ff9b::10.0.0.1]/ssrf",
            "http://[64:ff9b::224.0.0.1]/ssrf",
            "http://[64:ff9b:1::93.184.216.34]/ssrf",
            "http://[2002:7f00:0001::1]/ssrf",
            "http://[::ffff:127.0.0.1]/ssrf",
            "http://100.64.0.1/ssrf",
        )
        for url in blocked_urls:
            with self.subTest(url=url):
                with self.assertRaises(outbound_security.OutboundUrlError):
                    outbound_security.validate_public_http_url(url)

        # Legitimate public IPv4 and IPv6 addresses stay allowed.
        self.assertEqual(
            outbound_security.validate_public_http_url("https://93.184.216.34/ok"),
            "https://93.184.216.34/ok",
        )
        self.assertEqual(
            outbound_security.validate_public_http_url(
                "https://[2606:2800:220:1:248:1893:25c8:1946]/ok"
            ),
            "https://[2606:2800:220:1:248:1893:25c8:1946]/ok",
        )

    # ------------------------------------------------------------------
    # CE-02: SSRF DNS Rebinding defense — pin validated IP at transport time
    # backend/infinite_canvas/outbound_security.py
    # ------------------------------------------------------------------
    def test_ce02_outbound_security_pins_validated_ip_against_dns_rebinding(self) -> None:
        dns_calls = 0
        dns_answers = [
            [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80))],
            [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 80))],
        ]
        observed_connects: list[tuple[str, int]] = []
        sent_payloads: list[bytes] = []

        def fake_getaddrinfo(host, port, *args, **kwargs):
            nonlocal dns_calls
            idx = min(dns_calls, len(dns_answers) - 1)
            dns_calls += 1
            return dns_answers[idx]

        class FakeSocket:
            def __init__(self, family, socktype, proto=0):
                self.family = family
                self.socktype = socktype
                self.timeout = None
                self._response = (
                    b"HTTP/1.1 200 OK\r\n"
                    b"Content-Type: text/plain\r\n"
                    b"Content-Length: 2\r\n"
                    b"Connection: close\r\n\r\n"
                    b"ok"
                )

            def setsockopt(self, *args, **kwargs):
                pass

            def settimeout(self, timeout):
                self.timeout = timeout

            def connect(self, address):
                observed_connects.append(address)

            def sendall(self, data):
                sent_payloads.append(bytes(data))

            def send(self, data):
                sent_payloads.append(bytes(data))
                return len(data)

            def makefile(self, mode="rb", buffering=-1):
                return io.BytesIO(self._response)

            def close(self):
                pass

        with patch("requests.sessions.get_environ_proxies", return_value={}), \
             patch.object(socket, "getaddrinfo", side_effect=fake_getaddrinfo), \
             patch.object(socket, "socket", side_effect=FakeSocket):
            response = outbound_security.requests_get_public(
                "http://rebind.example.com/secret",
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.text, "ok")
        self.assertEqual(dns_calls, 1)
        self.assertEqual(observed_connects, [("93.184.216.34", 80)])
        self.assertIn(b"Host: rebind.example.com\r\n", b"".join(sent_payloads))

        # Also verify httpx_get_public pins IP + preserves Host and TLS SNI without re-resolving DNS.
        httpx_dns_calls = 0
        observed_httpx: list[tuple[str, str, object]] = []

        def fake_httpx_getaddrinfo(host, port, *args, **kwargs):
            nonlocal httpx_dns_calls
            idx = min(httpx_dns_calls, len(dns_answers) - 1)
            httpx_dns_calls += 1
            return dns_answers[idx]

        def mock_handler(request: httpx.Request) -> httpx.Response:
            observed_httpx.append(
                (
                    request.url.host,
                    request.headers.get("host", ""),
                    request.extensions.get("sni_hostname"),
                )
            )
            return httpx.Response(200, text="ok")

        async def run_httpx():
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(mock_handler),
                trust_env=False,
            ) as client:
                return await outbound_security.httpx_get_public(
                    client,
                    "https://rebind.example.com/secret",
                    resolver=fake_httpx_getaddrinfo,
                )

        httpx_resp = asyncio.run(run_httpx())
        self.assertEqual(httpx_resp.status_code, 200)
        self.assertEqual(httpx_dns_calls, 1)
        self.assertEqual(
            observed_httpx,
            [("93.184.216.34", "rebind.example.com", "rebind.example.com")],
        )

    # ------------------------------------------------------------------
    # CE-03: Asset library read-cache never serves stale data after concurrent replace
    # backend/infinite_canvas/asset_library.py:220-234
    # ------------------------------------------------------------------
    def test_ce03_asset_library_read_cache_rejects_toctou_poisoning(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            index_path = Path(tmpdir) / "asset_library.json"
            lib = asset_library.WorkspaceAssetLibrary(index_path)
            old_payload = {
                "version": 2,
                "folders": [],
                "entries": [{"id": "old-item", "name": "OLD", "url": "/assets/output/old.png", "published_at": "2026-01-01T00:00:00Z"}],
            }
            new_payload = {
                "version": 2,
                "folders": [],
                "entries": [{"id": "new-item", "name": "NEW", "url": "/assets/output/new.png", "published_at": "2026-01-02T00:00:00Z"}],
            }
            index_path.write_text(json.dumps(old_payload), encoding="utf-8")

            orig_load = lib._load
            swapped = False

            def load_then_external_replace():
                nonlocal swapped
                data = orig_load()
                if not swapped:
                    swapped = True
                    # Simulate concurrent atomic replacement after _load() read old bytes
                    # and BEFORE _load_read_index() records _file_stat_key().
                    tmp_new = index_path.with_suffix(".tmp")
                    tmp_new.write_text(json.dumps(new_payload), encoding="utf-8")
                    os.replace(tmp_new, index_path)
                return data

            with patch.object(lib, "_load", side_effect=load_then_external_replace):
                first_read = lib._load_read_index()
            self.assertEqual([rec[0]["id"] for rec in first_read["indexed_entries"]], ["old-item"])

            # Invariant: concurrent replacement invalidates the read cache instead of
            # stamping stale bytes with the newer file's stat key.
            disk_ids = [e["id"] for e in json.loads(index_path.read_text(encoding="utf-8"))["entries"]]
            cached_ids = [rec[0]["id"] for rec in lib._load_read_index()["indexed_entries"]]
            self.assertEqual(disk_ids, ["new-item"])
            self.assertEqual(cached_ids, ["new-item"])

    # ------------------------------------------------------------------
    # CE-04: AuthSystem never resurrects revoked/deleted sessions during last_seen_at throttle
    # backend/infinite_canvas/auth_system.py:1579-1589
    # ------------------------------------------------------------------
    def test_ce04_auth_session_revocation_never_resurrected_by_last_seen_throttle(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "auth.db"
            auth = auth_system.AuthSystem(db_path)
            auth.create_initial_admin(username="admin", password="StrongPassword123!")
            login = auth.authenticate("admin", "StrongPassword123!")
            token = auth.create_session(login["id"])
            token_hash = auth._token_hash(token)
            other_token = auth.create_session(login["id"])
            other_hash = auth._token_hash(other_token)

            # Prime session cache for both sessions
            self.assertIsNotNone(auth.user_for_session(token))
            self.assertIsNotNone(auth.user_for_session(other_token))
            # Age last_seen_at in cache beyond SESSION_LAST_SEEN_UPDATE_INTERVAL_SECONDS
            cached_user, expires_at, _ = auth._session_cache[token_hash]
            auth._session_cache[token_hash] = (cached_user, expires_at, 0)

            orig_ensure = auth._ensure_cache_fresh_locked
            revoked_externally = False

            def ensure_then_revoke():
                nonlocal revoked_externally
                orig_ensure()
                if not revoked_externally:
                    revoked_externally = True
                    with sqlite3.connect(str(db_path)) as ext:
                        ext.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
                        ext.execute("UPDATE sessions SET revoked_at = 1 WHERE token_hash = ?", (other_hash,))
                        ext.commit()

            with patch.object(auth, "_ensure_cache_fresh_locked", side_effect=ensure_then_revoke):
                checked_1 = auth.user_for_session(token)

            # Both the deleted session and the externally revoked sibling must be rejected immediately and permanently.
            self.assertIsNone(checked_1)
            self.assertIsNone(auth.user_for_session(token))
            self.assertIsNone(auth.user_for_session(other_token))
            with sqlite3.connect(str(db_path)) as ext:
                row = ext.execute("SELECT 1 FROM sessions WHERE token_hash = ?", (token_hash,)).fetchone()
            self.assertIsNone(row)

    # ------------------------------------------------------------------
    # CE-05: Empty/blank owner_id never matches empty/blank user.id
    # backend/infinite_canvas/canvas_permissions.py:68
    # ------------------------------------------------------------------
    def test_ce05_canvas_permissions_empty_owner_id_never_matches_empty_user_id(self) -> None:
        for owner_id in ("", "   ", None):
            for user_id in ("", "   ", None):
                private_canvas = {"id": "c-priv", "visibility": "private", "owner_id": owner_id}
                blank_user = {"id": user_id, "role": "designer"}
                self.assertFalse(canvas_permissions.user_owns_canvas(blank_user, private_canvas))
                self.assertFalse(canvas_permissions.can_access_canvas(blank_user, private_canvas))

    # ------------------------------------------------------------------
    # CE-06: LocalSubmissionJournal rejects boolean request_index cleanly
    # backend/infinite_canvas/local_generation_submissions.py:74
    # ------------------------------------------------------------------
    def test_ce06_local_submission_rejects_bool_request_index(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            journal = local_generation_submissions.LocalSubmissionJournal(Path(tmpdir) / "sub.db")
            rec = journal.accept(
                "ws1",
                "u1",
                {"canvas_id": "c1", "operation_id": "op1", "request_index": 1, "prompt": "cat"},
            )
            self.assertEqual(rec["request_index"], 1)
            for bad_index in (True, False):
                with self.subTest(request_index=bad_index):
                    with self.assertRaises(local_generation_submissions.LocalSubmissionError) as ctx:
                        journal.accept(
                            "ws1",
                            "u1",
                            {"canvas_id": "c1", "operation_id": "op1", "request_index": bad_index, "prompt": "cat"},
                        )
                    self.assertEqual(ctx.exception.code, "local_generation_invalid")
                    self.assertEqual(ctx.exception.status_code, 422)

    # ------------------------------------------------------------------
    # CE-07: FrontendStaticFiles honors Accept-Encoding q=0 and uses distinct ETag for gzip
    # backend/infinite_canvas/frontend_assets.py:74, 90-98
    # ------------------------------------------------------------------
    def test_ce07_frontend_assets_honors_q0_and_distinct_gzip_etag(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            # Must be >= 512 bytes and compressible JS/CSS/JSON so gzip cache engages
            (root / "app.js").write_text("console.log('reroll-canvas-payload');\n" * 60, encoding="utf-8")
            asgi_app = frontend_assets.FrontendStaticFiles(directory=str(root))

            async def fetch(
                accept_encoding: str,
                if_none_match: str = "",
            ) -> tuple[int, dict[str, str]]:
                status_out = 0
                headers_out: dict[str, str] = {}
                req_headers: list[tuple[bytes, bytes]] = []
                if accept_encoding:
                    req_headers.append((b"accept-encoding", accept_encoding.encode("ascii")))
                if if_none_match:
                    req_headers.append((b"if-none-match", if_none_match.encode("ascii")))
                scope = {
                    "type": "http",
                    "asgi": {"version": "3.0"},
                    "http_version": "1.1",
                    "method": "GET",
                    "scheme": "http",
                    "path": "/app.js",
                    "raw_path": b"/app.js",
                    "query_string": b"",
                    "headers": req_headers,
                }

                async def receive():
                    return {"type": "http.request", "body": b"", "more_body": False}

                async def send(message):
                    nonlocal status_out
                    if message["type"] == "http.response.start":
                        status_out = message["status"]
                        for k, v in message["headers"]:
                            headers_out[k.decode("latin1").lower()] = v.decode("latin1")

                await asgi_app(scope, receive, send)
                return status_out, headers_out

            id_status, identity_headers = asyncio.run(fetch(""))
            q0_status, q0_headers = asyncio.run(fetch("gzip;q=0"))
            q0_wild_status, q0_wild_headers = asyncio.run(fetch("*, gzip;q=0.000"))
            gz_status, gzip_headers = asyncio.run(fetch("gzip"))
            gz_q_status, gzip_q_headers = asyncio.run(fetch("br, gzip;q=0.5"))
            not_mod_status, not_mod_headers = asyncio.run(fetch("gzip", gzip_headers["etag"]))

            self.assertEqual(id_status, 200)
            self.assertEqual(q0_status, 200)
            self.assertEqual(q0_wild_status, 200)
            self.assertEqual(gz_status, 200)
            self.assertEqual(gz_q_status, 200)
            # 7a: q=0 disables gzip even with wildcard
            self.assertNotEqual(q0_headers.get("content-encoding"), "gzip")
            self.assertNotEqual(q0_wild_headers.get("content-encoding"), "gzip")
            self.assertEqual(gzip_q_headers.get("content-encoding"), "gzip")
            # 7b: gzip representation uses a distinct ETag and supports 304 conditional validation
            self.assertFalse(identity_headers["etag"].startswith("W/"))
            self.assertEqual(gzip_headers.get("content-encoding"), "gzip")
            self.assertNotEqual(gzip_headers["etag"], identity_headers["etag"])
            self.assertIn("accept-encoding", identity_headers.get("vary", "").lower())
            self.assertIn("accept-encoding", gzip_headers.get("vary", "").lower())
            self.assertEqual(not_mod_status, 304)
            self.assertEqual(not_mod_headers.get("etag"), gzip_headers["etag"])

    # ------------------------------------------------------------------
    # CE-08: Duplicate result delivery preserves pending/running for sibling tasks
    # backend/infinite_canvas/generation_output.py:151-171
    # ------------------------------------------------------------------
    def test_ce08_generation_output_duplicate_delivery_preserves_active_sibling_task(self) -> None:
        node = {
            "id": "n1",
            "generationOperationId": "op1",
            "images": [],
            "pending": 2,
            "running": True,
            "pendingTasks": [{"taskId": "run-1"}, {"taskId": "run-2"}],
        }
        delivery = {"images": [{"url": "/assets/output/r1.png", "kind": "image"}], "pending": 0, "running": False}
        after_first = generation_output.apply_generation_node_changes(node, delivery, run_id="run-1")
        self.assertEqual(after_first["pending"], 1)
        self.assertTrue(after_first["running"])
        self.assertEqual(after_first["pendingTasks"], [{"taskId": "run-2"}])

        # Duplicate retry delivery of run-1 while run-2 is STILL in pendingTasks:
        after_duplicate = generation_output.apply_generation_node_changes(after_first, delivery, run_id="run-1")
        self.assertEqual(after_duplicate["pendingTasks"], [{"taskId": "run-2"}])
        self.assertEqual(after_duplicate["pending"], 1)
        self.assertTrue(after_duplicate["running"])

        # Completing run-2 afterwards cleanly settles pending and running.
        delivery_2 = {"images": [{"url": "/assets/output/r2.png", "kind": "image"}], "pending": 0, "running": False}
        after_second = generation_output.apply_generation_node_changes(after_duplicate, delivery_2, run_id="run-2")
        self.assertNotIn("pendingTasks", after_second)
        self.assertEqual(after_second["pending"], 0)
        self.assertFalse(after_second["running"])

    # ------------------------------------------------------------------
    # CE-09: media_naming handles empty URLs, extensionless names, and uppercase extensions
    # backend/infinite_canvas/media_naming.py:103, 141 + generation_output.py:69-71, 211
    # ------------------------------------------------------------------
    def test_ce09_media_naming_handles_empty_urls_extensionless_and_uppercase_extensions(self) -> None:
        # 9a: Public API skips empty-url outputs safely without raising KeyError('name')
        node = {"id": "n1", "generationOperationId": "op1", "images": []}
        updated = generation_output.apply_generation_result_nodes(
            node,
            {"images": [{"url": "", "kind": "image"}, {"url": "/assets/output/valid.JPG", "kind": "image"}]},
            [node],
            run_id="run-1",
            naming_state={},
        )
        self.assertEqual(len(updated), 1)
        self.assertEqual(updated[0]["images"][1]["name"], "image-01.jpg")

        # 9b: Name without dot falls back to URL/kind extension instead of ".photo"
        named_nodot = media_naming.generation_names(
            [{"url": "/assets/output/a", "kind": "image", "name": "photo"}],
            node,
            [node],
            {},
            "run-1",
        )
        self.assertTrue(named_nodot[0]["name"].endswith(".png"))
        self.assertFalse(named_nodot[0]["name"].endswith(".photo"))

        # 9c: Uppercase extension ".JPG" is normalized to ".jpg" instead of rewritten to ".png"
        item = {"url": "/assets/output/b.JPG", "autoName": {"id": "id1", "prefix": "t2i", "extension": ".JPG"}}
        media_naming.MediaNameAllocator([], {}).assign(item)
        self.assertTrue(item["name"].endswith(".jpg"))

    # ------------------------------------------------------------------
    # CE-10: WorkspaceMediaCleanup deletes orphans under symlinked root while blocking inner symlink escapes
    # backend/infinite_canvas/media_cleanup.py:391, 438
    # ------------------------------------------------------------------
    def test_ce10_media_cleanup_handles_symlinked_root_and_blocks_inner_escapes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            real_root = Path(tmpdir).resolve() / "real_ws"
            link_root = Path(tmpdir).resolve() / "link_ws"
            outside = Path(tmpdir).resolve() / "outside.png"
            outside.write_bytes(b"do-not-delete")
            (real_root / "data").mkdir(parents=True)
            (real_root / "assets" / "output").mkdir(parents=True)
            orphan = real_root / "assets" / "output" / "orphan_file.png"
            orphan.write_bytes(b"fake-png-bytes")
            os.symlink(real_root, link_root)

            # Start cleanup logically after file mtime/ctime so the orphan is eligible
            future_ts = time.time() + 3600
            cleanup = media_cleanup.WorkspaceMediaCleanup(now=lambda: future_ts)
            scan_res = cleanup.scan(link_root, "u1", sqlite_authority=False)
            self.assertEqual(scan_res["file_count"], 1)

            confirm_res = cleanup.confirm(link_root, "u1", scan_res["scan_id"], sqlite_authority=False)
            self.assertEqual(confirm_res["file_count"], 1)
            self.assertEqual(confirm_res["skipped_count"], 0)
            self.assertFalse(orphan.exists())

            # Also verify remove_record_files deletes under symlinked root
            orphan2 = real_root / "assets" / "output" / "orphan_file_2.png"
            orphan2.write_bytes(b"fake-png-bytes-2")
            remove_res = cleanup.remove_record_files(
                link_root,
                "run-1",
                ["/assets/output/orphan_file_2.png"],
                sqlite_authority=False,
            )
            self.assertEqual(remove_res["file_count"], 1)
            self.assertFalse(orphan2.exists())

            # Inner symlink escape placed inside workspace after scan must still be blocked
            escape_target = real_root / "assets" / "output" / "escape.png"
            escape_target.write_bytes(b"temp")
            scan_escape = cleanup.scan(link_root, "u1", sqlite_authority=False)
            self.assertEqual(scan_escape["file_count"], 1)
            escape_target.unlink()
            os.symlink(outside, escape_target)
            confirm_escape = cleanup.confirm(link_root, "u1", scan_escape["scan_id"], sqlite_authority=False)
            self.assertEqual(confirm_escape["file_count"], 0)
            self.assertEqual(confirm_escape["skipped_count"], 1)
            self.assertTrue(outside.exists())

    # ------------------------------------------------------------------
    # CE-11: Frontend and Backend custom image dimensions validation contracts match
    # backend/infinite_canvas/image_dimensions.py:21 vs static/js/image-dimensions.js:11-23
    # ------------------------------------------------------------------
    def test_ce11_image_dimensions_frontend_backend_contracts_match(self) -> None:
        limits = dict(image_dimensions.CUSTOM_IMAGE_DIMENSIONS)
        checked_pairs = [
            (" 1024 ", "1024"),
            ("+1024", "1024"),
            ("1.024e3", "1024"),
            ("001024", "1024"),
            ("1920.5", "1088"),
            ("-1024", "1024"),
            ("0", "1024"),
            ("1024", "1024"),
        ]
        js_script = """
        const fs = require('fs');
        const vm = require('vm');
        const ctx = { Number, String, Math, Object };
        ctx.globalThis = ctx;
        vm.runInNewContext(fs.readFileSync('static/js/image-dimensions.js', 'utf8'), ctx);
        const api = ctx.RerollImageDimensions;
        const { pairs, limits } = JSON.parse(process.argv[1]);
        const out = {
          spaceActive: api.active('   ', ''),
          alphaReason: api.validate('abc', '1024', limits),
          pairReasons: pairs.map(([w, h]) => api.validate(w, h, limits)),
        };
        process.stdout.write(JSON.stringify(out));
        """
        js_out = json.loads(
            subprocess.check_output(
                ["node", "-e", js_script, json.dumps({"pairs": checked_pairs, "limits": limits})],
                cwd=str(REPO_ROOT),
                text=True,
            )
        )
        # 11a: whitespace-only string must NOT be considered active on frontend
        self.assertFalse(js_out["spaceActive"])
        # 11b: frontend and backend agree on every dimension input
        for (w, h), js_reason in zip(checked_pairs, js_out["pairReasons"]):
            py_reason = image_dimensions.validate_custom_image_size(f"{w}x{h}", limits)
            expected_py = f"custom_size_{js_reason}" if js_reason else ""
            with self.subTest(w=w, h=h):
                self.assertEqual(expected_py, py_reason)
        # 11c: non-numeric "abc" yields consistent integer error code on both sides
        self.assertEqual(js_out["alphaReason"], "integer")
        self.assertEqual(image_dimensions.validate_custom_image_size("abcx1024", limits), "custom_size_integer")

    # ------------------------------------------------------------------
    # CE-12: image_formats rejects bool count & invalid/below-minimum frame_duration_ms
    # backend/infinite_canvas/image_formats.py:50, 57, 64
    # ------------------------------------------------------------------
    def test_ce12_image_formats_rejects_bool_count_and_invalid_frame_duration(self) -> None:
        cap = {"parameters": image_formats.format_parameters(image_formats.IMAGE_FORMATS, svg_model="svg-v1")}
        # bool True/False must be rejected for SVG and GIF counts
        for bad_count in (True, False):
            with self.subTest(svg_count=bad_count):
                svg_errors = image_formats.validate_image_format(
                    cap,
                    {"output_format": "svg", "svg_model": "svg-v1", "count": bad_count},
                )
                self.assertTrue(any(err["field"] == "count" for err in svg_errors))
            with self.subTest(gif_count=bad_count):
                gif_errors = image_formats.validate_image_format(
                    cap,
                    {
                        "output_format": "gif",
                        "count": bad_count,
                        "frame_count": 9,
                        "frame_size": "512x512",
                        "frame_duration_ms": 200,
                    },
                )
                self.assertTrue(any(err["field"] == "count" for err in gif_errors))

        # frame_duration_ms < 20, bool, non-integer, or non-multiple of 10 must be rejected
        for bad_duration in (0, -20, 10, 25, True, False, 20.0, "not-a-number", None):
            with self.subTest(frame_duration_ms=bad_duration):
                errors = image_formats.validate_image_format(
                    cap,
                    {
                        "output_format": "gif",
                        "count": 1,
                        "frame_count": 9,
                        "frame_size": "512x512",
                        "frame_duration_ms": bad_duration,
                    },
                )
                self.assertTrue(any(err["field"] == "frame_duration_ms" for err in errors))

        # Valid boundary values remain accepted
        self.assertEqual(
            image_formats.validate_image_format(cap, {"output_format": "svg", "svg_model": "svg-v1", "count": 1}),
            [],
        )
        self.assertEqual(
            image_formats.validate_image_format(
                cap,
                {
                    "output_format": "gif",
                    "count": 1,
                    "frame_count": 9,
                    "frame_size": "512x512",
                    "frame_duration_ms": 20,
                },
            ),
            [],
        )


if __name__ == "__main__":
    unittest.main()

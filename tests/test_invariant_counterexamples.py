"""Executable minimal counterexamples proving implicit-invariant violations in backend code.

Every test in this file constructs the smallest reproducible input against the
real production code and asserts that the invariant violation currently triggers.
Production code is intentionally NOT modified here so every finding is 100%
empirically verified and ready for prioritized fixes.
"""

from __future__ import annotations

import asyncio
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
    # CE-01: SSRF bypass via IPv4 multicast & RFC 6052 NAT64-mapped loopback
    # backend/infinite_canvas/outbound_security.py:55
    # ------------------------------------------------------------------
    def test_ce01_outbound_security_allows_multicast_and_nat64_loopback(self) -> None:
        # In Python 3.12 ipaddress, both 224.0.0.1 (multicast) and
        # 64:ff9b::127.0.0.1 (NAT64 well-known prefix wrapping loopback)
        # have is_global == True, bypassing line 55 (`not address.is_global`).
        self.assertEqual(
            outbound_security.validate_public_http_url("http://224.0.0.1/ssrf"),
            "http://224.0.0.1/ssrf",
        )
        self.assertEqual(
            outbound_security.validate_public_http_url("http://[64:ff9b::127.0.0.1]/ssrf"),
            "http://[64:ff9b::127.0.0.1]/ssrf",
        )

    # ------------------------------------------------------------------
    # CE-02: SSRF DNS Rebinding TOCTOU (validate resolves once, client resolves again)
    # backend/infinite_canvas/outbound_security.py:60-98
    # ------------------------------------------------------------------
    def test_ce02_outbound_security_dns_rebinding_toctou(self) -> None:
        dns_answers = iter([
            [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 80))],
            [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 80))],
        ])
        observed_target_ips: list[str] = []

        def fake_getaddrinfo(host, port, *args, **kwargs):
            return next(dns_answers)

        class FakeResp:
            is_redirect = False
            status_code = 200
            headers: dict = {}

        def fake_requests_get(url, **kwargs):
            # requests.get receives the unpinned hostname and resolves DNS a second time.
            from urllib.parse import urlsplit
            host = urlsplit(url).hostname
            resolved_ip = socket.getaddrinfo(host, 80)[0][4][0]
            observed_target_ips.append(resolved_ip)
            return FakeResp()

        with patch.dict(outbound_security.validate_public_http_url.__kwdefaults__, {"resolver": fake_getaddrinfo}), \
             patch.object(socket, "getaddrinfo", side_effect=fake_getaddrinfo), \
             patch.object(outbound_security.requests, "get", side_effect=fake_requests_get):
            outbound_security.requests_get_public("http://rebind.example.com/secret")

        # Counterexample: validation saw 93.184.216.34, actual HTTP client connected to 127.0.0.1
        self.assertEqual(observed_target_ips, ["127.0.0.1"])

    # ------------------------------------------------------------------
    # CE-03: Asset library read-cache TOCTOU poisoning
    # backend/infinite_canvas/asset_library.py:220-234
    # ------------------------------------------------------------------
    def test_ce03_asset_library_read_cache_toctou_poisoning(self) -> None:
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

            # Counterexample: disk now has "new-item", yet subsequent reads keep serving
            # stale "old-item" because _read_cache_key was stamped with the NEW file's stat!
            disk_ids = [e["id"] for e in json.loads(index_path.read_text(encoding="utf-8"))["entries"]]
            cached_ids = [rec[0]["id"] for rec in lib._load_read_index()["indexed_entries"]]
            self.assertEqual(disk_ids, ["new-item"])
            self.assertEqual(cached_ids, ["old-item"])

    # ------------------------------------------------------------------
    # CE-04: AuthSystem revoked-session resurrection & global cache-signature stomping
    # backend/infinite_canvas/auth_system.py:1579-1589
    # ------------------------------------------------------------------
    def test_ce04_auth_session_revocation_resurrected_by_last_seen_throttle(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "auth.db"
            auth = auth_system.AuthSystem(db_path)
            auth.create_initial_admin(username="admin", password="StrongPassword123!")
            login = auth.authenticate("admin", "StrongPassword123!")
            token = auth.create_session(login["id"])
            token_hash = auth._token_hash(token)

            # Prime session cache
            self.assertIsNotNone(auth.user_for_session(token))
            # Age last_seen_at in cache beyond SESSION_LAST_SEEN_UPDATE_INTERVAL_SECONDS
            cached_user, expires_at, _ = auth._session_cache[token_hash]
            auth._session_cache[token_hash] = (cached_user, expires_at, 0)

            # Simulate external revocation (e.g. another process / DB write deleting the session)
            # followed by a concurrent stat-matching cache hit window:
            # Even more directly: delete the row using a separate connection, while preserving
            # the in-memory signature check window or racing right after _ensure_cache_fresh_locked.
            orig_ensure = auth._ensure_cache_fresh_locked
            revoked_externally = False

            def ensure_then_revoke():
                nonlocal revoked_externally
                orig_ensure()
                if not revoked_externally:
                    revoked_externally = True
                    with sqlite3.connect(str(db_path)) as ext:
                        ext.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))
                        ext.commit()

            with patch.object(auth, "_ensure_cache_fresh_locked", side_effect=ensure_then_revoke):
                resurrected_1 = auth.user_for_session(token)

            # Counterexample: 1) UPDATE matched 0 rows yet still returned cached_user, AND
            # 2) overwrote _cache_signature with the post-DELETE DB stat, so a SECOND normal
            # call (without any mock!) ALSO continues trusting the deleted session!
            self.assertIsNotNone(resurrected_1)
            resurrected_2 = auth.user_for_session(token)
            self.assertIsNotNone(resurrected_2)
            with sqlite3.connect(str(db_path)) as ext:
                row = ext.execute("SELECT 1 FROM sessions WHERE token_hash = ?", (token_hash,)).fetchone()
            self.assertIsNone(row)

    # ------------------------------------------------------------------
    # CE-05: Empty owner_id == empty user.id bypasses private canvas access
    # backend/infinite_canvas/canvas_permissions.py:68
    # ------------------------------------------------------------------
    def test_ce05_canvas_permissions_empty_owner_id_matches_empty_user_id(self) -> None:
        private_canvas = {"id": "c-priv", "visibility": "private", "owner_id": ""}
        blank_user = {"id": "", "role": "designer"}
        self.assertTrue(canvas_permissions.user_owns_canvas(blank_user, private_canvas))
        self.assertTrue(canvas_permissions.can_access_canvas(blank_user, private_canvas))

    # ------------------------------------------------------------------
    # CE-06: LocalSubmissionJournal bool-as-int causes unhandled IntegrityError
    # backend/infinite_canvas/local_generation_submissions.py:74
    # ------------------------------------------------------------------
    def test_ce06_local_submission_bool_request_index_crashes_with_integrity_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            journal = local_generation_submissions.LocalSubmissionJournal(Path(tmpdir) / "sub.db")
            rec = journal.accept(
                "ws1",
                "u1",
                {"canvas_id": "c1", "operation_id": "op1", "request_index": 1, "prompt": "cat"},
            )
            self.assertEqual(rec["request_index"], 1)
            # Passing request_index=True passes `isinstance(index, int) and 0 <= index < 8`,
            # hashes differently in JSON (`true` vs `1`), then collides on SQLite UNIQUE index!
            with self.assertRaises(sqlite3.IntegrityError):
                journal.accept(
                    "ws1",
                    "u1",
                    {"canvas_id": "c1", "operation_id": "op1", "request_index": True, "prompt": "cat"},
                )

    # ------------------------------------------------------------------
    # CE-07: FrontendStaticFiles ignores Accept-Encoding q=0 and reuses strong ETag for gzip
    # backend/infinite_canvas/frontend_assets.py:74, 90-98
    # ------------------------------------------------------------------
    def test_ce07_frontend_assets_ignores_q0_and_shares_strong_etag_for_gzip(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            # Must be >= 512 bytes and compressible JS/CSS/JSON so gzip cache engages
            (root / "app.js").write_text("console.log('reroll-canvas-payload');\n" * 60, encoding="utf-8")
            asgi_app = frontend_assets.FrontendStaticFiles(directory=str(root))

            async def fetch(accept_encoding: str) -> dict[str, str]:
                headers_out: dict[str, str] = {}
                scope = {
                    "type": "http",
                    "asgi": {"version": "3.0"},
                    "http_version": "1.1",
                    "method": "GET",
                    "scheme": "http",
                    "path": "/app.js",
                    "raw_path": b"/app.js",
                    "query_string": b"",
                    "headers": [(b"accept-encoding", accept_encoding.encode("ascii"))] if accept_encoding else [],
                }

                async def receive():
                    return {"type": "http.request", "body": b"", "more_body": False}

                async def send(message):
                    if message["type"] == "http.response.start":
                        for k, v in message["headers"]:
                            headers_out[k.decode("latin1").lower()] = v.decode("latin1")

                await asgi_app(scope, receive, send)
                return headers_out

            identity_headers = asyncio.run(fetch(""))
            q0_headers = asyncio.run(fetch("gzip;q=0"))
            gzip_headers = asyncio.run(fetch("gzip"))

            # Counterexample 7a: client explicitly forbade gzip (q=0), yet server sent gzip
            self.assertEqual(q0_headers.get("content-encoding"), "gzip")
            # Counterexample 7b: identity and gzip representations share the exact same STRONG ETag
            self.assertFalse(identity_headers["etag"].startswith("W/"))
            self.assertEqual(gzip_headers.get("content-encoding"), "gzip")
            self.assertEqual(gzip_headers["etag"], identity_headers["etag"])

    # ------------------------------------------------------------------
    # CE-08: Duplicate result delivery prematurely clears pending/running while another task runs
    # backend/infinite_canvas/generation_output.py:151-171
    # ------------------------------------------------------------------
    def test_ce08_generation_output_duplicate_delivery_clears_pending_with_active_task(self) -> None:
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
        # Counterexample: pendingTasks is still non-empty (run-2), yet pending==0 and running==False!
        self.assertEqual(after_duplicate["pendingTasks"], [{"taskId": "run-2"}])
        self.assertEqual(after_duplicate["pending"], 0)
        self.assertFalse(after_duplicate["running"])

    # ------------------------------------------------------------------
    # CE-09: media_naming KeyError via public apply_generation_result_nodes + extension bugs
    # backend/infinite_canvas/media_naming.py:103, 141 + generation_output.py:69-71, 211
    # ------------------------------------------------------------------
    def test_ce09_media_naming_keyerror_and_extension_corruption(self) -> None:
        # 9a: Public API crashes with KeyError('name') when an output item has empty url
        node = {"id": "n1", "generationOperationId": "op1", "images": []}
        with self.assertRaises(KeyError) as ctx:
            generation_output.apply_generation_result_nodes(
                node,
                {"images": [{"url": "", "kind": "image"}]},
                [node],
                run_id="run-1",
                naming_state={},
            )
        self.assertEqual(ctx.exception.args, ("name",))

        # 9b: Name without dot turns entire stem ("photo") into extension ".photo"
        named_nodot = media_naming.generation_names(
            [{"url": "/assets/output/a", "kind": "image", "name": "photo"}],
            node,
            [node],
            {},
            "run-1",
        )
        self.assertTrue(named_nodot[0]["name"].endswith(".photo"))

        # 9c: Uppercase extension ".JPG" is silently rewritten to ".png"
        item = {"url": "/assets/output/b.JPG", "autoName": {"id": "id1", "prefix": "t2i", "extension": ".JPG"}}
        media_naming.MediaNameAllocator([], {}).assign(item)
        self.assertTrue(item["name"].endswith(".png"))

    # ------------------------------------------------------------------
    # CE-10: WorkspaceMediaCleanup silently skips ALL deletions under symlinked root
    # backend/infinite_canvas/media_cleanup.py:391, 438
    # ------------------------------------------------------------------
    def test_ce10_media_cleanup_skips_all_deletions_on_symlinked_root(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            real_root = Path(tmpdir).resolve() / "real_ws"
            link_root = Path(tmpdir).resolve() / "link_ws"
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

            # Counterexample: confirm() skips the candidate because path.resolve() != path!
            confirm_res = cleanup.confirm(link_root, "u1", scan_res["scan_id"], sqlite_authority=False)
            self.assertEqual(confirm_res["file_count"], 0)
            self.assertEqual(confirm_res["skipped_count"], 1)
            self.assertTrue(orphan.exists())

    # ------------------------------------------------------------------
    # CE-11: Frontend vs Backend custom image dimensions validation divergence
    # backend/infinite_canvas/image_dimensions.py:21 vs static/js/image-dimensions.js:11-23
    # ------------------------------------------------------------------
    def test_ce11_image_dimensions_frontend_backend_contract_divergence(self) -> None:
        limits = dict(image_dimensions.CUSTOM_IMAGE_DIMENSIONS)
        divergent_pairs = [
            (" 1024 ", "1024"),
            ("+1024", "1024"),
            ("1.024e3", "1024"),
            ("001024", "1024"),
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
                ["node", "-e", js_script, json.dumps({"pairs": divergent_pairs, "limits": limits})],
                cwd=str(REPO_ROOT),
                text=True,
            )
        )
        # Counterexample 11a: whitespace-only string considered active on frontend
        self.assertTrue(js_out["spaceActive"])
        # Counterexample 11b: every one of these passes frontend ("") yet fails backend!
        for (w, h), js_reason in zip(divergent_pairs, js_out["pairReasons"]):
            py_reason = image_dimensions.validate_custom_image_size(f"{w}x{h}", limits)
            self.assertEqual(js_reason, "")
            self.assertEqual(py_reason, "custom_size_integer")
        # Counterexample 11c: non-numeric "abc" yields different error codes
        self.assertEqual(js_out["alphaReason"], "positive")
        self.assertEqual(image_dimensions.validate_custom_image_size("abcx1024", limits), "custom_size_integer")

    # ------------------------------------------------------------------
    # CE-12: image_formats accepts bool count & non-positive / non-int frame_duration_ms
    # backend/infinite_canvas/image_formats.py:50, 57, 64
    # ------------------------------------------------------------------
    def test_ce12_image_formats_allows_bool_count_and_invalid_frame_duration(self) -> None:
        cap = {"parameters": image_formats.format_parameters(image_formats.IMAGE_FORMATS, svg_model="svg-v1")}
        # bool True == 1 passes both SVG and GIF count checks
        self.assertEqual(
            image_formats.validate_image_format(cap, {"output_format": "svg", "svg_model": "svg-v1", "count": True}),
            [],
        )
        # frame_duration_ms <= 0 or non-integer bypasses validation despite minimum: 20
        for bad_duration in (0, -20, "not-a-number"):
            self.assertEqual(
                image_formats.validate_image_format(
                    cap,
                    {
                        "output_format": "gif",
                        "count": True,
                        "frame_count": 9,
                        "frame_size": "512x512",
                        "frame_duration_ms": bad_duration,
                    },
                ),
                [],
            )


if __name__ == "__main__":
    unittest.main()

"""Property-based regression tests for historical backend bugs and proved invariants.

Uses deterministic seeded PRNGs + boundary generators (standard library unittest only)
so every property runs fast, offline, and reproducibly.
"""

from __future__ import annotations

import json
import random
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[1]
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import audit_public_history
from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()

import main  # noqa: E402, F401 - wires provider runtime ports for http_impl
from infinite_canvas import (
    agent_pairing,
    auth_system,
    canvas_realtime,
    cli_updates,
    generation_output,
    image_dimensions,
    image_formats,
    image_repair,
    layered_psd,
    media_cleanup,
    media_naming,
    node_references,
    realtime_presence,
    turso_workspace_lease,
)
from infinite_canvas.providers import http_impl
from infinite_canvas.turso_sqlite import TursoError


def _unpackbits(packed: bytes) -> bytes:
    """Reference Apple/Adobe PackBits decoder for round-trip verification."""
    out = bytearray()
    idx = 0
    total = len(packed)
    while idx < total:
        header = packed[idx]
        idx += 1
        if header <= 127:
            count = header + 1
            out.extend(packed[idx : idx + count])
            idx += count
        elif header >= 129:
            count = 257 - header
            out.extend(bytes([packed[idx]]) * count)
            idx += 1
    return bytes(out)


class TestPropertyBackendBugRegressions(unittest.TestCase):
    """Turn historical backend/script bug fixes and proved invariants into property tests."""

    def test_p1_extract_images_preserves_all_distinct_nested_outputs(self) -> None:
        rng = random.Random(171201)
        for trial in range(60):
            count = rng.randint(1, 8)
            urls = [f"https://cdn.example.com/gen/{trial}/img_{i}.png" for i in range(count)]
            payload: list = []
            for url in urls:
                shape = rng.randint(0, 3)
                if shape == 0:
                    payload.append({"url": url})
                elif shape == 1:
                    payload.append({"result": {"images": [{"image_url": url}]}})
                elif shape == 2:
                    payload.append({"data": [{"output": url}]})
                else:
                    payload.append(url)
            if urls:
                payload.append({"duplicate": urls[0]})
            extracted = http_impl.extract_images({"outputs": payload})
            extracted_urls = [item["value"] for item in extracted if item.get("type") == "url"]
            self.assertEqual(extracted_urls, urls)

    def test_p2_friendly_image_error_detail_preserves_diagnostics(self) -> None:
        rng = random.Random(20261026)
        gpt_models = ["gpt-image-2.5-sunburst", "gpt-image-2.6-flare"]
        for _ in range(80):
            model = rng.choice(gpt_models)
            limit = rng.choice([2048, 3840, 4096])
            raw = f"invalid size: longest edge must be less than or equal to {limit}"
            detail = http_impl.friendly_image_error_detail(raw, size="4096x4096", model=model)
            self.assertIsInstance(detail, str)
            self.assertTrue(detail.strip())
            # parse_error_payload_text preserves nested error diagnostics across JSON/text payloads
            msg = f"upstream timeout after {rng.randint(10, 300)}s"
            wrapped = json.dumps({"error": {"message": msg}})
            parsed = http_impl.parse_error_payload_text(wrapped)
            self.assertEqual(parsed["error"]["message"], msg)

    def test_p3_packbits_strict_roundtrip_and_no_noop_header(self) -> None:
        rng = random.Random(807955)
        boundary_rows = [
            b"",
            b"\x00",
            b"\xff" * 2,
            b"\xaa" * 3,
            b"\x55" * 127,
            b"\x55" * 128,
            b"\x55" * 129,
            b"\x55" * 300,
            bytes(range(256)),
            bytes(i % 251 for i in range(127)) + b"\x77\x77" + b"\x01\x02",
            b"".join(bytes([i % 256]) * 2 for i in range(140)),
        ]
        for row in boundary_rows:
            packed = layered_psd._packbits(row)
            self.assertEqual(_unpackbits(packed), row)
        for _ in range(120):
            length = rng.randint(1, 512)
            row = bytearray()
            while len(row) < length:
                if rng.random() < 0.35:
                    run_len = rng.randint(2, 140)
                    row.extend(bytes([rng.randint(0, 255)]) * min(run_len, length - len(row)))
                else:
                    row.append(rng.randint(0, 255))
            raw = bytes(row)
            packed = layered_psd._packbits(raw)
            self.assertEqual(_unpackbits(packed), raw)

    def test_p3_psd_layer_order_matches_z_index_bottom_to_top(self) -> None:
        rng = random.Random(831625)
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            for trial in range(12):
                width, height = rng.randint(4, 16), rng.randint(4, 16)
                layer_count = rng.randint(2, 5)
                z_indices = rng.sample(range(-20, 20), layer_count)
                items = []
                paths = {}
                for idx, z_val in enumerate(z_indices):
                    role = "base" if idx == 0 else "layer"
                    rel = f"/assets/output/t{trial}_{idx}.png"
                    fp = root / f"t{trial}_{idx}.png"
                    color = (
                        rng.randint(0, 255),
                        rng.randint(0, 255),
                        rng.randint(0, 255),
                        255 if role == "base" else rng.randint(64, 255),
                    )
                    Image.new("RGBA", (width, height), color).save(fp)
                    paths[rel] = fp
                    items.append({
                        "role": role,
                        "name": f"图层_{idx}_z{z_val}",
                        "z_index": z_val,
                        "hidden": False,
                        "absolute_bbox": [0, 0, width, height],
                        "media": {"url": rel},
                    })
                canvas = {
                    "nodes": [{
                        "id": "decomp-1",
                        "type": "smart-layer-decomposition",
                        "layerDecompositionManifest": {
                            "manifest_version": 1,
                            "canvas_width": width,
                            "canvas_height": height,
                        },
                        "layerDecompositionItems": items,
                    }]
                }
                result = layered_psd.build_layer_decomposition_psd(
                    canvas, "decomp-1", resolve_media=lambda url: paths.get(url)
                )
                data = result.content
                self.assertTrue(data.startswith(b"8BPS\x00\x01"))
                self.assertTrue(result.filename.endswith(".psd"))
                expected_names = [
                    item["name"] for item in sorted(items, key=lambda it: it["z_index"])
                ]
                positions = [
                    data.index(name.encode("utf-16-be")) for name in expected_names
                ]
                self.assertEqual(positions, sorted(positions))

    def test_p4_media_cleanup_protects_legacy_unicode_and_truncated_backup_refs(self) -> None:
        rng = random.Random(610010)
        for trial in range(30):
            filename = f"legacy_图_{trial}_{rng.randint(100, 999)}.png"
            variants = [
                f"/assets/output/{filename}",
                f"![img](/assets/uploads/{filename})",
                f"&quot;/assets/input/{filename}&quot;",
                f"https://local.test/assets/output/{filename}?v=1#hash",
            ]
            for variant in variants:
                tokens = media_cleanup.WorkspaceMediaCleanup._tokens(variant)
                self.assertIn(filename.casefold(), tokens)
            truncated = f'{{"nodes":[{{"url":"/assets/output/{filename}"}}'
            closed = media_cleanup.WorkspaceMediaCleanup._close_backup_containers(truncated)
            parsed = json.loads(closed)
            self.assertEqual(parsed["nodes"][0]["url"], f"/assets/output/{filename}")

    def test_p5_generation_output_target_guard_and_slot_partition(self) -> None:
        rng = random.Random(38688)
        for trial in range(80):
            orig_id = f"node-{trial}"
            orig_op = f"op-{trial}"
            node = {
                "id": orig_id,
                "generationOperationId": orig_op,
                "images": [{"url": "/assets/output/existing.png", "kind": "image", "name": "user-kept.png"}],
                "pending": 1,
                "running": True,
                "pendingTasks": [{"taskId": f"run-{trial}"}],
            }
            malicious_changes = {
                "id": "hijacked-id",
                "generationOperationId": "hijacked-op",
                "images": [
                    {"url": "/assets/output/existing.png", "kind": "image", "name": "overwrite-attempt.png"},
                    {"url": f"/assets/output/new_{trial}.png", "kind": "image"},
                ],
                "pending": 0,
                "running": False,
            }
            updated = generation_output.apply_generation_node_changes(
                node, malicious_changes, run_id=f"run-{trial}"
            )
            self.assertEqual(updated["id"], orig_id)
            self.assertEqual(updated["generationOperationId"], orig_op)
            urls = [item["url"] for item in updated["images"]]
            self.assertIn("/assets/output/existing.png", urls)
            self.assertIn(f"/assets/output/new_{trial}.png", urls)
            existing_entry = next(i for i in updated["images"] if i["url"] == "/assets/output/existing.png")
            self.assertEqual(existing_entry["name"], "user-kept.png")

            slot_count = rng.randint(2, 6)
            output_count = rng.randint(slot_count, slot_count + 3)
            run_id = f"batch-run-{trial}"
            batch_id = f"batch-{trial}"
            peers = [
                {
                    "id": f"slot-{idx}",
                    "generationBatchId": batch_id,
                    "generationOperationId": orig_op,
                    "generationSlotCount": slot_count,
                    "generationSlotIndex": idx,
                    "pending": 1,
                    "running": True,
                    "pendingTasks": [{"taskId": run_id, "generationSlotCount": slot_count}],
                    "images": [],
                }
                for idx in range(slot_count)
            ]
            incoming = [{"url": f"/assets/output/b_{trial}_{k}.png", "kind": "image"} for k in range(output_count)]
            result_nodes = generation_output.apply_generation_result_nodes(
                peers[0],
                {"images": incoming, "pending": 0, "running": False},
                peers,
                run_id=run_id,
                naming_state={},
            )
            self.assertEqual(len(result_nodes), slot_count)
            collected_urls = []
            for idx, rnode in enumerate(result_nodes):
                if idx < slot_count - 1:
                    self.assertEqual(len(rnode["images"]), 1)
                else:
                    self.assertEqual(len(rnode["images"]), output_count - (slot_count - 1))
                collected_urls.extend(img["url"] for img in rnode["images"])
            self.assertEqual(collected_urls, [item["url"] for item in incoming])

    def test_p6_media_naming_monotonic_idempotent_and_protects_user_renames(self) -> None:
        rng = random.Random(19046)
        prefixes = sorted(media_naming.PREFIXES)
        for trial in range(50):
            prefix = rng.choice(prefixes)
            seed_num = rng.randint(1, 500)
            existing_nodes = [{"images": [{"url": "/a.png", "name": f"{prefix}-{seed_num:02d}.png"}]}]
            state: dict = {}
            allocator = media_naming.MediaNameAllocator(existing_nodes, state)
            seen_numbers = set()
            count = rng.randint(2, 10)
            items = []
            for idx in range(count):
                item = {
                    "url": f"/assets/output/{trial}_{idx}.png",
                    "autoName": {"id": f"id-{trial}-{idx}", "prefix": prefix, "extension": ".png"},
                }
                allocator.assign(item)
                items.append(item)
                allocated = state["media_names"]["allocations"][f"{prefix}:id-{trial}-{idx}"]
                self.assertGreater(allocated, seed_num)
                self.assertNotIn(allocated, seen_numbers)
                seen_numbers.add(allocated)

            snapshot_names = [it["name"] for it in items]
            for it in items:
                allocator.assign(it)
            self.assertEqual([it["name"] for it in items], snapshot_names)

            items[0]["name"] = f"custom_hero_{trial}.png"
            allocator.assign(items[0])
            self.assertEqual(items[0]["name"], f"custom_hero_{trial}.png")

    def test_p7_node_references_cross_language_roundtrip_and_limits(self) -> None:
        rng = random.Random(19102)
        alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.~:/?#[]@!$&'()*+,;=中文节点 "
        cases = []
        for _ in range(60):
            workspace_id = "".join(rng.choice(alphabet) for _ in range(rng.randint(1, 20))).strip() or "ws1"
            canvas_id = "".join(rng.choice(alphabet) for _ in range(rng.randint(1, 24))).strip() or "c1"
            raw_ids = [
                ("".join(rng.choice(alphabet) for _ in range(rng.randint(1, 18))).strip() or f"n{k}")
                for k in range(rng.randint(1, 8))
            ]
            if len(raw_ids) >= 2:
                raw_ids.append(raw_ids[0])
            cases.append({"workspace_id": workspace_id, "canvas_id": canvas_id, "node_ids": raw_ids})

        js_script = """
        const mod = require('./static/js/smart-canvas/node-reference.js');
        const cases = JSON.parse(process.argv[1]);
        const formatted = cases.map(c => mod.format(c));
        process.stdout.write(JSON.stringify(formatted));
        """
        out = subprocess.check_output(
            ["node", "-e", js_script, json.dumps(cases)],
            cwd=str(REPO_ROOT),
            text=True,
        )
        formatted_list = json.loads(out)
        for case, formatted in zip(cases, formatted_list):
            parsed = node_references.parse_reference(formatted)
            expected_dedup = list(dict.fromkeys(case["node_ids"]))
            self.assertEqual(parsed["workspace_id"], case["workspace_id"])
            self.assertEqual(parsed["canvas_id"], case["canvas_id"])
            self.assertEqual(parsed["node_ids"], expected_dedup)

        for ctrl in ["\x00", "\n", "\r", "\t", "\x1f", "\x7f"]:
            with self.assertRaises(node_references.NodeReferenceError):
                node_references.parse_reference(f"Reroll workspace=ws1 canvas=c1 nodes=n1{ctrl}")
        too_many = "Reroll workspace=ws1 canvas=c1 nodes=" + ",".join(f"n{i}" for i in range(node_references.MAX_NODES + 1))
        with self.assertRaises(node_references.NodeReferenceError):
            node_references.parse_reference(too_many)
        too_long = "Reroll workspace=ws1 canvas=c1 nodes=" + ("a" * (node_references.MAX_REFERENCE_BYTES + 10))
        with self.assertRaises(node_references.NodeReferenceError):
            node_references.parse_reference(too_long)

    def test_p8_custom_image_dimensions_boundaries(self) -> None:
        rng = random.Random(62656)
        limits = dict(image_dimensions.CUSTOM_IMAGE_DIMENSIONS)
        for _ in range(150):
            w = rng.randint(1, 5000)
            h = rng.randint(1, 5000)
            err = image_dimensions.validate_custom_image_size(f"{w}x{h}", limits)
            in_bounds = (
                min(w, h) > 0
                and max(w, h) <= limits["maximum_edge"]
                and w % limits["multiple"] == 0
                and h % limits["multiple"] == 0
                and max(w, h) <= min(w, h) * limits["maximum_aspect"]
                and limits["minimum_pixels"] <= w * h <= limits["maximum_pixels"]
            )
            if in_bounds:
                self.assertEqual(err, "")
            else:
                self.assertNotEqual(err, "")

    def test_p9_image_repair_feather_symmetry_monotonicity_and_js_parity(self) -> None:
        rng = random.Random(55914)
        samples = [(rng.randint(6, 40), rng.randint(6, 40), rng.choice([0, 4, 9, 15, 24])) for _ in range(15)]
        js_script = """
        const fs = require('fs');
        const vm = require('vm');
        const ctx = { Math, Array, Object, Uint8ClampedArray, parseFloat };
        ctx.window = ctx; ctx.globalThis = ctx;
        vm.runInNewContext(fs.readFileSync('static/js/smart-canvas/image-repair-geometry.js', 'utf8'), ctx);
        const geo = ctx.SmartCanvasModules.imageRepairGeometry;
        const samples = JSON.parse(process.argv[1]);
        const out = samples.map(([w, h, f]) => Array.from(geo.featherAlpha(w, h, f)));
        process.stdout.write(JSON.stringify(out));
        """
        js_results = json.loads(
            subprocess.check_output(["node", "-e", js_script, json.dumps(samples)], cwd=str(REPO_ROOT), text=True)
        )
        for (w, h, feather), js_alpha in zip(samples, js_results):
            img = Image.new("RGBA", (w, h), (120, 80, 200, 255))
            py_alpha = list(image_repair.feather_alpha(img, feather, version=2).getchannel("A").tobytes())
            self.assertEqual(py_alpha, js_alpha)
            for y in range(h):
                for x in range(w):
                    val = py_alpha[y * w + x]
                    self.assertEqual(val, py_alpha[y * w + (w - 1 - x)])
                    self.assertEqual(val, py_alpha[(h - 1 - y) * w + x])
                    if x + 1 <= (w - 1) // 2:
                        self.assertLessEqual(val, py_alpha[y * w + (x + 1)])
                    if feather == 0 or (min(x + 0.5, w - x - 0.5) >= feather / 2 and min(y + 0.5, h - y - 0.5) >= feather / 2):
                        self.assertEqual(val, 255)

    def test_p9_image_repair_validate_recipe_guarantees_non_empty_intersection(self) -> None:
        rng = random.Random(71718)
        for _ in range(100):
            w = rng.randint(10, 4000)
            h = rng.randint(10, 4000)
            bx = rng.randint(-500, w + 500)
            by = rng.randint(-500, h + 500)
            bw = rng.randint(1, 2000)
            bh = rng.randint(1, 2000)
            recipe_in = {
                "version": 2,
                "width": w,
                "height": h,
                "source": {"url": "/assets/input/src.png"},
                "patch": {"url": "/assets/output/patch.png"},
                "crop": {"x": 0, "y": 0, "width": min(w, 100), "height": min(h, 100)},
                "transform": {"x": bx, "y": by, "width": bw, "height": bh},
                "feather": 0,
            }
            intersects = bx < w and by < h and (bx + bw) > 0 and (by + bh) > 0
            if intersects:
                validated = image_repair.validate_recipe(recipe_in)
                t = validated["transform"]
                self.assertLess(max(0, t["x"]), min(w, t["x"] + t["width"]))
                self.assertLess(max(0, t["y"]), min(h, t["y"] + t["height"]))
            else:
                with self.assertRaises(image_repair.ImageRepairError):
                    image_repair.validate_recipe(recipe_in)

    def test_p10_workspace_lease_monotonic_epoch_and_strict_fencing(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = Path(tmpdir) / "lease.db"

            def connect():
                conn = sqlite3.connect(str(db_path))
                conn.isolation_level = None
                return conn

            with connect() as conn:
                conn.executescript(turso_workspace_lease.LEASE_SCHEMA)
                conn.execute(
                    "INSERT INTO reroll_workspace_lease (workspace_id, binding_id, state, owner, epoch, expires_at) "
                    "VALUES ('ws1', 'b1', 'active', '', 0, 0)"
                )

            previous_epoch = 0
            previous_fences = []
            for _ in range(8):
                lease = turso_workspace_lease.WorkspaceLease(connect, workspace_id="ws1", binding_id="b1", ttl_seconds=30)
                fence = lease.acquire()
                self.assertGreater(fence.epoch, previous_epoch)
                previous_epoch = fence.epoch
                fence_again = lease.acquire()
                self.assertEqual(fence_again.epoch, fence.epoch)
                rival = turso_workspace_lease.WorkspaceLease(connect, workspace_id="ws1", binding_id="b1", ttl_seconds=30)
                with self.assertRaises(TursoError):
                    rival.acquire()
                for old_fence in previous_fences:
                    with self.assertRaises(TursoError):
                        with old_fence.transaction(connect):
                            pass
                with fence.transaction(connect):
                    pass
                previous_fences.append(fence)
                lease.release()
                with self.assertRaises(TursoError):
                    lease.acquire()

    def test_p11_agent_pairing_single_use_rbac_and_rate_limits(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            auth = auth_system.AuthSystem(Path(tmpdir) / "auth.db")
            created_admin = auth.create_initial_admin(username="admin", password="StrongPassword123!")
            pairing = agent_pairing.AgentPairing(auth)
            admin = created_admin["user"] if isinstance(created_admin, dict) and "user" in created_admin else created_admin
            viewer = {"id": "u-view", "username": "viewer", "role": "viewer", "status": "active"}

            for bad in ["short", "G" * 64, "a" * 63, "a" * 65, "", "raw-secret-token"]:
                with self.assertRaises(ValueError):
                    pairing.start(bad, "Codex", "127.0.0.1")

            created = []
            for idx in range(5):
                digest = f"{idx:064x}"
                rec = pairing.start(digest, f"Agent {idx}", "10.0.0.1")
                self.assertEqual(pairing.start(digest, f"Agent {idx}", "10.0.0.1")["id"], rec["id"])
                created.append(rec)
            with self.assertRaises(ValueError) as ctx:
                pairing.start(f"{99:064x}", "Overflow", "10.0.0.1")
            self.assertEqual(str(ctx.exception), "pairing_rate_limited")

            with self.assertRaises(PermissionError):
                pairing.pending(viewer)
            with self.assertRaises(PermissionError):
                pairing.decide(viewer, created[0]["id"], True)

            self.assertEqual(pairing.decide(admin, created[0]["id"], True)["state"], "approved")
            for second_action in (True, False):
                with self.assertRaises(ValueError) as ctx:
                    pairing.decide(admin, created[0]["id"], second_action)
                self.assertEqual(str(ctx.exception), "pairing_closed")
            self.assertEqual(pairing.decide(admin, created[1]["id"], False)["state"], "denied")
            with self.assertRaises(ValueError):
                pairing.decide(admin, created[1]["id"], True)

    def test_p12_cli_updates_version_total_preorder(self) -> None:
        rng = random.Random(763094)
        versions = []
        for _ in range(45):
            major, minor, patch = rng.randint(0, 5), rng.randint(0, 12), rng.randint(0, 20)
            pre = rng.choice(["", "-alpha.1", "-alpha.2", "-alpha.10", "-beta.1", "-rc.1", "-rc.2"])
            versions.append(f"v{major}.{minor}.{patch}{pre}")

        for left in versions:
            self.assertEqual(cli_updates.compare_versions(left, left), 0)
            core = left.split("-")[0]
            if "-" in left:
                self.assertEqual(cli_updates.compare_versions(core, left), 1)
                self.assertEqual(cli_updates.compare_versions(left, core), -1)

        for _ in range(300):
            first, second, third = rng.choice(versions), rng.choice(versions), rng.choice(versions)
            ab = cli_updates.compare_versions(first, second)
            ba = cli_updates.compare_versions(second, first)
            self.assertEqual(ab, -ba)
            bc = cli_updates.compare_versions(second, third)
            ac = cli_updates.compare_versions(first, third)
            if ab <= 0 and bc <= 0:
                self.assertLessEqual(ac, 0)
            if ab < 0 and bc <= 0:
                self.assertEqual(ac, -1)

    def test_p13_github_noreply_email_policy(self) -> None:
        rng = random.Random(77762)
        for _ in range(50):
            uid = rng.randint(1, 999_999_999)
            user = f"user{rng.randint(1, 9999)}"
            for domain in (b"@users.noreply.github.com", b"@USERS.NOREPLY.GITHUB.COM"):
                self.assertTrue(audit_public_history.allowed_commit_email(f"{uid}+{user}".encode() + domain))
            for external in (b"alice@corp.internal", b"dev@gmail.com", b"me@company.org"):
                self.assertFalse(audit_public_history.allowed_commit_email(external))

    def test_p14_presence_interval_bounds_and_canvas_realtime_monotonic_seq(self) -> None:
        for val in range(50, 501, 25):
            self.assertEqual(
                realtime_presence.configured_presence_update_interval({
                    realtime_presence.PRESENCE_UPDATE_INTERVAL_ENV: str(val)
                }),
                val,
            )
        for bad in ["-10", "0", "49", "501", "abc", ""]:
            with self.assertRaises(ValueError):
                realtime_presence.configured_presence_update_interval({
                    realtime_presence.PRESENCE_UPDATE_INTERVAL_ENV: bad
                })

        canvas = {"id": "c-prop", "title": "Prop", "nodes": [], "connections": []}
        canvas_realtime.enable_realtime(canvas)
        last_rev = int(canvas.get("revision") or 0)
        for step in range(25):
            op_id = f"op-create-{step:05d}"
            changes = {
                "node_creates": [{
                    "id": f"n-{step}",
                    "type": "smart-text",
                    "x": step * 50,
                    "y": step * 20,
                    "w": 200,
                    "h": 80,
                    "text": f"hello {step}",
                }]
            }
            res = canvas_realtime.apply_operation(
                canvas,
                {
                    "kind": "mutation",
                    "operation_id": op_id,
                    "client_id": "cli-prop",
                    "base_revision": last_rev,
                    "changes": changes,
                },
                "u1",
            )
            self.assertEqual(res.revision, last_rev + 1)
            self.assertFalse(res.duplicate)
            last_rev = res.revision
            # Exact replay of identical payload is strictly idempotent
            replay = canvas_realtime.apply_operation(
                canvas,
                {
                    "kind": "mutation",
                    "operation_id": op_id,
                    "client_id": "cli-prop",
                    "base_revision": last_rev - 1,
                    "changes": changes,
                },
                "u1",
            )
            self.assertTrue(replay.duplicate)
            self.assertEqual(replay.revision, last_rev)
            # Reusing the same operation_id with mutated payload must be rejected
            with self.assertRaises(canvas_realtime.CanvasRealtimeError):
                canvas_realtime.apply_operation(
                    canvas,
                    {
                        "kind": "mutation",
                        "operation_id": op_id,
                        "client_id": "cli-prop",
                        "base_revision": last_rev - 1,
                        "changes": {"node_creates": [{"id": f"n-{step}", "type": "smart-text", "text": "tampered"}]},
                    },
                    "u1",
                )
        snap = canvas_realtime.public_snapshot(canvas)
        self.assertNotIn("_realtime", snap)
        self.assertEqual(len(snap["nodes"]), 25)

    def test_p15_image_formats_conflict_and_gif_sheet_geometry(self) -> None:
        rng = random.Random(90404)
        cap = {"parameters": image_formats.format_parameters(image_formats.IMAGE_FORMATS, svg_model="svg-v1")}
        for fmt in image_formats.IMAGE_FORMATS:
            errs = image_formats.validate_image_format(cap, {"output_format": fmt, "transparent_png": True})
            codes = {(e["field"], e["code"]) for e in errs}
            if fmt in {"png", "webp"}:
                self.assertNotIn(("transparent_png", "image_format_conflict"), codes)
            else:
                self.assertIn(("transparent_png", "image_format_conflict"), codes)

            comp_errs = image_formats.validate_image_format(cap, {"output_format": fmt, "output_compression": 80})
            comp_fields = {e["field"] for e in comp_errs}
            if fmt in {"jpeg", "webp"}:
                self.assertNotIn("output_compression", comp_fields)
            else:
                self.assertIn("output_compression", comp_fields)

        for _ in range(80):
            frames = rng.randint(2, 16)
            fw = rng.choice([128, 256, 384, 512, 768, 1024, 1500, 2048])
            fh = rng.choice([128, 256, 384, 512, 768, 1024, 1500, 2048])
            errs = image_formats.validate_image_format(
                cap,
                {"output_format": "gif", "frame_count": frames, "frame_size": f"{fw}x{fh}", "frame_duration_ms": 200},
            )
            cols, rows = (4, 2) if frames <= 8 else (3, 3) if frames == 9 else (4, 3) if frames <= 12 else (4, 4)
            expected_valid = False
            if fw % 16 == 0 and fh % 16 == 0:
                for col_count, row_count in ((cols, rows), (rows, cols)):
                    sw, sh = fw * col_count, fh * row_count
                    if max(sw, sh) <= 3840 and sw * sh <= 8_294_400 and max(sw, sh) <= 3 * min(sw, sh):
                        expected_valid = True
            self.assertEqual(len(errs) == 0, expected_valid)


if __name__ == "__main__":
    unittest.main()

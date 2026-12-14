import json
import os
import stat
import subprocess
import sys
import tempfile
import textwrap
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from uuid import UUID, uuid4

from infinite_canvas.host_identity import load_host_identity


class HostIdentityTests(unittest.TestCase):
    def setUp(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        self.state = Path(temporary) / "state"
        self.identity_file = self.state / "host-identity.json"

    def test_first_load_persists_a_uuid4_and_second_load_leaves_it_unchanged(self):
        first = load_host_identity(self.state, environment={})
        original = self.identity_file.read_bytes()
        saved = json.loads(original)

        self.assertEqual(1, saved["version"])
        self.assertEqual(4, UUID(saved["team_id"]).version)
        self.assertEqual(first.team_id, saved["team_id"])
        self.assertEqual("", saved["team_name"])
        self.assertIsNotNone(datetime.fromisoformat(saved["updated_at"]).tzinfo)
        if os.name == "posix":
            self.assertEqual(0o600, stat.S_IMODE(self.identity_file.stat().st_mode))

        with patch("infinite_canvas.host_identity.os.replace") as replace:
            second = load_host_identity(self.state, environment={})
        replace.assert_not_called()
        self.assertEqual(first, second)
        self.assertEqual(original, self.identity_file.read_bytes())

    def test_environment_updates_are_persisted_and_blank_values_keep_them(self):
        first = load_host_identity(self.state, environment={})
        override_id = str(uuid4())
        environment = {
            "INFINITE_CANVAS_TEAM_ID": f"  {override_id.upper()}  ",
            "INFINITE_CANVAS_TEAM_NAME": "  视觉团队  ",
        }
        with patch.dict(os.environ, environment):
            updated = load_host_identity(self.state)

        self.assertNotEqual(first.team_id, updated.team_id)
        self.assertEqual((override_id, "视觉团队"), (updated.team_id, updated.team_name))
        self.assertEqual(updated, load_host_identity(self.state, environment={}))
        for value in ("", "  ", "not-a-uuid", "00000000-0000-1000-8000-000000000000"):
            with self.subTest(value=value):
                self.assertEqual(updated, load_host_identity(self.state, environment={
                    "INFINITE_CANVAS_TEAM_ID": value,
                    "INFINITE_CANVAS_TEAM_NAME": "  ",
                }))

        renamed = load_host_identity(self.state, environment={
            "INFINITE_CANVAS_TEAM_ID": "invalid",
            "INFINITE_CANVAS_TEAM_NAME": "新名字",
        })
        self.assertEqual(override_id, renamed.team_id)
        self.assertEqual("新名字", renamed.team_name)
        self.assertEqual(renamed, load_host_identity(self.state, environment={}))

    def test_invalid_environment_and_corrupt_record_generate_a_uuid4(self):
        self.state.mkdir()
        self.identity_file.write_bytes(b"malformed json")
        identity = load_host_identity(self.state, environment={
            "INFINITE_CANVAS_TEAM_ID": "invalid",
        })

        self.assertEqual(4, UUID(identity.team_id).version)
        self.assertEqual(identity, load_host_identity(self.state, environment={}))

    def test_partial_record_retains_its_valid_team_id(self):
        saved_id = str(uuid4())
        self.state.mkdir()
        self.identity_file.write_text(json.dumps({"version": 1, "team_id": saved_id}))

        identity = load_host_identity(self.state, environment={})

        self.assertEqual(saved_id, identity.team_id)
        self.assertEqual("", identity.team_name)
        self.assertIsNotNone(datetime.fromisoformat(identity.updated_at).tzinfo)

    @unittest.skipUnless(os.name == "posix", "POSIX file modes required")
    def test_loading_repairs_loose_file_permissions_without_changing_identity(self):
        identity = load_host_identity(self.state, environment={})
        self.identity_file.chmod(0o644)

        self.assertEqual(identity, load_host_identity(self.state, environment={}))
        self.assertEqual(0o600, stat.S_IMODE(self.identity_file.stat().st_mode))

    def test_failed_write_or_replace_preserves_the_previous_file_and_cleans_up(self):
        previous = load_host_identity(self.state, environment={})
        original = self.identity_file.read_bytes()
        environment = {"INFINITE_CANVAS_TEAM_NAME": "Changed"}

        for operation in ("fsync", "replace"):
            with self.subTest(operation=operation), patch(
                f"infinite_canvas.host_identity.os.{operation}",
                side_effect=OSError("simulated write failure"),
            ):
                with self.assertRaisesRegex(OSError, "simulated write failure"):
                    load_host_identity(self.state, environment=environment)
                self.assertEqual(original, self.identity_file.read_bytes())
                self.assertEqual([], list(self.state.glob("*.tmp")))

        self.assertEqual(previous, load_host_identity(self.state, environment={}))
        updated = load_host_identity(self.state, environment=environment)
        self.assertEqual("Changed", updated.team_name)

    def test_concurrent_processes_agree_on_the_first_persisted_identity(self):
        program = textwrap.dedent("""
            import os
            import sys
            import time
            from unittest.mock import patch
            from infinite_canvas.host_identity import load_host_identity

            replace = os.replace

            def delayed_replace(source, destination):
                time.sleep(0.25)
                replace(source, destination)

            with patch('infinite_canvas.host_identity.os.replace', delayed_replace):
                identity = load_host_identity(sys.argv[1], environment={})
            print(identity.team_id)
        """)

        def load_in_process(_):
            return subprocess.check_output(
                [sys.executable, "-c", program, str(self.state)],
                text=True,
                timeout=20,
            ).strip()

        with ThreadPoolExecutor(max_workers=4) as executor:
            observed = set(executor.map(load_in_process, range(4)))

        self.assertEqual({load_host_identity(self.state, environment={}).team_id}, observed)

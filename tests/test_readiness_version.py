"""Product versions shared by release preparation and native installers."""

import datetime
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import readiness_version as versions


class ReleaseVersionTests(unittest.TestCase):
    def test_versions_are_ordered_on_all_platforms(self):
        cases = [
            ("2000.01.01.1", 2000010101, "0.1.101", "2000.101.1"),
            ("2024.02.29.99", 2024022999, "24.2.2999", "2024.229.99"),
            ("2026.01.02.1", 2026010201, "26.1.201", "2026.102.1"),
            ("2026.12.14.2", 2026121402, "26.12.1402", "2026.1214.2"),
            ("2026.12.31.99", 2026123199, "26.12.3199", "2026.1231.99"),
            ("2027.01.01.1", 2027010101, "27.1.101", "2027.101.1"),
            ("2255.12.31.99", 2255123199, "255.12.3199", "2255.1231.99"),
        ]
        for value, number, semver, mac in cases:
            with self.subTest(value=value):
                self.assertEqual(versions.release_sequence(value), number)
                self.assertEqual(versions.semver_mapped(value), semver)
                self.assertEqual(versions.mac_bundle_version(value), mac)

    def test_rejects_malformed_or_out_of_range_versions(self):
        for value in (
            "1999.12.31.1", "2256.01.01.1", "2100.02.29.1", "2026.04.31.1", "2026.00.14.1",
            "2026.12.14.100", "2026.12.14.0", "2026.12.14.01", "2026.1.14.1", "2026.12.3.1",
            "2026.12.14.1 ", "２０２６.12.14.1", "2026.12.14.1\n", "0.1.0", "2026.12.14.1.0",
        ):
            with self.subTest(value=value), self.assertRaises(ValueError):
                versions.version(value)

    def test_next_version_crosses_day_month_and_year_in_shanghai(self):
        for current, today, expected in (
            ("2026.01.01.98", "2026-01-01", "2026.01.01.99"),
            ("2026.01.01.99", "2026-01-02", "2026.01.02.1"),
            ("2026.01.31.99", "2026-02-01", "2026.02.01.1"),
            ("2026.12.31.99", "2026-12-31T16:00:00+00:00", "2027.01.01.1"),
        ):
            with self.subTest(current=current):
                self.assertEqual(versions.next_version(current, datetime.datetime.fromisoformat(today)), expected)

    def fixture(self, value):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        (root / "static").mkdir()
        (root / "VERSION").write_text(value + "\n", encoding="utf-8")
        (root / "static/update-notes.json").write_text(json.dumps({"version": value}), encoding="utf-8")
        return root

    def test_overflow_never_modifies_either_file(self):
        root = self.fixture("2255.12.31.99")
        files = [root / "VERSION", root / "static/update-notes.json"]
        before = [path.read_bytes() for path in files]
        for args in (["--next"], ["--prepare", "2255.12.31.100"], ["--prepare", "2256.01.01.1"]):
            result = subprocess.run([sys.executable, versions.__file__, *args], cwd=root, capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(b"invalid release version", result.stderr)
            self.assertEqual([path.read_bytes() for path in files], before)

    def test_preflight_and_base_validate_both_versions(self):
        invalid = self.fixture("2026.12.14.100")
        with self.assertRaises(ValueError):
            versions.validate_release(invalid)
        valid = self.fixture("2026.12.15.1")
        with patch("subprocess.check_output", return_value="2026.12.14.100\n"):
            with self.assertRaises(ValueError):
                versions.verify(valid, "HEAD")
        with patch("subprocess.check_output", return_value="2026.12.14.99\n"):
            versions.verify(valid, "HEAD")
        (valid / "static/update-notes.json").write_text('{"version":"2026.12.13.1"}', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "mismatch"):
            versions.validate_release(valid)

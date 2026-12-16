"""Run local stand-ins without using a real provider or a login shell."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from infinite_canvas.cli_updates import CodexAdapter
from infinite_canvas.providers import cli_impl, http_impl


@unittest.skipIf(os.name == "nt", "POSIX executable fixtures")
class DesktopCliPathTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        root = self.enterContext(tempfile.TemporaryDirectory())
        self.home = Path(root)
        self.bin = self.home / ".local/bin"
        self.bin.mkdir(parents=True)
        self.original = self.home / "original"
        self.original.mkdir()
        self.enterContext(patch.dict(os.environ, {"HOME": root, "PATH": str(self.original)}, clear=True))
        self.enterContext(patch.object(sys, "platform", "darwin"))
        ports = SimpleNamespace(BASE_DIR=root, read_api_env_value=lambda key: "")
        self.enterContext(cli_impl.bind_ports(ports))
        self.enterContext(http_impl.bind_ports(ports))

    def executable(self, name, contents):
        path = self.bin / name
        path.write_text(contents)
        path.chmod(0o700)
        return str(path)

    async def test_codex_status_help_exec_and_update_check_find_node_in_desktop_launch(self):
        # npm launchers use /usr/bin/env, so locating the launcher alone is insufficient.
        codex = self.executable("codex", "#!/usr/bin/env node\n")
        helper = self.executable("gpt-image-2-skill", "#!/usr/bin/env node\n")
        self.executable("node", """#!/bin/sh
case "$2" in
    --version) echo 'codex-cli 1.2.3' ;;
    login) echo 'Logged in using ChatGPT' >&2 ;;
    --help) echo 'usage fixture' ;;
    exec) echo 'answer fixture' ;;
    *) exit 2 ;;
esac
""")
        status = await cli_impl.codex_status()
        self.assertTrue(status["installed"])
        self.assertTrue(status["logged_in"])
        self.assertEqual(codex, status["path"])
        self.assertEqual(helper, status["image2_helper_path"])
        self.assertEqual("usage fixture", (await cli_impl.codex_help(SimpleNamespace(command="")))["text"])
        reply = await http_impl.run_codex_cli("fixture", timeout=5, output_last_message=False)
        self.assertEqual("answer fixture", reply["text"])
        adapter = CodexAdapter("codex", "Codex", cli_impl.codex_cli_executable, "", "")
        self.assertEqual("1.2.3", adapter.local()["version"])
        self.assertEqual(str(self.original), os.environ["PATH"])

    async def test_dreamina_version_and_antigravity_before_legacy_gemini(self):
        dreamina = self.executable("dreamina", "#!/bin/sh\necho 'dreamina 1.4.22'\n")
        self.assertEqual(dreamina, cli_impl.jimeng_cli_executable())
        version, _ = await cli_impl.jimeng_cli_version()
        self.assertEqual((1, 4, 22), version)
        agy = self.executable("agy", "#!/bin/sh\nexit 0\n")
        gemini = self.original / "gemini"
        gemini.write_text("#!/bin/sh\nexit 0\n")
        gemini.chmod(0o700)
        self.assertEqual(agy, cli_impl.gemini_cli_executable())

    def test_explicit_settings_and_original_path_keep_priority(self):
        for name, setting, lookup in (
            ("codex", "CODEX_BIN", cli_impl.codex_cli_executable),
            ("gpt-image-2-skill", "GPT_IMAGE_2_SKILL_BIN", cli_impl.gpt_image_2_skill_executable),
            ("dreamina", "DREAMINA_BIN", cli_impl.jimeng_native_cli_executable),
            ("agy", "AGY_BIN", cli_impl.gemini_cli_executable),
        ):
            with self.subTest(name=name):
                self.executable(name, "#!/bin/sh\nexit 0\n")
                preferred = self.original / name
                preferred.write_text("#!/bin/sh\nexit 0\n")
                preferred.chmod(0o700)
                self.assertEqual(str(preferred), lookup())
                with patch.dict(os.environ, {setting: "/explicit/tool"}):
                    self.assertEqual("/explicit/tool", lookup())

    def test_other_platforms_do_not_gain_mac_search_directories(self):
        self.executable("codex", "#!/bin/sh\nexit 0\n")
        with patch.object(sys, "platform", "linux"):
            self.assertEqual("", cli_impl.codex_cli_executable())

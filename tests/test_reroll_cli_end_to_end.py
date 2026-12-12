"""Real CLI processes against the Agent HTTP boundary with no browser editor."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import select
import socket
import subprocess
import shutil
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import httpx
import uvicorn
from PIL import Image

from infinite_canvas.auth_system import SESSION_COOKIE
from tests import test_agent_image_runs as fixtures
from tests import test_agent_video_runs as video_fixtures
from tests.runtime_env import ensure_test_workspace

ensure_test_workspace()
import main


class CliHttpAcceptanceTests(unittest.TestCase):
    def test_generate_edit_retrieve_and_duplicate_replay_without_an_editor(self):
        fixture = fixtures.AgentImageRunApiTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        provider = {'id': 'fixture', 'name': 'Fixture', 'protocol': 'openai',
                    'image_models': ['image']}
        fixture.api.compile_image = main._compile_agent_image_run
        with (
            patch.object(main, 'get_api_provider_exact', return_value=provider),
            patch.object(main, 'resolved_model_capability',
                         side_effect=lambda _p, _m, op: fixture.capabilities[op]),
        ):
            with self.serve_cli(fixture) as run:
                listing = run('models')
                self.assertEqual({'image.generate', 'image.edit'}, set(listing['models'][0]['operations']))
                generated = run('generate', 'Original\ntext', '--provider', 'fixture', '--model', 'image',
                    '--ratio', '3:4', '--resolution', '2K', '--request-id', 'cli/http generate?one#')
                self.assertEqual('image.generate', generated['operation'])
                with Image.open(generated['outputs'][0]['path']) as image:
                    self.assertEqual((30, 40), image.size)
                reference = fixture.root / 'character.png'
                reference.write_bytes(fixture.png)
                arguments = ('generate', 'Use image 1 and image 2.\nKeep identity.', '--provider', 'fixture',
                    '--model', 'image', '--ratio', '3:4', '--resolution', '2K',
                    '--image', str(reference), '--image', str(reference), '--request-id', 'cli-http-edit')
                edited = run(*arguments)
                replay = run(*arguments)
                self.assertEqual('image.edit', edited['operation'])
                self.assertEqual(edited['run_id'], replay['run_id'])
                self.assertEqual([1, 2], [row['index'] for row in edited['inputs']])
                self.assertEqual(2, len(fixture.adapter.calls))
                self.assertEqual(2, len(fixture.adapter.calls[1].references))
                retrieved = run('result', edited['run_id'])
                self.assertEqual(edited['run_id'], retrieved['run_id'])
                self.assertNotEqual(edited['outputs'][0]['path'], retrieved['outputs'][0]['path'])
                self.assertTrue(Path(retrieved['outputs'][0]['path']).is_file())

    @contextmanager
    def serve_agent(self, fixture):
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        address = 'http://127.0.0.1:' + str(listener.getsockname()[1])
        server = uvicorn.Server(uvicorn.Config(fixture.client.app, log_level='error', lifespan='off'))
        worker = threading.Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
        worker.start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(.01)
            self.assertTrue(server.started)
            yield address
        finally:
            server.should_exit = True
            worker.join(5)
            listener.close()
            self.assertFalse(worker.is_alive())

    @contextmanager
    def serve_cli(self, fixture):
        with self.serve_agent(fixture) as address, tempfile.TemporaryDirectory(prefix='reroll-cli-home-') as home:
            environment = {key: value for key, value in os.environ.items() if not key.startswith('REROLL_')}
            environment.update(HOME=home, USERPROFILE=home, XDG_CONFIG_HOME=str(Path(home) / '.config'),
                               REROLL_URL=address, REROLL_LANGUAGE='en', REROLL_AGENT_TOKEN=fixture.fixture.token['token'])
            command = [sys.executable, '-S', str(Path(__file__).resolve().parents[1] / 'tools/reroll-mcp/reroll_cli.py')]

            def run(*arguments, json_output=True):
                flags = ['--json'] if json_output else []
                completed = subprocess.run([*command, *arguments, *flags], env=environment,
                    text=True, capture_output=True, timeout=20, cwd=fixture.root)
                self.assertEqual(0, completed.returncode, completed.stdout + completed.stderr)
                self.assertNotIn(fixture.fixture.token['token'], completed.stdout + completed.stderr)
                return json.loads(completed.stdout) if json_output else completed.stdout.strip()

            yield run

    @unittest.skipUnless(os.name == 'posix' and shutil.which('bash') and shutil.which('curl'), 'needs Bash and curl')
    def test_one_line_install_pairs_and_reads_canvases_with_no_editor(self):
        fixture = fixtures.AgentImageRunApiTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        with self.serve_agent(fixture) as address, tempfile.TemporaryDirectory(prefix='reroll-install-home-') as home:
            root = Path(home)
            installed_python = root / 'python-bin'
            installed_python.mkdir()
            old_python = installed_python / 'python3'
            old_python.write_text('#!/bin/sh\nexit 1\n')
            old_python.chmod(0o755)
            (installed_python / 'python3.12').symlink_to(sys.executable)
            environment = {key: value for key, value in os.environ.items() if not key.startswith('REROLL_')}
            environment.update(HOME=home, XDG_CONFIG_HOME=str(root / '.config'), SHELL='/bin/bash',
                               PATH=os.pathsep.join((str(installed_python), os.defpath)), REROLL_LANGUAGE='en')
            command = (f'(set -o pipefail && curl -fsSL {address}/api/agent/installer/install.sh | bash) '
                       '&& export PATH="$HOME/.local/bin:$PATH" '
                       '&& test "$(command -v reroll)" = "$HOME/.local/bin/reroll" && reroll --help')
            installed = subprocess.run(['bash', '-c', command], env=environment, capture_output=True, timeout=20)
            self.assertEqual(0, installed.returncode, installed.stderr.decode())
            executable = root / '.local/bin/reroll'
            self.assertTrue(executable.is_file())
            self.assertIn('Reroll CLI PATH', (root / '.bashrc').read_text())
            self.assertEqual(0, subprocess.run(['bash', '-lc', 'command -v reroll'], env=environment,
                                              capture_output=True, timeout=10).returncode)

            def run(*args):
                result = subprocess.run([str(executable), *args, '--json'], env=environment, cwd=home,
                                        text=True, capture_output=True, timeout=10)
                self.assertEqual(0, result.returncode, result.stdout + result.stderr)
                return json.loads(result.stdout)

            doctor = run('doctor')
            self.assertEqual('required', doctor['authorization'])
            self.assertIn('reroll doctor', Path(doctor['skill_path']).read_text())
            owner = fixture.fixture.other
            auth = fixture.fixture.auth
            with httpx.Client(base_url=address, cookies={SESSION_COOKIE: auth.create_session(owner['id'])}) as browser:
                response = browser.post('/api/account/agent-pairings/code')
                self.assertEqual(200, response.status_code)
                login = subprocess.Popen([str(executable), 'login', '--code-stdin', '--json'], env=environment,
                                         cwd=home, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, text=True)
                try:
                    login.stdin.write(response.json()['code'] + '\n')
                    login.stdin.close()
                    login.stdin = None
                    readable, _, _ = select.select([login.stderr], [], [], 10)
                    self.assertTrue(readable, 'CLI did not display a device confirmation code')
                    seen = re.fullmatch(r'Device code ([A-F0-9]{4}(?:-[A-F0-9]{4}){3})', login.stderr.readline().strip())
                    self.assertTrue(seen, 'CLI confirmation prompt was missing')
                    self.assertEqual(auth.list_agent_tokens(owner), [])
                    approved = browser.post('/api/account/agent-pairings/decision', json={
                        'device_code': seen[1], 'approve': True,
                    })
                    self.assertEqual(approved.status_code, 200)
                    stdout, _ = login.communicate(timeout=10)
                    self.assertEqual(login.returncode, 0)
                    self.assertEqual(json.loads(stdout)['authorization'], 'authorized')
                finally:
                    if login.poll() is None:
                        login.kill()
                    login.communicate(timeout=5)
            self.assertEqual(owner['username'], run('status')['account'])
            self.assertEqual('canvas-test', run('canvases')['canvases'][0]['id'])
            canvas = run('canvas', 'canvas-test')
            self.assertEqual('canvas-test', canvas['canvas']['id'])
            local_image = root / 'fixture.png'
            local_image.write_bytes(fixture.png)
            uploaded = run('upload', str(local_image))
            original = run('media', uploaded['media_id'])
            self.assertEqual('fixture.png', Path(original['files'][0]).name)
            downloaded = run('media', uploaded['media_id'], '--name', 'saved.png')
            self.assertEqual(fixture.png, Path(downloaded['files'][0]).read_bytes())

    def test_jimeng_frames_submit_and_download_through_the_cli(self):
        fixture = video_fixtures.AgentVideoRunApiTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        model = 'seedance2.0fast'
        fixture.api.models = lambda: [{'provider_id': 'jimeng', 'model': model, 'kind': 'video'}]
        capability = main.MODEL_CAPABILITY_CATALOG.resolve('jimeng', model, 'video.generate')
        fixture.api.resolve_model = lambda *_: capability
        fixture.resolved_capability.return_value = capability
        first = fixture.fixture.root / 'first.png'
        last = fixture.fixture.root / 'last.png'
        first.write_bytes(fixture.fixture.png)
        last.write_bytes(fixture.fixture.png)
        with self.serve_cli(fixture.fixture) as run:
            self.assertEqual('video\tjimeng\t' + model, run('models', '--kind', 'video', json_output=False))
            listing = run('models', '--kind', 'video')
            self.assertIn('video.generate', listing['models'][0]['operations'])
            fixture.adapter.block = True
            try:
                accepted = run('generate', 'Clouds in motion', '--provider', 'jimeng', '--model', model,
                               '--first-frame', str(first), '--last-frame', str(last),
                               '--resolution', '720p', '--duration', '5', '--async', '--request-id', 'video-e2e')
                self.assertEqual('pending', accepted['status'])
                self.assertEqual([], accepted['outputs'])
            finally:
                fixture.adapter.block = False
            result = run('result', accepted['run_id'], '--output', './results')
            self.assertEqual('succeeded', result['status'])
            self.assertEqual(video_fixtures.VIDEO, Path(result['outputs'][0]['path']).read_bytes())
            self.assertEqual(['first_frame', 'last_frame'], [image.role for image in fixture.adapter.calls[0].payload.images])

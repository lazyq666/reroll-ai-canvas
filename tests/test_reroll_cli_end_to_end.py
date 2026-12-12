"""Real CLI processes against the Agent HTTP boundary with no browser editor."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import threading
import time
import unittest
from unittest.mock import patch

import uvicorn
from PIL import Image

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
    def serve_cli(self, fixture):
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
            environment = {
                **os.environ, 'REROLL_URL': address, 'REROLL_LANGUAGE': 'en',
                'REROLL_AGENT_TOKEN': fixture.fixture.token['token'],
            }
            command = [sys.executable, str(Path(__file__).resolve().parents[1] / 'tools/reroll-mcp/reroll_cli.py')]

            def run(*arguments, json_output=True):
                flags = ['--json'] if json_output else []
                completed = subprocess.run([*command, *arguments, *flags], env=environment,
                    text=True, capture_output=True, timeout=20, cwd=fixture.root)
                self.assertEqual(0, completed.returncode, completed.stdout + completed.stderr)
                self.assertNotIn(fixture.fixture.token['token'], completed.stdout + completed.stderr)
                return json.loads(completed.stdout) if json_output else completed.stdout.strip()

            yield run
        finally:
            server.should_exit = True
            worker.join(5)
            listener.close()
            self.assertFalse(worker.is_alive())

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

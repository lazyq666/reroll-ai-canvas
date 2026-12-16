"""Real CLI processes against the Agent HTTP boundary with no browser editor."""
import asyncio
from contextlib import contextmanager
import io
import json
import os
from pathlib import Path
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
    def test_disabled_antigravity_accounts_send_no_job_and_explain_the_switch(self):
        from infinite_canvas.agy_accounts import AgyAccounts
        from infinite_canvas.auth_system import background_actor
        from unittest.mock import AsyncMock

        fixture = fixtures.AgentImageRunApiTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        accounts = AgyAccounts(fixture.root / 'sessions', lambda: None)
        accounts._command = AsyncMock(return_value='private@example.test')
        asyncio.run(accounts.manage('owner', 'enable', 'local', False))
        send = AsyncMock()

        async def execute(request):
            with background_actor({'id': 'owner', 'role': 'admin'}):
                return await accounts.run('image', 'auto', send)

        fixture.adapter.execute = execute
        with self.serve_cli(fixture) as run:
            result = run('generate', 'Example', '--model', 'image', '--provider', 'fixture',
                         '--kind', 'image', '--ratio', '1:1', expected_exit=1)
            send.assert_not_awaited()
            self.assertEqual({'http_status': 409, 'reason': 'agy_accounts_disabled'}, result['error']['details'])
            self.assertIn('All Antigravity CLI accounts are off', result['error']['message'])
            self.assertNotIn('private@example.test', json.dumps(result))
            text = run('result', result['run_id'], json_output=False, expected_exit=1)
            self.assertIn('All Antigravity CLI accounts are off', text)

    def test_gemini_monthly_cap_reaches_cli_without_the_raw_response(self):
        from fastapi import HTTPException

        fixture = fixtures.AgentImageRunApiTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)

        async def reject(request):
            fixture.adapter.calls.append(request)
            raise HTTPException(429, 'Gemini HTTP 429 RESOURCE_EXHAUSTED · '
                                'Your project has exceeded its monthly spending cap. private-fixture')

        fixture.adapter.execute = reject
        with self.serve_cli(fixture) as run:
            result = run('generate', 'Example', '--model', 'image', '--provider', 'fixture',
                         '--kind', 'image', '--ratio', '1:1', expected_exit=1)
            self.assertEqual({'http_status': 429, 'reason': 'monthly_spending_cap'}, result['error']['details'])
            self.assertIn('monthly spending cap', result['error']['message'])
            self.assertNotIn('private-fixture', json.dumps(result))
            text = run('result', result['run_id'], json_output=False, expected_exit=1)
            self.assertIn('monthly spending cap', text)
            self.assertIn('HTTP 429', text)
            self.assertEqual(1, len(fixture.adapter.calls))

    def test_transparent_image_options_reach_both_provider_contracts_and_report_actual_alpha(self):
        from tests.test_model_capabilities import catalog

        fixture = fixtures.AgentImageRunApiTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        registry = catalog()
        provider = {'id': 'apimart', 'name': 'APIMart', 'protocol': 'openai',
                    'image_models': ['gpt-image-2-official', 'gemini-nano-banana-3']}
        fixture.api.models = lambda: [{'provider_id': provider['id'], 'model': model, 'kind': 'image'}
                                      for model in provider['image_models']]
        fixture.api.resolve_model = registry.resolve
        fixture.api.compile_image = main._compile_agent_image_run
        reference = fixture.root / 'icon.png'
        reference.write_bytes(fixture.png)
        with (
            patch.object(main, 'get_api_provider_exact', return_value=provider),
            patch.object(main, 'resolved_model_capability', side_effect=registry.resolve),
            self.serve_cli(fixture) as run,
        ):
            args = ('generate', 'A lantern', '--provider', 'apimart', '--model', 'gpt-image-2-official',
                    '--transparent-png', '--ratio', '1:1', '--resolution', '2K')
            preflight = run(*args, '--dry-run')
            self.assertEqual('validated', preflight['status'])
            self.assertFalse(fixture.adapter.calls)
            # The fixture returns an opaque PNG despite the transparency request.
            result = run(*args, '--request-id', 'icon')
            self.assertTrue(fixture.adapter.calls[0].settings['transparent_png'])
            self.assertEqual('transparent', result['settings']['background'])
            self.assertFalse(result['outputs'][0]['has_transparency'])
            self.assertEqual(result['run_id'], run(*args, '--request-id', 'icon')['run_id'])
            self.assertEqual(1, len(fixture.adapter.calls))

            stream = io.BytesIO()
            image = Image.new('RGBA', (32, 40), (255, 0, 0, 255))
            image.putpixel((0, 0), (0, 0, 0, 0))
            image.save(stream, 'PNG')
            fixture.adapter.url = fixture.fixture.media.import_bytes(stream.getvalue(), name='alpha.png').public()['url']
            edit = run('generate', 'Keep the silhouette', '--provider', 'apimart', '--model', 'gemini-nano-banana-3',
                       '--image', str(reference), '--background', 'transparent', '--thinking-level', 'high',
                       '--ratio', '4:5', '--resolution', '2K', '--output-format', 'png')
            self.assertEqual('image.edit', edit['operation'])
            settings = fixture.adapter.calls[-1].settings
            self.assertEqual('transparent', settings['background'])
            self.assertEqual('high', settings['thinking_level'])
            self.assertEqual('4:5', settings['target_aspect_ratio'])
            self.assertTrue(edit['outputs'][0]['has_transparency'])
            self.assertTrue(run('result', edit['run_id'])['outputs'][0]['has_transparency'])

    @unittest.skipUnless(os.name == 'posix' and shutil.which('bash') and shutil.which('curl'), 'needs Bash and curl')
    def test_access_prompt_starts_the_bundled_mcp_with_the_same_device(self):
        try:
            from mcp import ClientSession, StdioServerParameters
            from mcp.client.stdio import stdio_client
        except ImportError:
            self.skipTest('requires the optional MCP test dependencies')

        fixture = fixtures.AgentImageRunApiTests()
        fixture.setUp()
        self.addCleanup(fixture.doCleanups)
        with self.serve_agent(fixture) as address, tempfile.TemporaryDirectory(prefix='reroll mcp ') as home:
            root = Path(home)
            environment = {key: value for key, value in os.environ.items() if not key.startswith('REROLL_')}
            environment.update(HOME=home, XDG_CONFIG_HOME=str(root / 'config'), SHELL='/bin/bash',
                               REROLL_CREDENTIAL_DIR=str(root / 'private'), REROLL_CLIENT_NAME='Other client',
                               PATH=os.pathsep.join((str(Path(sys.executable).parent), os.defpath)))
            owner, auth = fixture.fixture.other, fixture.fixture.auth
            with httpx.Client(base_url=address, cookies={SESSION_COOKIE: auth.create_session(owner['id'])}, trust_env=False) as browser:
                # This address previously belonged to a different Workspace. An
                # unqualified URL alone cannot identify the newly authorized grant.
                profiles = root / 'config/reroll/profiles'
                profiles.mkdir(parents=True)
                (profiles / 'previous.json').write_text(json.dumps({
                    'url': address, 'service_id': 'previous-service', 'workspace_id': 'previous-workspace',
                }))
                bootstrap = browser.post('/api/account/agent-bootstrap', json={'target': address},
                    headers={'Origin': address, 'X-Reroll-Intent': 'agent-bootstrap'}).json()['bootstrap']
                script = root / 'install.sh'
                script.write_bytes(browser.get('/api/agent/installer/install.sh').content)
                result = subprocess.run(['bash', str(script), '--bootstrap-stdin', '--with-mcp'],
                    input=bootstrap + '\n', env=environment, cwd=home, capture_output=True, text=True, timeout=20)
                self.assertEqual(0, result.returncode, result.stderr)
                self.assertNotIn(bootstrap, result.stdout + result.stderr)
                summary = json.loads(result.stdout)
                self.assertEqual(summary['authorization'], 'authorized')
                # Magpie imports a plugin folder recursively. Its source must never
                # include the CLI, credential cache, profiles or unrelated Skills.
                plugin = Path(summary['skill_plugin_path'])
                self.assertEqual({'.claude-plugin/plugin.json', 'skills/reroll/SKILL.md'},
                    {file.relative_to(plugin).as_posix() for file in plugin.rglob('*') if file.is_file()})
                self.assertEqual('reroll', json.loads((plugin / '.claude-plugin/plugin.json').read_text())['name'])
                self.assertEqual(Path(summary['skill_path']).read_bytes(), (plugin / 'skills/reroll/SKILL.md').read_bytes())
                launch = summary['mcp']
                self.assertEqual('ready', launch['status'])
                self.assertTrue(Path(launch['command']).is_absolute())
                self.assertEqual(address, launch['env']['REROLL_URL'])
                self.assertEqual('Reroll CLI', launch['env']['REROLL_CLIENT_NAME'])
                self.assertEqual('[]', launch['env']['REROLL_ALLOWED_DIRS'])
                self.assertNotIn('REROLL_AGENT_TOKEN', launch['env'])
                self.assertNotIn('reroll_agent_', result.stdout + result.stderr)
                # A client can lose the first response or need to finish MCP setup
                # later. Recover the config without another one-use prompt.
                retry = subprocess.run([summary['cli_path'], '--prepare-mcp', address],
                    env=environment, cwd=home, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=20)
                self.assertEqual(0, retry.returncode, retry.stderr)
                self.assertEqual(launch, json.loads(retry.stdout))
                # The GUI may have a different PATH and stale shell overrides.
                params = StdioServerParameters(command=launch['command'], args=launch['args'], env={
                    'HOME': home, 'PATH': os.defpath, 'REROLL_AGENT_TOKEN': 'stale',
                    'REROLL_TARGET': 'http://127.0.0.1:1', **launch['env']})

                async def read_models():
                    async with stdio_client(params) as (read, write):
                        async with ClientSession(read, write) as session:
                            await session.initialize()
                            models = await session.call_tool('list_models', {})
                            return json.loads(models.content[0].text)

                models = asyncio.run(asyncio.wait_for(read_models(), timeout=15))
                self.assertEqual(['image'], [item['model'] for item in models['models']])
                devices = browser.get('/api/account/agent-access').json()['tokens']
                self.assertEqual(1, len(devices))
                self.assertEqual(1, len(list((root / 'private').glob('*.json'))))
                browser.delete('/api/account/agent-tokens/' + devices[0]['id']).raise_for_status()
                revoked = subprocess.run([summary['cli_path'], '--prepare-mcp', address],
                    env={**environment, 'REROLL_URL': address, 'REROLL_AGENT_TOKEN': fixture.fixture.token['token']},
                    cwd=home, capture_output=True, text=True, timeout=10)
                self.assertNotEqual(0, revoked.returncode)
                self.assertEqual('', revoked.stdout)
                self.assertNotIn('reroll_agent_', revoked.stderr)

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

            def run(*arguments, json_output=True, expected_exit=0):
                flags = ['--json'] if json_output else []
                completed = subprocess.run([*command, *arguments, *flags], env=environment,
                    text=True, capture_output=True, timeout=20, cwd=fixture.root)
                self.assertEqual(expected_exit, completed.returncode, completed.stdout + completed.stderr)
                self.assertNotIn(fixture.fixture.token['token'], completed.stdout + completed.stderr)
                if json_output:
                    return json.loads(completed.stdout)
                return (completed.stderr if expected_exit else completed.stdout).strip()

            yield run

    @unittest.skipUnless(os.name == 'posix' and shutil.which('bash') and shutil.which('curl'), 'needs Bash and curl')
    def test_one_line_install_authorizes_and_reads_canvases_with_no_editor(self):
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
            owner, auth = fixture.fixture.other, fixture.fixture.auth
            with httpx.Client(base_url=address, cookies={SESSION_COOKIE: auth.create_session(owner['id'])}, trust_env=False) as browser:
                response = browser.post('/api/account/agent-bootstrap', json={'target': address},
                                        headers={'Origin': address, 'X-Reroll-Intent': 'agent-bootstrap'})
                self.assertEqual(200, response.status_code)
                bootstrap = response.json()['bootstrap']
                command = (
                    "(set +x; set -o pipefail; reroll_setup=$(mktemp) && trap 'rm -f -- \"$reroll_setup\"' EXIT "
                    f"&& curl -q -fsS --noproxy '*' --output \"$reroll_setup\" -- '{address}/api/agent/installer/install.sh' "
                    f"&& printf '%s\\n' '{bootstrap}' | bash \"$reroll_setup\" --bootstrap-stdin) "
                    '&& export PATH="$HOME/.local/bin:$PATH"'
                )
                installed = subprocess.run(['bash', '--noprofile', '--norc', '-s'],
                    input=command + '\nstatus=$?; test "$status" = 0 || exit "$status"\n'
                                  'test "$(command -v reroll)" = "$HOME/.local/bin/reroll"\n',
                    env=environment, cwd=home, capture_output=True, text=True, timeout=20)
                self.assertEqual(0, installed.returncode)
                self.assertTrue(bootstrap not in installed.stdout + installed.stderr)
                summary = json.loads(installed.stdout)
                self.assertEqual('authorized', summary['authorization'])
                self.assertEqual(['image'], summary['model_names'])
                self.assertEqual(1, summary['model_count'])
                self.assertEqual(address, summary['target']['url'])
                self.assertTrue(summary['target']['default'])
                executable = root / '.local/bin/reroll'
                self.assertTrue(executable.is_file())
                self.assertIn('Reroll CLI PATH', (root / '.bashrc').read_text())
                self.assertEqual(0, subprocess.run(['bash', '-lc', 'command -v reroll'], env=environment,
                                                  capture_output=True, timeout=10).returncode)
                credentials = Path(summary['target']['credential_path'])
                self.assertEqual(0o600, credentials.stat().st_mode & 0o777)
                original = credentials.read_bytes()
                repeated = subprocess.run(['bash', '--noprofile', '--norc', '-s'], input=command + '\n',
                                          env=environment, cwd=home, capture_output=True, text=True, timeout=20)
                self.assertNotEqual(0, repeated.returncode)
                self.assertIn('bootstrap_unavailable', repeated.stderr)
                self.assertTrue(bootstrap not in repeated.stdout + repeated.stderr)
                self.assertTrue(original == credentials.read_bytes())
                self.assertEqual(1, len(browser.get('/api/account/agent-access').json()['tokens']))

            def run(*args):
                result = subprocess.run([str(executable), *args, '--json'], env=environment, cwd=home,
                                        text=True, capture_output=True, timeout=10)
                self.assertEqual(0, result.returncode)
                return json.loads(result.stdout)

            doctor = run('doctor')
            self.assertEqual('authorized', doctor['authorization'])
            self.assertEqual(summary['model_names'], doctor['model_names'])
            self.assertIn('reroll search', Path(doctor['skill_path']).read_text())
            self.assertIn('items', run('search', 'fixture'))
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

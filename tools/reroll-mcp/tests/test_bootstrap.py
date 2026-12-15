import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'installer'))
import cli_bootstrap
from bridge import Bridge, BridgeError
from targets import Target, TargetError


URL = 'http://testserver:4321'
HEALTH = {'service_id': 'local-fixture', 'workspace_id': 'workspace-fixture'}
GRANT = 'rsb_' + 'A' * 43


def receipt(**overrides):
    payload = {**HEALTH, 'target': URL, 'grant': GRANT, **overrides}
    return base64.urlsafe_b64encode(json.dumps(payload).encode()).decode().rstrip('=')


class BootstrapTests(unittest.TestCase):
    def test_magpie_export_skips_unrelated_contents_and_links(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            package = base / 'skill-plugin'
            package.mkdir()
            extra = package / '.mcp.json'
            extra.write_text('unrelated config')
            self.assertIsNone(cli_bootstrap.skill_plugin(base, b'fixture Skill'))
            self.assertEqual(extra.read_text(), 'unrelated config')
            extra.unlink()
            if os.name == 'posix':
                outside = base / 'other'
                outside.mkdir()
                (package / 'skills').symlink_to(outside)
                self.assertIsNone(cli_bootstrap.skill_plugin(base, b'fixture Skill'))
                self.assertEqual(list(outside.iterdir()), [])

    def test_missing_mcp_dependencies_use_a_private_runtime_and_retry_without_the_grant(self):
        with tempfile.TemporaryDirectory() as directory:
            archive = Path(directory) / 'reroll.pyz'
            with zipfile.ZipFile(archive, 'w') as package:
                package.write(Path(__file__).resolve().parents[1] / 'pyproject.toml', 'pyproject.toml')
            base = Path(directory)
            installs = []

            def run(command, **options):
                self.assertEqual(subprocess.DEVNULL, options['stdin'])
                self.assertNotIn('REROLL_AGENT_TOKEN', options['env'])
                if command[0] == sys.executable and command[-1] == '--check-mcp':
                    raise subprocess.CalledProcessError(1, command)
                if 'venv' in command:
                    venv = Path(command[-1])
                    self.assertTrue(venv.is_relative_to(base))
                    python = venv / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
                    python.parent.mkdir(parents=True)
                    python.touch()
                if 'pip' in command:
                    self.assertTrue(Path(command[0]).is_relative_to(base))
                    self.assertIn('mcp>=1.20,<2', command)
                    self.assertIn('--only-binary=:all:', command)
                    installs.append(command)
                    if len(installs) == 1:
                        raise subprocess.TimeoutExpired(command, 90)
                return subprocess.CompletedProcess(command, 0)

            with patch.dict(os.environ, {'REROLL_AGENT_TOKEN': 'legacy-token'}), \
                 patch.object(subprocess, 'run', side_effect=run):
                target = Target(URL).bind(HEALTH)
                failed = cli_bootstrap.prepare_mcp(archive, target)
                self.assertEqual({'status': 'unavailable', 'reason': 'mcp_dependencies_unavailable'}, failed)
                launch = cli_bootstrap.prepare_mcp(archive, target)
                self.assertEqual('ready', launch['status'])
                self.assertTrue(Path(launch['command']).is_relative_to(base))
                self.assertEqual(launch, cli_bootstrap.prepare_mcp(archive, target))
                self.assertEqual(2, len(installs))

    def test_wrong_target_or_malformed_envelope_never_sends_a_grant(self):
        with patch.object(cli_bootstrap, 'probe') as probe, patch.object(cli_bootstrap, 'Client') as client:
            for value in (receipt(target='http://other:4321'), receipt(grant='malformed'), 'Z' * 3000, 'x'):
                with self.subTest(), self.assertRaises((TargetError, ValueError)):
                    cli_bootstrap.verify_bootstrap(URL, value)
            probe.assert_not_called()
            client.assert_not_called()

    def test_changed_service_or_workspace_cannot_redeem(self):
        for field in ('workspace_id', 'service_id'):
            with self.subTest(field=field):
                with patch.object(cli_bootstrap, 'probe', return_value={**HEALTH, field: 'changed'}), \
                     patch.object(cli_bootstrap, 'Client') as client:
                    with self.assertRaisesRegex(TargetError, 'target_changed'):
                        cli_bootstrap.verify_bootstrap(URL, receipt())
                    client.assert_not_called()

    def test_redeem_sends_only_the_grant_and_digest_then_verifies_the_new_device(self):
        paths = []
        digest = None

        def respond(request):
            nonlocal digest
            self.assertEqual(URL, str(request.url.copy_with(path='')).rstrip('/'))
            self.assertEqual(HEALTH['service_id'], request.headers.get('x-reroll-service'))
            self.assertEqual(HEALTH['workspace_id'], request.headers.get('x-reroll-workspace'))
            paths.append(request.url.path)
            if request.method == 'POST':
                fields = json.loads(request.content)
                self.assertEqual({'grant', 'name', 'token_hash'}, set(fields))
                self.assertTrue(fields['grant'] == GRANT)
                self.assertNotIn('authorization', request.headers)
                digest = fields['token_hash']
                return httpx.Response(200, json={'authorized': True})
            bearer = request.headers['Authorization'].removeprefix('Bearer ')
            self.assertTrue(hashlib.sha256(bearer.encode()).hexdigest() == digest)
            if request.url.path.endswith('/info'):
                return httpx.Response(200, json={'workspace_name': 'Test studio'})
            return httpx.Response(200, json={'models': [{'model': 'id', 'name': 'Fixture image'}]})

        with httpx.Client(base_url=URL, transport=httpx.MockTransport(respond)) as http:
            with patch.object(cli_bootstrap, 'probe', return_value=HEALTH), \
                 patch.object(cli_bootstrap, 'Client', return_value=http):
                # The bootstrap request uses headers supplied by the stdlib Client.
                http.headers.update({'X-Reroll-Service': HEALTH['service_id'], 'X-Reroll-Workspace': HEALTH['workspace_id']})
                target, credential, summary = cli_bootstrap.verify_bootstrap(URL, receipt())
        self.assertEqual(URL, target.url)
        self.assertTrue(credential['approved'])
        self.assertEqual({'authorization': 'authorized', 'workspace_name': 'Test studio',
                          'model_count': 1, 'model_names': ['Fixture image']}, summary)
        self.assertEqual(['/api/agent/bootstrap/redeem', '/api/agent/v1/info', '/api/agent/v1/models'], paths)

    def test_existing_credentials_are_isolated_and_do_not_broadcast(self):
        def respond(request):
            self.assertEqual('GET', request.method)
            return httpx.Response(401, json={'code': 'unauthorized'})

        with tempfile.TemporaryDirectory() as directory, \
             httpx.Client(base_url=URL, transport=httpx.MockTransport(respond)) as http:
            a = Bridge(URL, credential_directory=directory, client_name='Codex', client=http)
            b = Bridge(URL, credential_directory=directory, client_name='Claude')
            c = Bridge('http://other', credential_directory=directory, client_name='Codex')
            self.assertEqual(3, len({a.token, b.token, c.token}))
            with self.assertRaisesRegex(BridgeError, 'authorization_required'):
                a.request('GET', 'info')

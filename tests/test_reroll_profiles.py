"""CLI target selection against two real HTTP listeners with isolated user state."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
import uuid


CLI = Path(__file__).resolve().parents[1] / 'tools/reroll-mcp/reroll_cli.py'


class ProfileTests(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory(prefix='reroll-profiles-')
        self.addCleanup(home.cleanup)
        self.home = Path(home.name)
        self.root = self.home / '.config/reroll'
        self.environment = {key: value for key, value in os.environ.items() if not key.startswith('REROLL_')}
        self.environment.update(HOME=home.name, USERPROFILE=home.name, XDG_CONFIG_HOME=str(self.root.parent),
                                REROLL_LANGUAGE='en')

    def run_cli(self, *args, expected=0, **env):
        result = subprocess.run([sys.executable, '-S', str(CLI), *args, '--json'],
                                cwd=self.home, env={**self.environment, **env},
                                text=True, capture_output=True, timeout=15)
        self.assertEqual(result.returncode, expected, result.stderr + result.stdout)
        return json.loads(result.stdout)

    @contextmanager
    def instance(self, workspace):
        identity = {'service_id': uuid.uuid4().hex, 'boot_id': uuid.uuid4().hex, 'workspace_id': workspace}
        calls = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                calls.append((self.path, self.headers.get('Authorization')))
                if self.path.endswith('/installer/status'):
                    status, body = 200, {**identity, 'service': 'reroll', 'status': 'ready'}
                elif self.path.endswith('/info') and not self.headers.get('Authorization', '').endswith('known-token'):
                    status, body = 401, {'code': 'unauthorized'}
                elif self.path.endswith('/info'):
                    status, body = 200, {'account': {'username': workspace}, 'scopes': ['run']}
                else:
                    status, body = 200, {'models': [], 'workspace': workspace}
                encoded = json.dumps(body).encode()
                self.send_response(status)
                self.send_header('Content-Length', str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_port}'
                directory = self.root / 'instances'
                directory.mkdir(parents=True, exist_ok=True)
                record = directory / f"{identity['boot_id']}.json"
                record.write_text(json.dumps({'boot_id': identity['boot_id'], 'url': url}))
                yield url, str(server.server_port), identity, calls
            finally:
                server.shutdown()
                thread.join()

    def test_discovery_persistent_default_and_command_environment_precedence(self):
        with self.instance('drawing') as (first, first_port, _, _), self.instance('film') as (second, _, _, _):
            targets = self.run_cli('targets')['targets']
            self.assertEqual({item['workspace_id'] for item in targets if item['health'] == 'ready'}, {'drawing', 'film'})
            selected = self.run_cli('use', first_port, '--name', 'draw')['target']
            self.assertEqual(selected['url'], first)
            self.assertEqual(self.run_cli('doctor')['target']['workspace_id'], 'drawing')
            self.assertEqual(self.run_cli('doctor')['authorization'], 'required')
            self.assertEqual(self.run_cli('use', second, '--name', 'film')['target']['workspace_id'], 'film')
            self.assertEqual(self.run_cli('status')['target']['name'], 'film')
            normal = self.run_cli('profiles')['targets']
            self.assertEqual({row['name'] for row in normal if row['default']}, {'film'})
            self.assertEqual(len({row['credential_path'] for row in normal}), 2)
            self.assertEqual(self.run_cli('status', REROLL_URL=first)['target']['url'], first)
            self.assertEqual(self.run_cli('status', REROLL_TARGET='draw', REROLL_URL=second)['target']['url'], first)
            self.assertEqual(self.run_cli('--target', 'film', 'status', REROLL_TARGET='draw')['target']['url'], second)
            self.assertEqual(self.run_cli('status', '--target', first_port)['target']['url'], first)
            self.assertEqual(self.run_cli('status', '--target', first, REROLL_URL=first,
                                         REROLL_AGENT_TOKEN='known-token')['authorization'], 'authorized')

    def test_legacy_url_pins_manual_credentials_for_modern_services(self):
        with self.instance('drawing') as (url, _, identity, calls):
            flags = {'REROLL_URL': url, 'REROLL_AGENT_TOKEN': 'known-token'}
            self.assertEqual(self.run_cli('models', **flags)['workspace'], 'drawing')
            calls.clear()
            identity.update(service_id=uuid.uuid4().hex, boot_id=uuid.uuid4().hex, workspace_id='replacement')
            result = self.run_cli('models', expected=1, **flags)
            self.assertEqual(result['error']['code'], 'target_changed')
            self.assertTrue(calls)
            self.assertTrue(all(auth is None for _, auth in calls))
            report = self.run_cli('targets', **flags)
            self.assertEqual(report['targets'][0]['health'], 'changed')

    def test_port_reuse_blocks_old_credentials_and_filters_stale_records(self):
        with self.instance('drawing') as (url, _, identity, calls):
            self.run_cli('use', url, '--name', 'draw')
            calls.clear()
            identity.update(service_id=uuid.uuid4().hex, boot_id=uuid.uuid4().hex, workspace_id='replacement')
            result = self.run_cli('models', expected=1, REROLL_URL=url, REROLL_AGENT_TOKEN='known-token')
            self.assertEqual(result['error']['code'], 'target_changed')
            self.assertTrue(calls)
            self.assertTrue(all(auth is None for _, auth in calls))
            targets = self.run_cli('targets')['targets']
            self.assertEqual([(row['name'], row['health']) for row in targets], [('draw', 'changed')])
            self.assertEqual(self.run_cli('use', url, '--name', 'replacement')['target']['workspace_id'], 'replacement')
            ambiguous = self.run_cli('status', '--target', url, expected=1)
            self.assertEqual(ambiguous['error']['code'], 'target_ambiguous')
            listed = self.run_cli('targets', REROLL_TARGET='missing-alias')
            self.assertEqual(listed['selection_error'], 'target_not_found')
            self.assertEqual({item['name'] for item in listed['targets']}, {'draw', 'replacement'})
            self.assertEqual(self.run_cli('status')['target']['workspace_id'], 'replacement')
        self.assertTrue(all(row['health'] == 'offline' for row in self.run_cli('targets')['targets']))

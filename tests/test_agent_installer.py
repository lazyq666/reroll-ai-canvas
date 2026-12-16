import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
import runpy
from pathlib import Path
from infinite_canvas.agent_installer import build_bundle, catalog, PACKAGE_FILES
from infinite_canvas.auth_system import SESSION_COOKIE
from tests import test_agent_api


class BundleTests(unittest.TestCase):
    def test_packaged_cli_copy_matches_shared_bilingual_resources(self):
        source = Path(__file__).resolve().parents[1] / 'tools/reroll-mcp/reroll_cli_i18n.py'
        messages = runpy.run_path(str(source))['MESSAGES']
        for language in ('zh', 'en'):
            exported = catalog(language, namespace='agent.cli.')
            self.assertEqual({'agent.cli.' + key: value[language] for key, value in messages.items()}, exported)

    def test_cli_command_and_translations_ship_in_downloaded_package(self):
        archive = zipfile.ZipFile(io.BytesIO(build_bundle(dict(
            client='codex', platform='macos', language='en', url='http://localhost:3000'
        ))))
        self.assertIn('Reroll-MCP/mcp/reroll_cli.py', archive.namelist())
        self.assertIn('Reroll-MCP/mcp/reroll_cli_i18n.py', archive.namelist())
        self.assertIn(b'reroll = "reroll_cli:main"', archive.read('Reroll-MCP/mcp/pyproject.toml'))

    def test_all_clients_platforms_and_languages_are_portable_and_secret_free(self):
        for client in ('codex', 'claude-code', 'claude-desktop'):
            for platform in ('macos', 'windows'):
                for language in ('zh', 'en'):
                    with self.subTest(client=client, platform=platform, language=language):
                        archive = zipfile.ZipFile(io.BytesIO(build_bundle(dict(client=client, platform=platform, language=language, url='http://192.168.1.25:3000'))))
                        expected = {'Reroll-MCP/' + name for name in ['install.py', 'settings.json', 'messages.json', 'README.txt', *['mcp/' + name for name in PACKAGE_FILES], *(['Install.command'] if platform == 'macos' else ['Install.cmd', 'Install.ps1'])]}
                        self.assertEqual(set(archive.namelist()), expected)
                        settings = archive.read('Reroll-MCP/settings.json').decode()
                        self.assertNotIn('TOKEN', settings)
                        self.assertNotIn('/Users/', settings)
                        self.assertEqual(json.loads(settings)['url'], 'http://192.168.1.25:3000')
                        launcher = archive.read('Reroll-MCP/' + ('Install.command' if platform == 'macos' else 'Install.ps1'))
                        self.assertNotIn(b'@@', launcher)
                        self.assertIn(catalog(language)['agent.install.starting'].encode(), launcher)
                        if platform == 'macos':
                            self.assertTrue(archive.getinfo('Reroll-MCP/Install.command').external_attr >> 16 & 0o111)
                        else:
                            self.assertTrue(launcher.startswith(b'\xef\xbb\xbf'))

    def test_invalid_options_cannot_inject_scripts_or_package_paths(self):
        options = dict(client='codex', platform='macos', language='en', url='http://localhost:3000')
        for key, value in [('client','../../secret'),('platform','linux'),('language','fr'),('url','file:///etc/passwd'),('url','http://user:pass@localhost'),('url','http://localhost/$(touch foo)'),('url','http://localhost\nmalicious'),('url','http://localhost:bad')]:
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                build_bundle({**options, key:value})


class DownloadTests(unittest.TestCase):
    setUp = test_agent_api.AgentApiTests.setUp

    def test_session_download_and_access_boundaries(self):
        path = '/api/account/agent-installer'
        options = dict(client='codex', platform='macos', language='zh', url='http://localhost:3000')
        self.assertEqual(self.client.post(path,json=options).status_code,401, 'Bearer does not replace browser session')
        self.client.headers.pop('Authorization', None)
        self.assertEqual(self.client.post(path,json=options).status_code,401)
        self.client.cookies.set(SESSION_COOKIE,self.auth.create_session(self.other['id']))
        response=self.client.post(path,json=options)
        self.assertEqual(response.status_code,200)
        self.assertEqual(response.headers['cache-control'],'no-store')
        self.assertEqual(response.headers['content-type'],'application/zip')
        self.assertNotIn(self.token['token'].encode(),response.content)
        self.assertEqual(self.client.post(path,json=options,headers={'Origin':'https://evil.example'}).status_code,403)
        self.assertEqual(self.client.post(path,content=b'x'*4097).status_code,400)
        self.assertEqual(self.client.post(path,json=[]).status_code,400)
        guest=self.auth.create_user(username='guest',password='password-long',role='guest')
        self.client.cookies.set(SESSION_COOKIE,self.auth.create_session(guest['id']))
        self.assertEqual(self.client.post(path,json=options).status_code,403)


class CliInstallerTests(unittest.TestCase):
    def setUp(self):
        test_agent_api.AgentApiTests.setUp(self)
        self.client.headers.pop('Authorization')

    def test_scripts_and_package_are_available_to_a_native_client(self):
        base_url = 'http://192.168.1.25:4321'
        for extension in ('sh', 'ps1', 'bat'):
            with self.subTest(extension=extension):
                response = self.client.get(base_url + '/api/agent/installer/install.' + extension)
                self.assertEqual(response.status_code, 200)
                self.assertIn(base_url, response.text)
                self.assertIn('/api/agent/installer/reroll.pyz', response.text)
                self.assertIn('"$@"' if extension == 'sh' else '--bootstrap-stdin', response.text)
                if extension == 'ps1':
                    self.assertIn('[switch]$WithMcp', response.text)
                    self.assertIn("'--with-mcp'", response.text)
                self.assertNotIn(self.token['token'], response.text)
                self.assertEqual(response.headers['cache-control'], 'no-store')
        response = self.client.get('/api/agent/installer/reroll.pyz')
        self.assertEqual(response.status_code, 200)
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            self.assertIn('__main__.py', archive.namelist())
            self.assertIn('reroll_mcp.py', archive.namelist())
            self.assertIn(b'reroll-mcp = "reroll_mcp:main"', archive.read('pyproject.toml'))
            self.assertIn('SKILL.md', archive.namelist())
            self.assertIn(b'reroll doctor', archive.read('SKILL.md'))
            self.assertIn(b'reroll search', archive.read('SKILL.md'))
            self.assertNotIn(b'reroll login', archive.read('SKILL.md'))
            self.assertIn(b'recipe.params', archive.read('SKILL.md'))
            skill = archive.read('SKILL.md').decode()
            for value in ('skill_path', '~/.claude/skills', '~/.agents/skills', '~/.codex/skills',
                          '~/.config/opencode/skills', 'Magpie Library', 'magpie library plugin import',
                          'skill_plugin_path', 'REROLL_ALLOWED_DIRS', 'list_models'):
                self.assertIn(value, skill)
            self.assertNotIn('End there.', skill)
            self.assertFalse(any(name.endswith(('.db', '.json')) for name in archive.namelist()))
        with tempfile.TemporaryDirectory() as directory:
            archive_path = Path(directory) / 'reroll.pyz'
            archive_path.write_bytes(response.content)
            probe = subprocess.run([sys.executable, '-I', '-S', str(archive_path), '--check-mcp'],
                                   capture_output=True, text=True, timeout=15)
            self.assertNotEqual(probe.returncode, 0, 'no third-party packages under -S')
            self.assertNotIn('Traceback', probe.stderr)
            self.assertEqual(probe.stdout, '')
            result = subprocess.run([sys.executable, '-I', str(archive_path), 'search', '--help'],
                                    env={**os.environ, 'REROLL_LANGUAGE': 'en'},
                                    capture_output=True, text=True, check=True, timeout=15)
            self.assertIn('Search accessible Canvas history', result.stdout)
            self.assertIn('--succeeded-only', result.stdout)
            for language, sample in (('zh', '透明 PNG'), ('en', 'transparent PNG')):
                help_text = subprocess.run(
                    [sys.executable, '-I', '-S', str(archive_path), 'generate', '--help'],
                    env={**os.environ, 'REROLL_LANGUAGE': language, 'PYTHONUTF8': '1'},
                    capture_output=True, text=True, check=True, timeout=15,
                ).stdout
                self.assertIn(sample, ' '.join(help_text.split()))
                for flag in ('--dry-run', '--background', '--transparent-png', '--thinking-level'):
                    self.assertIn(flag, help_text)

    def test_script_rejects_shell_metacharacters_in_host(self):
        for host in ('localhost$(echo)', "localhost';echo", 'localhost%VAR%', 'fake@localhost', 'localhost:65536'):
            with self.subTest(host=host):
                response = self.client.get('/api/agent/installer/install.sh', headers={'Host': host})
                self.assertEqual(response.status_code, 400)
                self.assertNotIn(host, response.text)

    def test_lan_uses_listener_port_and_never_advertises_loopback(self):
        from unittest.mock import patch
        session = self.auth.create_session(self.other['id'])
        self.client.cookies.set(SESSION_COOKIE, session)
        with patch('launcher._lan_ips', return_value=['192.168.1.25']), patch.dict('os.environ', {'INFINITE_CANVAS_HOST': '0.0.0.0'}):
            response = self.client.get('http://localhost:4321/api/account/agent-access')
            self.assertEqual(response.json()['lan_addresses'][0], 'http://192.168.1.25:4321')
        with patch('launcher._lan_ips', return_value=['192.168.1.25']), patch.dict('os.environ', {'INFINITE_CANVAS_HOST': '127.0.0.1'}):
            self.assertEqual(self.client.get('/api/account/agent-access').json()['lan_addresses'], [])

    def test_public_health_contains_only_service_and_workspace_metadata(self):
        response = self.client.get('/api/agent/installer/status')
        payload = response.json()
        self.assertEqual(payload['service'], 'reroll')
        self.assertEqual(payload['status'], 'ready')
        self.assertTrue(payload['service_id'])
        self.assertTrue(payload['boot_id'])
        self.assertIn('workspace_id', payload)
        self.assertNotIn('account', payload)
        self.assertNotIn(self.token['token'], response.text)

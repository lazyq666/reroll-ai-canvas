import hashlib
import secrets
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

from fastapi.testclient import TestClient
from infinite_canvas.auth_system import SESSION_COOKIE
from tests import test_agent_api


CODES = '/api/account/agent-pairings/code'
PENDING = '/api/account/agent-pairings'
START = '/api/agent/pairing/start'


class PairingTests(unittest.TestCase):
    setUp = test_agent_api.AgentApiTests.setUp

    def browser(self, actor):
        client = TestClient(self.client.app)
        self.addCleanup(client.close)
        client.cookies.set(SESSION_COOKIE, self.auth.create_session(actor['id']))
        return client

    def native(self):
        client = TestClient(self.client.app)
        self.addCleanup(client.close)
        return client

    @staticmethod
    def exchange(client, code=None, token=None):
        token = token or 'reroll_agent_' + secrets.token_urlsafe(32)
        fields = {'name': 'Reroll CLI', 'token_hash': hashlib.sha256(token.encode()).hexdigest()}
        if code is not None:
            fields['code'] = code
        return token, client.post(START, json=fields)

    def test_designer_pairing_is_private_bound_and_single_use(self):
        owner, admin, cli = self.browser(self.other), self.browser(self.admin), self.native()
        issued = owner.post(CODES)
        self.assertEqual(issued.status_code, 200)
        self.assertEqual(issued.headers['cache-control'], 'no-store')
        code = issued.json()['code']
        pending = owner.get(PENDING).json()['requests']
        self.assertEqual(len(pending), 1)
        self.assertEqual(admin.get(PENDING).json()['requests'], [])
        self.assertNotIn(code, str(pending))
        self.assertGreaterEqual(admin.post(f"{PENDING}/{pending[0]['id']}", json={'approve': True}).status_code, 400)
        self.assertEqual(self.exchange(cli)[1].json()['code'], 'pairing_code_required')
        token, approved = self.exchange(cli, code)
        self.assertEqual(approved.json(), {'state': 'approved'})
        info = cli.get('/api/agent/v1/info', headers={'Authorization': f'Bearer {token}'}).json()
        self.assertEqual(info['account']['id'], self.other['id'])
        self.assertEqual(info['scopes'], ['authoring', 'run'])
        self.assertEqual(owner.get(PENDING).json()['requests'], [])
        self.assertEqual(self.exchange(cli, code)[1].json()['code'], 'pairing_code_invalid')
        self.assertEqual(self.exchange(cli, code, token)[1].json()['code'], 'pairing_code_invalid')
        grant = owner.get('/api/account/agent-access').json()['tokens'][0]
        self.assertEqual(grant['expires_at'], 0)
        self.assertEqual(owner.delete('/api/account/agent-tokens/' + grant['id']).status_code, 200)
        self.assertEqual(cli.get('/api/agent/v1/info', headers={'Authorization': f'Bearer {token}'}).status_code, 401)

    def test_issuance_requires_a_browser_session_and_same_origin(self):
        cli, browser = self.native(), self.browser(self.other)
        self.assertEqual(cli.post(CODES).status_code, 401)
        self.assertEqual(browser.post(CODES, headers={'Origin': 'https://other.example'}).status_code, 403)
        self.assertEqual(browser.post(CODES, headers=self.client.headers).status_code, 401)
        self.assertEqual(cli.post(START, json={}, headers={'Origin': 'https://other.example'}).status_code, 403)
        self.assertEqual(cli.post(START, content='x' * 2049).status_code, 400)

    def test_replacement_expiry_and_disabled_service(self):
        owner, admin, cli = self.browser(self.other), self.browser(self.admin), self.native()
        with patch('infinite_canvas.agent_pairing.time.time', return_value=1000):
            replaced = owner.post(CODES).json()['code']
            expires = owner.post(CODES).json()
            self.assertEqual(self.exchange(cli, replaced)[1].status_code, 400)
        with patch('infinite_canvas.agent_pairing.time.time', return_value=expires['expires_at']):
            self.assertEqual(self.exchange(cli, expires['code'])[1].status_code, 400)
        code = owner.post(CODES).json()['code']
        self.assertEqual(admin.patch('/api/account/agent-access', json={'enabled': False}).status_code, 200)
        self.assertEqual(owner.post(CODES).json()['code'], 'agent_access_disabled')
        self.assertEqual(self.exchange(cli, code)[1].json()['code'], 'agent_access_disabled')
        self.assertEqual(admin.patch('/api/account/agent-access', json={'enabled': True}).status_code, 200)
        self.assertIn('code', owner.post(CODES).json())

    def test_codes_and_credentials_are_bound_to_the_active_workspace(self):
        self.api.sync._workspace_id = lambda: 'drawing'
        owner, cli = self.browser(self.other), self.native()
        code = owner.post(CODES).json()['code']
        self.api.sync._workspace_id = lambda: 'video'
        self.assertEqual(owner.get(PENDING).json()['requests'], [])
        self.assertEqual(self.exchange(cli, code)[1].json()['code'], 'pairing_code_invalid')
        self.api.sync._workspace_id = lambda: 'drawing'
        token, approved = self.exchange(cli, code)
        self.assertEqual(approved.status_code, 200)
        headers = {'Authorization': f'Bearer {token}', 'X-Reroll-Workspace': 'drawing'}
        self.assertEqual(cli.get('/api/agent/v1/info', headers=headers).status_code, 200)
        self.api.sync._workspace_id = lambda: 'video'
        self.assertEqual(cli.get('/api/agent/v1/info', headers=headers).json()['code'], 'target_changed')
        del headers['X-Reroll-Workspace']
        self.assertEqual(cli.get('/api/agent/v1/info', headers=headers).json()['code'], 'workspace_mismatch')

    def test_last_used_is_throttled_and_revocation_is_checked_immediately(self):
        owner = self.browser(self.admin)
        def last_used():
            tokens = owner.get('/api/account/agent-access').json()['tokens']
            return next(token['last_used_at'] for token in tokens if token['id'] == self.token['id'])
        with patch('infinite_canvas.auth_system.time.time', return_value=1000):
            self.assertEqual(self.client.get('/api/agent/v1/info').status_code, 200)
        self.assertEqual(last_used(), 1000)
        with patch('infinite_canvas.auth_system.time.time', return_value=1299):
            self.assertEqual(self.client.get('/api/agent/v1/info').status_code, 200)
        self.assertEqual(last_used(), 1000)
        with patch('infinite_canvas.auth_system.time.time', return_value=1300):
            self.assertEqual(self.client.get('/api/agent/v1/info').status_code, 200)
        self.assertEqual(last_used(), 1300)
        self.assertEqual(owner.delete('/api/account/agent-tokens/' + self.token['id']).status_code, 200)
        self.assertEqual(self.client.get('/api/agent/v1/info').status_code, 401)

    def test_concurrent_exchange_can_only_issue_one_credential(self):
        code = self.browser(self.other).post(CODES).json()['code']
        clients = [self.native(), self.native()]
        with ThreadPoolExecutor() as pool:
            results = list(pool.map(lambda client: self.exchange(client, code)[1], clients))
        self.assertEqual(sorted(response.status_code for response in results), [200, 400])
        self.assertEqual(len(self.auth.list_agent_tokens(self.other)), 1)

    def test_token_limit_keeps_pairing_code_available_for_retry(self):
        owner, cli = self.browser(self.admin), self.native()
        for index in range(9):
            self.auth.create_agent_token(self.admin, str(index), ['authoring'])
        code = owner.post(CODES).json()['code']
        self.assertEqual(self.exchange(cli, code)[1].json()['code'], 'token_limit')
        self.assertEqual(len(owner.get(PENDING).json()['requests']), 1)

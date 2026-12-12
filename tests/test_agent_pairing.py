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
DECIDE = '/api/account/agent-pairings/decision'
START = '/api/agent/pairing/start'
REQUEST = '/api/agent/pairing/request'
STATUS = '/api/agent/pairing/status'
COMPLETE = '/api/agent/pairing/complete'
INFO = '/api/agent/v1/info'


class PairingTests(unittest.TestCase):
    setUp = test_agent_api.AgentApiTests.setUp

    def native(self):
        client = TestClient(self.client.app)
        self.addCleanup(client.close)
        return client

    def browser(self, actor):
        client = self.native()
        client.cookies.set(SESSION_COOKIE, self.auth.create_session(actor['id']))
        return client

    @staticmethod
    def exchange(client, code=None, token=None, *, endpoint=REQUEST):
        token = token or 'reroll_agent_' + secrets.token_urlsafe(32)
        fields = {'name': 'Reroll CLI', 'token_hash': hashlib.sha256(token.encode()).hexdigest()}
        if code is not None:
            fields['code'] = code
        return token, client.post(endpoint, json=fields)

    @staticmethod
    def info(client, token):
        return client.get(INFO, headers={'Authorization': f'Bearer {token}'})

    @staticmethod
    def decide(client, device, approve=True):
        return client.post(DECIDE, json={'device_code': device.json()['device_code'], 'approve': approve})

    def test_legacy_exchange_cannot_authorize_the_holder_of_a_pairing_code(self):
        owner = self.browser(self.other)
        another_account = self.browser(self.admin)
        code = owner.post(CODES).json()['code']
        offered, result = self.exchange(another_account, code, endpoint=START)
        info = self.info(self.native(), offered)
        self.assertEqual(info.status_code, 401)
        self.assertGreaterEqual(result.status_code, 400)
        self.assertEqual(len(owner.get(PENDING).json()['requests']), 1)

    def test_only_owner_and_selected_device_can_authorize_despite_an_earlier_request(self):
        owner, admin, cli = self.browser(self.other), self.browser(self.admin), self.native()
        issued = owner.post(CODES)
        self.assertEqual(issued.status_code, 200)
        self.assertEqual(issued.headers['cache-control'], 'no-store')
        code = issued.json()['code']
        rival, first = self.exchange(admin, code)
        self.assertEqual(first.json()['state'], 'pending')
        self.assertEqual(self.info(cli, rival).status_code, 401)
        self.assertEqual(admin.post(COMPLETE, json={'token': rival}).status_code, 403)
        self.assertEqual(len(owner.get(PENDING).json()['requests']), 1)
        self.assertEqual(admin.get(PENDING).json()['requests'], [])
        self.assertNotIn(code, owner.get(PENDING).text)
        self.assertNotIn(first.json()['device_code'], admin.get(PENDING).text)

        token, intended = self.exchange(cli, code)
        self.assertEqual(intended.json()['state'], 'pending')
        self.assertNotEqual(first.json()['device_code'], intended.json()['device_code'])
        retry = self.exchange(cli, code, token)[1].json()
        self.assertEqual(retry['state'], 'pending')
        self.assertEqual(retry['device_code'], intended.json()['device_code'])
        self.assertEqual(self.info(cli, token).status_code, 401)
        self.assertEqual(cli.post(STATUS, json={'token': token}).json()['state'], 'pending')
        denied = admin.post(DECIDE, json={'device_code': intended.json()['device_code'], 'approve': True,
                                         'user_id': self.other['id']})
        self.assertEqual(denied.status_code, 403)
        self.assertEqual(self.decide(admin, first).status_code, 403)
        self.assertEqual(cli.post(COMPLETE, json={'token': token}).status_code, 403)

        self.assertEqual(self.decide(owner, intended).json(), {'state': 'approved'})
        self.assertEqual(cli.post(STATUS, json={'token': token}).json()['state'], 'approved')
        self.assertEqual(self.info(cli, token).status_code, 401)
        self.assertEqual(admin.post(COMPLETE, json={'token': rival}).status_code, 403)
        self.assertEqual(cli.post(COMPLETE, json={'token': intended.json()['device_code']}).status_code, 400)
        self.assertEqual(cli.post(COMPLETE, json={'token': token}).json(), {'state': 'approved'})
        info = self.info(cli, token).json()
        self.assertEqual(info['account']['id'], self.other['id'])
        self.assertEqual(info['scopes'], ['authoring', 'run'])
        self.assertEqual(owner.get(PENDING).json()['requests'], [])
        self.assertEqual(self.exchange(cli, code)[1].json()['code'], 'pairing_code_invalid')
        self.assertEqual(cli.post(COMPLETE, json={'token': token}).status_code, 403)
        self.assertEqual(self.decide(owner, intended).status_code, 403)
        issued_token = owner.get('/api/account/agent-access').json()['tokens'][0]
        self.assertEqual(issued_token['expires_at'], 0)
        self.assertEqual(owner.delete('/api/account/agent-tokens/' + issued_token['id']).status_code, 200)
        self.assertEqual(self.info(cli, token).status_code, 401)

    def test_denying_a_device_keeps_the_invitation_available(self):
        owner, cli = self.browser(self.other), self.native()
        code = owner.post(CODES).json()['code']
        unwanted, first = self.exchange(cli, code)
        self.assertEqual(self.decide(owner, first, approve=False).json()['state'], 'denied')
        self.assertEqual(cli.post(STATUS, json={'token': unwanted}).json()['state'], 'denied')
        self.assertEqual(cli.post(COMPLETE, json={'token': unwanted}).status_code, 403)
        self.assertEqual(self.exchange(cli, code, unwanted)[1].json()['code'], 'authorization_denied')
        self.assertEqual(self.decide(owner, first).json()['code'], 'pairing_closed')
        self.assertEqual(self.exchange(cli, code)[1].json()['state'], 'pending')

    def test_browser_decision_requires_its_own_session_and_same_origin(self):
        cli, owner = self.native(), self.browser(self.other)
        self.assertEqual(cli.post(CODES).status_code, 401)
        self.assertEqual(owner.post(CODES, headers={'Origin': 'https://other.example'}).status_code, 403)
        self.assertEqual(owner.post(CODES, headers=self.client.headers).status_code, 401)
        self.assertEqual(cli.post(REQUEST, json={}, headers={'Origin': 'https://other.example'}).status_code, 403)
        self.assertEqual(cli.post(REQUEST, content='x' * 2049).status_code, 400)
        _, attempt = self.exchange(cli, owner.post(CODES).json()['code'])
        data = {'device_code': attempt.json()['device_code'], 'approve': True}
        self.assertEqual(cli.post(DECIDE, json=data).status_code, 401)
        self.assertEqual(owner.post(DECIDE, json=data, headers=self.client.headers).status_code, 401)
        self.assertEqual(owner.post(DECIDE, json=data, headers={'Origin': 'https://other.example'}).status_code, 403)
        self.assertEqual(owner.post(PENDING + '/previous-approval', json={'approve': True}).status_code, 404)

    def test_replacement_and_expiry_invalidate_existing_device_requests(self):
        owner, cli = self.browser(self.other), self.native()
        with patch('infinite_canvas.agent_pairing.time.time', return_value=1000):
            old = owner.post(CODES).json()
            token, attempt = self.exchange(cli, old['code'])
            new = owner.post(CODES).json()
            self.assertEqual(self.decide(owner, attempt).status_code, 403)
            self.assertEqual(cli.post(STATUS, json={'token': token}).json()['state'], 'expired')
            token, attempt = self.exchange(cli, new['code'])
            self.assertEqual(self.decide(owner, attempt).status_code, 200)
        with patch('infinite_canvas.agent_pairing.time.time', return_value=new['expires_at']):
            self.assertEqual(cli.post(COMPLETE, json={'token': token}).status_code, 403)
            self.assertEqual(cli.post(STATUS, json={'token': token}).json()['state'], 'expired')
            self.assertEqual(self.exchange(cli, new['code'])[1].status_code, 400)

    def test_disabled_service_blocks_new_requests_and_claims(self):
        owner, admin, cli = self.browser(self.other), self.browser(self.admin), self.native()
        code = owner.post(CODES).json()['code']
        token, attempt = self.exchange(cli, code)
        self.assertEqual(self.decide(owner, attempt).status_code, 200)
        self.assertEqual(admin.patch('/api/account/agent-access', json={'enabled': False}).status_code, 200)
        self.assertEqual(owner.post(CODES).json()['code'], 'agent_access_disabled')
        self.assertEqual(self.exchange(cli, code)[1].json()['code'], 'agent_access_disabled')
        self.assertEqual(cli.post(COMPLETE, json={'token': token}).json()['code'], 'agent_access_disabled')
        self.assertEqual(admin.patch('/api/account/agent-access', json={'enabled': True}).status_code, 200)
        self.assertEqual(cli.post(COMPLETE, json={'token': token}).status_code, 200)

    def test_codes_and_credentials_are_bound_to_the_active_workspace(self):
        self.api.sync._workspace_id = lambda: 'drawing'
        owner, cli = self.browser(self.other), self.native()
        code = owner.post(CODES).json()['code']
        token, attempt = self.exchange(cli, code)
        self.api.sync._workspace_id = lambda: 'video'
        self.assertEqual(owner.get(PENDING).json()['requests'], [])
        self.assertEqual(self.exchange(cli, code)[1].json()['code'], 'pairing_code_invalid')
        self.assertEqual(self.decide(owner, attempt).status_code, 403)
        self.api.sync._workspace_id = lambda: 'drawing'
        self.assertEqual(self.decide(owner, attempt).status_code, 200)
        self.api.sync._workspace_id = lambda: 'video'
        self.assertEqual(cli.post(COMPLETE, json={'token': token}).status_code, 403)
        self.api.sync._workspace_id = lambda: 'drawing'
        self.assertEqual(cli.post(COMPLETE, json={'token': token}).status_code, 200)
        headers = {'Authorization': f'Bearer {token}', 'X-Reroll-Workspace': 'drawing'}
        self.assertEqual(cli.get(INFO, headers=headers).status_code, 200)
        self.api.sync._workspace_id = lambda: 'video'
        self.assertEqual(cli.get(INFO, headers=headers).json()['code'], 'target_changed')
        del headers['X-Reroll-Workspace']
        self.assertEqual(cli.get(INFO, headers=headers).json()['code'], 'workspace_mismatch')

    def test_last_used_is_throttled_and_revocation_is_checked_immediately(self):
        owner = self.browser(self.admin)

        def last_used():
            tokens = owner.get('/api/account/agent-access').json()['tokens']
            return next(token['last_used_at'] for token in tokens if token['id'] == self.token['id'])

        with patch('infinite_canvas.auth_system.time.time', return_value=1000):
            self.assertEqual(self.client.get(INFO).status_code, 200)
        self.assertEqual(last_used(), 1000)
        with patch('infinite_canvas.auth_system.time.time', return_value=1299):
            self.assertEqual(self.client.get(INFO).status_code, 200)
        self.assertEqual(last_used(), 1000)
        with patch('infinite_canvas.auth_system.time.time', return_value=1300):
            self.assertEqual(self.client.get(INFO).status_code, 200)
        self.assertEqual(last_used(), 1300)
        self.assertEqual(owner.delete('/api/account/agent-tokens/' + self.token['id']).status_code, 200)
        self.assertEqual(self.client.get(INFO).status_code, 401)

    def test_concurrent_approval_selects_one_device_and_concurrent_completion_issues_once(self):
        owners = [self.browser(self.other), self.browser(self.other)]
        code = owners[0].post(CODES).json()['code']
        devices = [self.exchange(self.native(), code), self.exchange(self.native(), code)]
        with ThreadPoolExecutor() as pool:
            approvals = list(pool.map(lambda case: self.decide(case[0], case[1][1]), zip(owners, devices)))
        self.assertEqual(sorted(response.status_code for response in approvals), [200, 403])
        selected, rejected = (token for response, (token, _) in sorted(zip(approvals, devices),
                                                                       key=lambda item: item[0].status_code))
        cli = self.native()
        self.assertEqual(cli.post(COMPLETE, json={'token': rejected}).status_code, 403)
        with ThreadPoolExecutor() as pool:
            results = list(pool.map(lambda client: client.post(COMPLETE, json={'token': selected}),
                                    [self.native(), self.native()]))
        self.assertEqual(sorted(response.status_code for response in results), [200, 403])
        self.assertEqual(len(self.auth.list_agent_tokens(self.other)), 1)

    def test_token_limit_keeps_pending_request_available_for_retry(self):
        owner, cli = self.browser(self.admin), self.native()
        for index in range(9):
            grant = self.auth.create_agent_token(self.admin, str(index), ['authoring'])
        code = owner.post(CODES).json()['code']
        token, attempt = self.exchange(cli, code)
        self.assertEqual(self.decide(owner, attempt).json()['code'], 'token_limit')
        self.assertEqual(len(owner.get(PENDING).json()['requests']), 1)
        self.auth.revoke_agent_token(self.admin, grant['id'])
        self.assertEqual(self.decide(owner, attempt).status_code, 200)
        self.assertEqual(cli.post(COMPLETE, json={'token': token}).status_code, 200)

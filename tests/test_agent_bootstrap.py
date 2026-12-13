import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import secrets
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
from infinite_canvas.auth_system import SESSION_COOKIE
from tests import test_agent_api


ISSUE = '/api/account/agent-bootstrap'
REDEEM = '/api/agent/bootstrap/redeem'
ACCESS = '/api/account/agent-access'
INFO = '/api/agent/v1/info'
ORIGIN = 'http://testserver'
DEVICE = '/api/account/agent-tokens/'


class BootstrapTests(unittest.TestCase):
    setUp = test_agent_api.AgentApiTests.setUp

    def native(self, actor=None, url=ORIGIN):
        client = TestClient(self.client.app, base_url=url)
        self.addCleanup(client.close)
        if actor:
            client.cookies.set(SESSION_COOKIE, self.auth.create_session(actor['id']))
        return client

    @staticmethod
    def issue(client, target=ORIGIN, **headers):
        return client.post(ISSUE, json={'target': target}, headers={
            'Origin': ORIGIN, 'X-Reroll-Intent': 'agent-bootstrap', **headers,
        })

    def grant(self, browser, target=ORIGIN):
        response = self.issue(browser, target)
        self.assertEqual(200, response.status_code)
        self.assertEqual('no-store', response.headers['cache-control'])
        encoded = response.json()['bootstrap']
        payload = json.loads(base64.urlsafe_b64decode(encoded + '=' * (-len(encoded) % 4)))
        self.assertEqual(target, payload['target'])
        return payload, response.json()['expires_at']

    def redeem(self, client, payload, **fields):
        token = 'reroll_agent_' + secrets.token_urlsafe(32)
        response = client.post(REDEEM, json={
            'grant': payload['grant'], 'token_hash': hashlib.sha256(token.encode()).hexdigest(),
            'name': 'Fixture CLI', **fields,
        }, headers={
            'X-Reroll-Service': payload['service_id'], 'X-Reroll-Workspace': payload['workspace_id'],
        })
        return token, response

    @staticmethod
    def info(client, token):
        return client.get(INFO, headers={'Authorization': f'Bearer {token}'})

    def test_default_same_origin_and_browser_authentication(self):
        admin = self.native(self.admin)
        designer = self.native(self.other)
        guest = self.auth.create_user(username='guest', password='fixture-password', role='guest')
        self.assertTrue(admin.get(ACCESS).json()['enabled'])
        self.assertTrue(designer.get(ACCESS).json()['enabled'])
        self.assertFalse(designer.get(ACCESS).json()['confirmation'])
        self.assertEqual(401, self.issue(self.native()).status_code)
        self.assertEqual(403, self.issue(self.native(guest)).status_code)
        self.assertEqual(403, admin.post(ISSUE, json={'target': ORIGIN}).status_code)
        self.assertEqual(403, admin.post(ISSUE, json={'target': ORIGIN}, headers={'Origin': ORIGIN}).status_code)
        self.assertEqual(403, self.issue(admin, Origin='https://foreign.example').status_code)
        self.assertEqual(403, self.issue(admin, target='https://foreign.example').status_code)
        self.assertEqual(400, self.issue(admin, target=ORIGIN + '/other').status_code)
        self.assertEqual(200, self.issue(admin).status_code)
        self.assertEqual(200, self.issue(designer).status_code)

    def test_workspace_account_and_revocation(self):
        owner, another, native = self.native(self.other), self.native(self.admin), self.native()
        payload, expires = self.grant(owner)
        self.assertIn(expires - int(time.time()), (599, 600))
        digest = hashlib.sha256(payload['grant'].encode()).hexdigest()
        with self.auth._connect() as db:
            stored = db.execute('SELECT * FROM agent_bootstrap_grants').fetchone()
            self.assertTrue(stored['digest'] == digest and payload['grant'] not in tuple(stored))
            self.assertEqual(self.other['id'], stored['user_id'])
        self.assertEqual([], owner.get(ACCESS).json()['tokens'])

        self.assertEqual(409, native.post(REDEEM, json={}).status_code)
        self.assertEqual(409, self.redeem(native, {**payload, 'workspace_id': 'workspace-b'})[1].status_code)
        self.assertEqual(409, self.redeem(native, {**payload, 'service_id': 'another-service'})[1].status_code)
        self.assertEqual(400, self.redeem(self.native(url='http://other-host'), payload)[1].status_code)
        token, response = self.redeem(another, payload, user_id=self.admin['id'], workspace_id='workspace-b')
        self.assertEqual(200, response.status_code)
        self.assertEqual({'authorized': True}, response.json())
        self.assertEqual('no-store', response.headers['cache-control'])
        info = self.info(native, token)
        self.assertEqual(self.other['id'], info.json()['account']['id'])
        self.assertEqual(['authoring', 'run'], info.json()['scopes'])
        devices = owner.get(ACCESS).json()['tokens']
        self.assertEqual(1, len(devices))
        self.assertEqual('Fixture CLI', devices[0]['name'])
        self.assertIsInstance(devices[0]['last_used_at'], int)
        self.assertEqual({'id', 'name', 'created_at', 'last_used_at'}, set(devices[0]))
        self.assertFalse(any(row['id'] == devices[0]['id'] for row in another.get(ACCESS).json()['tokens']))

        with patch.object(self.sync, '_workspace_id', return_value='workspace-b'):
            response = self.info(native, token)
            self.assertEqual(403, response.status_code)
            self.assertEqual('workspace_mismatch', response.json()['code'])
            self.assertEqual([], owner.get(ACCESS).json()['tokens'])

        self.assertEqual(403, another.delete(DEVICE + devices[0]['id']).status_code)
        self.assertEqual(200, owner.delete(DEVICE + devices[0]['id']).status_code)
        self.assertEqual(401, self.info(native, token).status_code)
        self.assertEqual([], owner.get(ACCESS).json()['tokens'])
        self.assertEqual('bootstrap_unavailable', self.redeem(native, payload)[1].json()['code'])

    def test_concurrent_exchange_only_creates_one_device(self):
        owner = self.native(self.other)
        payload, _ = self.grant(owner)
        native_clients = [self.native() for _ in range(6)]
        with ThreadPoolExecutor(6) as pool:
            attempts = list(pool.map(lambda client: self.redeem(client, payload), native_clients))
        self.assertEqual([200] + [400] * 5,
                         sorted(response.status_code for _, response in attempts))
        self.assertEqual([200] + [401] * 5, sorted(self.info(native_clients[0], token).status_code for token, _ in attempts))
        self.assertEqual(1, len(owner.get(ACCESS).json()['tokens']))

    def test_expiry_disable_and_reenable_preserve_only_authorized_devices(self):
        owner, admin, native = self.native(self.other), self.native(self.admin), self.native()
        authorized = self.redeem(native, self.grant(owner)[0])[0]
        expired, _ = self.grant(owner)
        with self.auth._connect() as db:
            db.execute('UPDATE agent_bootstrap_grants SET expires_at=?', (int(time.time()),))
        self.assertEqual('bootstrap_unavailable', self.redeem(native, expired)[1].json()['code'])
        outstanding, _ = self.grant(owner)
        self.assertEqual(403, owner.patch(ACCESS, json={'enabled': False}).status_code)
        self.assertEqual(200, admin.patch(ACCESS, json={'enabled': False}).status_code)
        self.assertFalse(owner.get(ACCESS).json()['enabled'])
        self.assertEqual(403, self.info(native, authorized).status_code)
        self.assertEqual(403, self.issue(owner).status_code)
        self.assertEqual(403, self.redeem(native, outstanding)[1].status_code)
        self.assertEqual(200, admin.patch(ACCESS, json={'enabled': True}).status_code)
        self.assertEqual('bootstrap_unavailable', self.redeem(native, outstanding)[1].json()['code'])
        self.assertEqual(200, self.info(native, authorized).status_code)

    def test_lan_grant_is_only_redeemable_at_the_selected_origin(self):
        owner = self.native(self.other)
        lan = 'http://192.168.44.11:8851'
        with patch('infinite_canvas.agent_bootstrap.lan_addresses', return_value=[lan]):
            payload, _ = self.grant(owner, lan)
        self.assertEqual(400, self.redeem(self.native(), payload)[1].status_code)
        native = self.native(url=lan)
        token, response = self.redeem(native, payload)
        self.assertEqual(200, response.status_code)
        self.assertEqual(200, self.info(native, token).status_code)

    def test_old_pairing_and_direct_token_creation_routes_are_gone(self):
        owner = self.native(self.other)
        for route in ('/api/account/agent-pairings', '/api/account/agent-pairings/code',
                      '/api/account/agent-pairings/decision', '/api/account/agent-tokens',
                      '/api/agent/pairing/start', '/api/agent/pairing/request',
                      '/api/agent/pairing/status', '/api/agent/pairing/complete'):
            with self.subTest(route=route):
                self.assertEqual(404, owner.post(route, json={}).status_code)

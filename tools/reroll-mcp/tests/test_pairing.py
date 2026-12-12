import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest
import httpx
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from bridge import Bridge, BridgeError


class PairingTests(unittest.TestCase):
    def test_approval_persists_across_processes_and_revocation_requests_again(self):
        with tempfile.TemporaryDirectory() as directory:
            state = {'confirmed': False, 'logins': 0, 'token': None, 'digest': None}
            code = 'rp_' + 'A' * 32
            device_code = 'AAAA-BBBB-CCCC-DDDD'

            def handle(request):
                if request.url.path.endswith('/pairing/request'):
                    body = json.loads(request.content)
                    self.assertFalse(request.headers.get('Authorization'))
                    self.assertEqual(body['code'], code)
                    self.assertNotEqual(body['token_hash'], hashlib.sha256(first.token.encode()).hexdigest())
                    state['digest'] = body['token_hash']
                    return httpx.Response(200, json={'state': 'pending', 'device_code': device_code, 'expires_in': 30})
                if '/pairing/' in request.url.path:
                    self.assertFalse(request.headers.get('Authorization'))
                    token = json.loads(request.content)['token']
                    self.assertEqual(hashlib.sha256(token.encode()).hexdigest(), state['digest'])
                    if request.url.path.endswith('/status'):
                        selected = 'approved' if state['confirmed'] else 'pending'
                        return httpx.Response(200, json={'state': selected})
                    self.assertTrue(request.url.path.endswith('/complete'))
                    self.assertTrue(state['confirmed'])
                    if state['token'] is not None:
                        return httpx.Response(403, json={'code': 'pairing_not_approved'})
                    state.update(token='Bearer ' + token, logins=state['logins'] + 1)
                    raise httpx.ReadError('Completion response was lost')
                if state['token']:
                    self.assertEqual(request.headers['Authorization'], state['token'])
                    return httpx.Response(200, json={'ok': True})
                return httpx.Response(401, json={'code':'unauthorized'})
            def bridge():
                return Bridge('http://test', client=httpx.Client(base_url='http://test/',transport=httpx.MockTransport(handle)), credential_directory=directory, client_name='Codex')
            first = bridge()
            with self.assertRaises(BridgeError) as error:
                first.request('POST','canvases',body={'title':'should not submit'})
            self.assertEqual(error.exception.code, 'authorization_required')
            self.assertNotIn(first.token, str(error.exception.details))
            self.assertEqual(state['logins'], 0)

            def display(verification):
                self.assertEqual(verification, device_code)
                self.assertFalse(first.credentials.data['approved'])

            def confirm(_):
                self.assertFalse(first.credentials.data['approved'])
                state['confirmed'] = True

            self.assertTrue(first.login(code, on_device_code=display, sleep=confirm)['ok'])
            self.assertTrue(first.request('GET','info')['ok'])
            second = bridge()
            self.assertEqual(second.token, first.token)
            self.assertTrue(second.request('GET','info')['ok'])
            self.assertEqual(state['logins'], 1)
            self.assertEqual(second.credentials.path.stat().st_mode & 0o777, 0o600)
            state['token'] = None
            with self.assertRaisesRegex(BridgeError,'authorization_revoked'):
                second.request('GET','info')
            self.assertNotEqual(second.token, first.token)
            with self.assertRaisesRegex(BridgeError,'authorization_required'):
                second.request('GET','info')

    def test_denied_or_invalid_status_does_not_save_credential(self):
        for status, error in [('denied', 'authorization_denied'), ([], 'invalid_response')]:
            with self.subTest(error=error), tempfile.TemporaryDirectory() as directory:
                def handle(request):
                    if request.url.path.endswith('/pairing/request'):
                        return httpx.Response(200, json={
                            'state': 'pending', 'device_code': 'AAAA-BBBB-CCCC-DDDD', 'expires_in': 30,
                        })
                    if request.url.path.endswith('/pairing/status'):
                        return httpx.Response(200, json={'state': status})
                    self.assertTrue(request.url.path.endswith('/info'))
                    return httpx.Response(401, json={'code': 'unauthorized'})

                client = httpx.Client(base_url='http://test/', transport=httpx.MockTransport(handle))
                with client:
                    bridge = Bridge('http://test', client=client, credential_directory=directory)
                    previous = bridge.credentials.data.copy()
                    with self.assertRaisesRegex(BridgeError, error):
                        bridge.login('rp_' + 'A' * 32)
                    self.assertEqual(bridge.credentials.data, previous)
                    credentials = Bridge('http://test', client=client, credential_directory=directory).credentials
                    self.assertEqual(credentials.data, previous)

    def test_client_and_server_isolation_and_no_broadcast(self):
        with tempfile.TemporaryDirectory() as directory:
            def handle(request):
                self.assertEqual(request.method, 'GET')
                return httpx.Response(401,json={'code':'unauthorized'})
            a=Bridge('http://test',credential_directory=directory,client_name='Codex',client=httpx.Client(base_url='http://test/',transport=httpx.MockTransport(handle)))
            b=Bridge('http://test',credential_directory=directory,client_name='Claude')
            c=Bridge('http://other',credential_directory=directory,client_name='Codex')
            self.assertEqual(len({a.token,b.token,c.token}),3)
            with self.assertRaisesRegex(BridgeError,'authorization_required'):
                a.request('GET','info')

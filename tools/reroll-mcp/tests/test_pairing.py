import hashlib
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
            state = {'approved': False, 'logins': 0, 'token': None}
            code = 'rp_' + 'A' * 32
            def handle(request):
                if request.url.path.endswith('/pairing/start'):
                    import json
                    body = json.loads(request.content)
                    self.assertFalse(request.headers.get('Authorization'))
                    self.assertEqual(body['code'], code)
                    self.assertEqual(body['token_hash'], hashlib.sha256(first.token.encode()).hexdigest())
                    state.update(approved=True, token='Bearer ' + first.token, logins=state['logins'] + 1)
                    return httpx.Response(200, json={'state': 'approved'})
                if state['approved']:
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
            self.assertTrue(first.login(code)['ok'])
            self.assertTrue(first.request('GET','info')['ok'])
            second = bridge()
            self.assertEqual(second.token, first.token)
            self.assertTrue(second.request('GET','info')['ok'])
            self.assertEqual(state['logins'], 1)
            self.assertEqual(second.credentials.path.stat().st_mode & 0o777, 0o600)
            state['approved'] = False
            with self.assertRaisesRegex(BridgeError,'authorization_revoked'):
                second.request('GET','info')
            self.assertNotEqual(second.token, first.token)
            with self.assertRaisesRegex(BridgeError,'authorization_required'):
                second.request('GET','info')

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

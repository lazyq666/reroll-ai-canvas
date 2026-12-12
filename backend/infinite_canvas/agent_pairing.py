"""Exchange a signed-in account's one-time code for its Agent credential."""
import json
import re
import secrets
import time
import uuid

from fastapi import Request
from fastapi.responses import JSONResponse


class AgentPairing:
    def __init__(self, auth, workspace_identity=lambda: ''):
        self.auth = auth
        self.workspace_identity = workspace_identity
        with auth._connect() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS agent_pairing_codes (
                id TEXT NOT NULL, code_hash TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                workspace_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
                UNIQUE(user_id, workspace_id)
            )''')

    @staticmethod
    def check_actor(actor):
        if not actor or actor['role'] not in {'admin', 'designer'} or actor['status'] != 'active':
            raise PermissionError('forbidden')

    @staticmethod
    def check_enabled(db):
        enabled = db.execute("SELECT value FROM agent_preferences WHERE key='enabled'").fetchone()
        if not enabled or enabled[0] != 'true':
            raise PermissionError('agent_access_disabled')

    def issue(self, actor):
        self.check_actor(actor)
        now = int(time.time())
        code = 'rp_' + secrets.token_urlsafe(24)
        expires = now + 300
        with self.auth._connect(invalidate_cache=False) as db:
            db.execute('BEGIN IMMEDIATE')
            self.check_enabled(db)
            self.check_actor(db.execute('SELECT role,status FROM users WHERE id=?', (actor['id'],)).fetchone())
            db.execute('DELETE FROM agent_pairing_codes WHERE expires_at<=?', (now,))
            db.execute('''INSERT INTO agent_pairing_codes VALUES (?,?,?,?,?)
                ON CONFLICT(user_id,workspace_id) DO UPDATE SET
                id=excluded.id, code_hash=excluded.code_hash, expires_at=excluded.expires_at''',
                (uuid.uuid4().hex, self.auth._token_hash(code), actor['id'], self.workspace_identity(), expires))
        return {'code': code, 'expires_at': expires}

    def start(self, digest, name, code):
        if not isinstance(digest, str) or not re.fullmatch(r'[a-f0-9]{64}', digest):
            raise ValueError('invalid_pairing')
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
            raise ValueError('invalid_name')
        if code is None:
            if not self.auth.agent_settings()['enabled']:
                raise PermissionError('agent_access_disabled')
            raise ValueError('pairing_code_required')
        if not isinstance(code, str) or not re.fullmatch(r'rp_[A-Za-z0-9_-]{32}', code):
            raise ValueError('pairing_code_invalid')
        now = int(time.time())
        workspace = self.workspace_identity()
        code_hash = self.auth._token_hash(code)
        with self.auth._connect(invalidate_cache=False) as db:
            # Misses stay read-only. Recheck the code after acquiring the lock so
            # concurrent exchanges and account changes cannot both succeed.
            lookup = 'SELECT * FROM agent_pairing_codes WHERE code_hash=? AND workspace_id=? AND expires_at>?'
            lookup_args = (code_hash, workspace, now)
            if not db.execute(lookup, lookup_args).fetchone():
                raise ValueError('pairing_code_invalid')
            db.execute('BEGIN IMMEDIATE')
            self.check_enabled(db)
            row = db.execute(lookup, (code_hash, workspace, int(time.time()))).fetchone()
            if not row:
                raise ValueError('pairing_code_invalid')
            user_id = row['user_id']
            self.check_actor(db.execute('SELECT role,status FROM users WHERE id=?', (user_id,)).fetchone())
            if db.execute('SELECT 1 FROM agent_tokens WHERE token_hash=?', (digest,)).fetchone():
                raise ValueError('credential_already_used')
            count = db.execute('SELECT count(*) FROM agent_tokens WHERE user_id=? AND revoked_at IS NULL AND (expires_at=0 OR expires_at>?)', (user_id, now)).fetchone()[0]
            if count >= 10:
                raise ValueError('token_limit')
            db.execute('''INSERT INTO agent_tokens
                (id,user_id,token_hash,name,scopes,created_at,workspace_id) VALUES (?,?,?,?,?,?,?)''',
                (uuid.uuid4().hex, user_id, digest, name.strip(), '["authoring", "run"]', now, workspace))
            db.execute('DELETE FROM agent_pairing_codes WHERE code_hash=?', (code_hash,))
        return {'state': 'approved'}

    def status(self, token):
        if not isinstance(token, str) or len(token) > 200:
            raise ValueError('invalid_pairing')
        try:
            self.auth.authenticate_agent(token, '', workspace_id=self.workspace_identity(), record_use=False)
        except PermissionError:
            return {'state': 'expired'}
        return {'state': 'approved'}

    def pending(self, actor):
        self.check_actor(actor)
        with self.auth._connect(read_only=True) as db:
            rows = db.execute('''SELECT id,expires_at FROM agent_pairing_codes
                WHERE user_id=? AND workspace_id=? AND expires_at>?''',
                (actor['id'], self.workspace_identity(), int(time.time()))).fetchall()
        return {'requests': [dict(row) for row in rows], 'account': actor['username'],
                'enabled': self.auth.agent_settings()['enabled'], 'can_enable': actor['role'] == 'admin'}

    def install(self, app):
        async def body(request):
            raw = bytearray()
            async for chunk in request.stream():
                raw.extend(chunk)
                if len(raw) > 2048:
                    raise ValueError('invalid_pairing')
            value = json.loads(raw)
            if not isinstance(value, dict):
                raise ValueError('invalid_pairing')
            return value

        def error_response(error):
            codes = {'invalid_pairing', 'invalid_name', 'credential_already_used', 'forbidden',
                     'agent_access_disabled', 'token_limit', 'pairing_code_required', 'pairing_code_invalid'}
            code = str(error) if str(error) in codes else 'invalid_pairing'
            return JSONResponse(status_code=403 if isinstance(error, PermissionError) else 400,
                                content={'code': code}, headers={'Cache-Control': 'no-store'})

        async def dispatch(request, action):
            try:
                return JSONResponse(action(await body(request)), headers={'Cache-Control': 'no-store'})
            except (ValueError, PermissionError) as error:
                return error_response(error)

        @app.post('/api/agent/pairing/start')
        async def start(request: Request):
            return await dispatch(request, lambda data: self.start(data.get('token_hash'), data.get('name'), data.get('code')))

        @app.post('/api/agent/pairing/status')
        async def status(request: Request):
            return await dispatch(request, lambda data: self.status(data.get('token')))

        @app.post('/api/account/agent-pairings/code')
        def issue(request: Request):
            try:
                return JSONResponse(self.issue(request.state.user), headers={'Cache-Control': 'no-store'})
            except PermissionError as error:
                return error_response(error)

        @app.get('/api/account/agent-pairings')
        def pending(request: Request):
            return JSONResponse(self.pending(request.state.user), headers={'Cache-Control': 'no-store'})

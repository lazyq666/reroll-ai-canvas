"""Pair one requesting device after its code is confirmed by the signing account."""
import json
import re
import secrets
import time
import uuid

from fastapi import Request
from fastapi.responses import JSONResponse


INVITATION_SECONDS = 300
MAX_DEVICE_REQUESTS = 128
INVITATION_CODE = re.compile(r'rp_[A-Za-z0-9_-]{32}')
DEVICE_CODE = re.compile(r'[A-F0-9]{4}(?:-[A-F0-9]{4}){3}')
DEVICE_SECRET = re.compile(r'reroll_agent_[A-Za-z0-9_-]{43}')
ACTIVE_INVITATION = '''SELECT * FROM agent_pairing_codes
    WHERE code_hash=? AND workspace_id=? AND expires_at>?'''
ACTIVE_DEVICE = '''SELECT device.*, invite.user_id, invite.expires_at
    FROM agent_pairing_devices AS device
    JOIN agent_pairing_codes AS invite ON invite.code_hash=device.invitation_hash
    WHERE invite.workspace_id=? AND invite.expires_at>?'''
NO_STORE = {'Cache-Control': 'no-store'}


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
            db.execute('''CREATE TABLE IF NOT EXISTS agent_pairing_devices (
                token_hash TEXT PRIMARY KEY,
                invitation_hash TEXT NOT NULL REFERENCES agent_pairing_codes(code_hash) ON DELETE CASCADE,
                device_code TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('pending', 'denied', 'approved'))
            )''')
            db.execute('''CREATE INDEX IF NOT EXISTS agent_pairing_devices_invitation
                ON agent_pairing_devices (invitation_hash)''')

    @staticmethod
    def check_actor(actor):
        if not actor or actor['role'] not in {'admin', 'designer'} or actor['status'] != 'active':
            raise PermissionError('forbidden')

    @staticmethod
    def check_enabled(db):
        enabled = db.execute("SELECT value FROM agent_preferences WHERE key='enabled'").fetchone()
        if not enabled or enabled[0] != 'true':
            raise PermissionError('agent_access_disabled')

    @staticmethod
    def check_token_limit(db, user_id, now):
        count = db.execute('''SELECT count(*) FROM agent_tokens WHERE user_id=?
            AND revoked_at IS NULL AND (expires_at=0 OR expires_at>?)''', (user_id, now)).fetchone()[0]
        if count >= 10:
            raise ValueError('token_limit')

    def check_current_actor(self, db, user_id):
        self.check_actor(db.execute('SELECT role,status FROM users WHERE id=?', (user_id,)).fetchone())

    def issue(self, actor):
        self.check_actor(actor)
        user_id, workspace = actor['id'], self.workspace_identity()
        code = 'rp_' + secrets.token_urlsafe(24)
        with self.auth._connect(invalidate_cache=False) as db:
            db.execute('BEGIN IMMEDIATE')
            self.check_enabled(db)
            self.check_current_actor(db, user_id)
            now = int(time.time())
            expires = now + INVITATION_SECONDS
            # A new invitation invalidates the previous invitation and its device requests.
            db.execute('''DELETE FROM agent_pairing_codes
                WHERE expires_at<=? OR (user_id=? AND workspace_id=?)''', (now, user_id, workspace))
            db.execute('INSERT INTO agent_pairing_codes VALUES (?,?,?,?,?)',
                       (uuid.uuid4().hex, self.auth._token_hash(code), user_id, workspace, expires))
        return {'code': code, 'expires_at': expires}

    def request(self, digest, name, code):
        if not isinstance(digest, str) or not re.fullmatch(r'[a-f0-9]{64}', digest):
            raise ValueError('invalid_pairing')
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
            raise ValueError('invalid_name')
        if code is None:
            if not self.auth.agent_settings()['enabled']:
                raise PermissionError('agent_access_disabled')
            raise ValueError('pairing_code_required')
        if not isinstance(code, str) or not INVITATION_CODE.fullmatch(code):
            raise ValueError('pairing_code_invalid')
        workspace, code_hash = self.workspace_identity(), self.auth._token_hash(code)
        with self.auth._connect(invalidate_cache=False) as db:
            if not db.execute(ACTIVE_INVITATION, (code_hash, workspace, int(time.time()))).fetchone():
                raise ValueError('pairing_code_invalid')
            db.execute('BEGIN IMMEDIATE')
            self.check_enabled(db)
            now = int(time.time())
            invite = db.execute(ACTIVE_INVITATION, (code_hash, workspace, now)).fetchone()
            if not invite:
                raise ValueError('pairing_code_invalid')
            self.check_current_actor(db, invite['user_id'])
            db.execute('DELETE FROM agent_pairing_codes WHERE expires_at<=?', (now,))
            if db.execute('SELECT 1 FROM agent_tokens WHERE token_hash=?', (digest,)).fetchone():
                raise ValueError('credential_already_used')
            previous = db.execute('SELECT * FROM agent_pairing_devices WHERE token_hash=?', (digest,)).fetchone()
            if previous:
                if previous['invitation_hash'] != code_hash:
                    raise ValueError('credential_already_used')
                if previous['state'] == 'denied':
                    raise ValueError('authorization_denied')
                device_code = previous['device_code']
            else:
                if db.execute("SELECT 1 FROM agent_pairing_devices WHERE invitation_hash=? AND state='approved'",
                              (code_hash,)).fetchone():
                    raise ValueError('pairing_closed')
                count = db.execute('SELECT count(*) FROM agent_pairing_devices WHERE invitation_hash=?', (code_hash,)).fetchone()[0]
                if count >= MAX_DEVICE_REQUESTS:
                    raise ValueError('pairing_request_limit')
                digits = secrets.token_hex(8).upper()
                device_code = '-'.join(digits[index:index + 4] for index in range(0, len(digits), 4))
                db.execute("INSERT INTO agent_pairing_devices VALUES (?,?,?,?,'pending')",
                           (digest, code_hash, device_code, name.strip()))
        return {'state': 'pending', 'device_code': device_code, 'expires_in': invite['expires_at'] - now}

    def decide(self, actor, device_code, approve):
        self.check_actor(actor)
        if type(approve) is not bool or not isinstance(device_code, str):
            raise ValueError('invalid_pairing')
        device_code = device_code.strip().upper()
        if not DEVICE_CODE.fullmatch(device_code):
            raise ValueError('pairing_device_invalid')
        user_id, workspace = actor['id'], self.workspace_identity()
        with self.auth._connect(invalidate_cache=False) as db:
            db.execute('BEGIN IMMEDIATE')
            self.check_current_actor(db, user_id)
            now = int(time.time())
            device = db.execute(ACTIVE_DEVICE + ' AND invite.user_id=? AND device.device_code=?',
                                (workspace, now, user_id, device_code)).fetchone()
            if not device:
                raise PermissionError('pairing_device_unavailable')
            if device['state'] != 'pending':
                raise ValueError('pairing_closed')
            state = 'approved' if approve else 'denied'
            if approve:
                self.check_enabled(db)
                self.check_token_limit(db, user_id, now)
                # Only the selected device can complete. Denials leave the invitation usable.
                db.execute('DELETE FROM agent_pairing_devices WHERE invitation_hash=? AND token_hash<>?',
                           (device['invitation_hash'], device['token_hash']))
            db.execute('UPDATE agent_pairing_devices SET state=? WHERE token_hash=?', (state, device['token_hash']))
        return {'state': state}

    def digest_for_device(self, token):
        if not isinstance(token, str) or not DEVICE_SECRET.fullmatch(token):
            raise ValueError('invalid_pairing')
        return self.auth._token_hash(token)

    def status(self, token):
        digest = self.digest_for_device(token)
        workspace = self.workspace_identity()
        with self.auth._connect(read_only=True) as db:
            row = db.execute(ACTIVE_DEVICE + ' AND device.token_hash=?',
                             (workspace, int(time.time()), digest)).fetchone()
        if row:
            return {'state': row['state']}
        try:
            self.auth.authenticate_agent(token, '', workspace_id=workspace, record_use=False)
        except PermissionError:
            return {'state': 'expired'}
        return {'state': 'approved'}

    def complete(self, token):
        digest = self.digest_for_device(token)
        workspace = self.workspace_identity()
        with self.auth._connect(invalidate_cache=False) as db:
            db.execute('BEGIN IMMEDIATE')
            now = int(time.time())
            device = db.execute(ACTIVE_DEVICE + ' AND device.token_hash=?', (workspace, now, digest)).fetchone()
            if not device or device['state'] != 'approved':
                raise PermissionError('pairing_not_approved')
            user_id = device['user_id']
            self.check_enabled(db)
            self.check_current_actor(db, user_id)
            self.check_token_limit(db, user_id, now)
            if db.execute('SELECT 1 FROM agent_tokens WHERE token_hash=?', (digest,)).fetchone():
                raise ValueError('credential_already_used')
            db.execute('''INSERT INTO agent_tokens
                (id,user_id,token_hash,name,scopes,created_at,workspace_id) VALUES (?,?,?,?,?,?,?)''',
                (uuid.uuid4().hex, user_id, digest, device['name'], '["authoring", "run"]', now, workspace))
            db.execute('DELETE FROM agent_pairing_codes WHERE code_hash=?', (device['invitation_hash'],))
        return {'state': 'approved'}

    def pending(self, actor):
        self.check_actor(actor)
        with self.auth._connect(read_only=True) as db:
            rows = db.execute('''SELECT invite.id,invite.expires_at FROM agent_pairing_codes AS invite
                WHERE invite.user_id=? AND invite.workspace_id=? AND invite.expires_at>?
                AND NOT EXISTS (SELECT 1 FROM agent_pairing_devices AS device
                    WHERE device.invitation_hash=invite.code_hash AND device.state='approved')''',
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
                     'agent_access_disabled', 'token_limit', 'pairing_code_required', 'pairing_code_invalid',
                     'pairing_request_limit', 'pairing_device_invalid', 'pairing_device_unavailable',
                     'pairing_not_approved', 'pairing_closed', 'authorization_denied'}
            code = str(error) if str(error) in codes else 'invalid_pairing'
            return JSONResponse(status_code=403 if isinstance(error, PermissionError) else 400,
                                content={'code': code}, headers=NO_STORE)

        async def dispatch(request, action):
            try:
                return JSONResponse(action(await body(request)), headers=NO_STORE)
            except (ValueError, PermissionError) as error:
                return error_response(error)

        @app.post('/api/agent/pairing/start')
        def legacy_start():
            return JSONResponse({'code': 'pairing_update_required'}, status_code=409, headers=NO_STORE)

        @app.post('/api/agent/pairing/request')
        async def request_device(request: Request):
            return await dispatch(request, lambda data: self.request(data.get('token_hash'), data.get('name'), data.get('code')))

        @app.post('/api/agent/pairing/status')
        async def status(request: Request):
            return await dispatch(request, lambda data: self.status(data.get('token')))

        @app.post('/api/agent/pairing/complete')
        async def complete(request: Request):
            return await dispatch(request, lambda data: self.complete(data.get('token')))

        @app.post('/api/account/agent-pairings/code')
        def issue(request: Request):
            try:
                return JSONResponse(self.issue(request.state.user), headers=NO_STORE)
            except PermissionError as error:
                return error_response(error)

        @app.post('/api/account/agent-pairings/decision')
        async def decide(request: Request):
            return await dispatch(request, lambda data: self.decide(request.state.user, data.get('device_code'), data.get('approve')))

        @app.get('/api/account/agent-pairings')
        def pending(request: Request):
            try:
                return JSONResponse(self.pending(request.state.user), headers=NO_STORE)
            except PermissionError as error:
                return error_response(error)

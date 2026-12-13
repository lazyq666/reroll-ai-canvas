"""Issue same-origin, single-use grants and redeem them into scoped devices."""

import asyncio
import base64
import json
import re
import secrets
import time
import uuid

from fastapi import Request
from fastapi.responses import JSONResponse

from .agent_installer import NO_STORE, installer_origin, lan_addresses


BOOTSTRAP_TTL = 600
GRANT = re.compile(r'rsb_[A-Za-z0-9_-]{43}')
DIGEST = re.compile(r'[a-f0-9]{64}')


class AgentBootstrap:
    def __init__(self, auth, identity):
        self.auth = auth
        self.identity = identity

    def check_user(self, db, user_id):
        if not self.auth.agent_enabled(db):
            raise PermissionError('agent_access_disabled')
        actor = db.execute('SELECT role,status FROM users WHERE id=?', (user_id,)).fetchone()
        if actor is None or actor['role'] not in {'admin', 'designer'} or actor['status'] != 'active':
            raise PermissionError('forbidden')

    def issue(self, user_id, target):
        identity = self.identity()
        workspace = identity['workspace_id']
        if not workspace:
            raise ValueError('workspace_unavailable')
        grant = 'rsb_' + secrets.token_urlsafe(32)
        with self.auth._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            self.check_user(db, user_id)
            now = int(time.time())
            db.execute('DELETE FROM agent_bootstrap_grants WHERE expires_at<=?', (now,))
            db.execute('INSERT INTO agent_bootstrap_grants VALUES (?,?,?,?,?)',
                       (self.auth._token_hash(grant), user_id, workspace, target, now + BOOTSTRAP_TTL))
        envelope = json.dumps({**identity, 'target': target, 'grant': grant}, separators=(',', ':'))
        return {'bootstrap': base64.urlsafe_b64encode(envelope.encode()).decode().rstrip('='),
                'expires_at': now + BOOTSTRAP_TTL}

    def redeem(self, target, body):
        grant, token_hash, name = (body.get(field) for field in ('grant', 'token_hash', 'name'))
        if not isinstance(grant, str) or not GRANT.fullmatch(grant):
            raise ValueError('bootstrap_unavailable')
        if not isinstance(token_hash, str) or not DIGEST.fullmatch(token_hash):
            raise ValueError('invalid_bootstrap')
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80 or not name.isprintable():
            raise ValueError('invalid_bootstrap')
        workspace = self.identity()['workspace_id']
        digest = self.auth._token_hash(grant)
        with self.auth._connect() as db:
            db.execute('BEGIN IMMEDIATE')
            if not self.auth.agent_enabled(db):
                raise PermissionError('agent_access_disabled')
            now = int(time.time())
            row = db.execute('''SELECT user_id FROM agent_bootstrap_grants
                WHERE digest=? AND workspace_id=? AND target_origin=? AND expires_at>?''',
                (digest, workspace, target, now)).fetchone()
            if row is None or not workspace:
                raise ValueError('bootstrap_unavailable')
            user_id = row['user_id']
            self.check_user(db, user_id)
            if db.execute('SELECT 1 FROM agent_tokens WHERE token_hash=?', (token_hash,)).fetchone():
                raise ValueError('invalid_bootstrap')
            count = db.execute('''SELECT count(*) FROM agent_tokens WHERE user_id=?
                AND revoked_at IS NULL AND (expires_at=0 OR expires_at>?)''', (user_id, now)).fetchone()[0]
            if count >= 10:
                raise ValueError('token_limit')
            db.execute('DELETE FROM agent_bootstrap_grants WHERE digest=?', (digest,))
            db.execute('''INSERT INTO agent_tokens(id,user_id,token_hash,name,scopes,created_at,workspace_id)
                VALUES (?,?,?,?,?,?,?)''',
                (uuid.uuid4().hex, user_id, token_hash, name.strip(), '["authoring", "run"]', now, workspace))
        return {'authorized': True}

    def install(self, app):
        async def read_body(request):
            if request.headers.get('content-type', '').partition(';')[0].strip().lower() != 'application/json':
                raise ValueError('invalid_bootstrap')
            data = bytearray()
            async for chunk in request.stream():
                if len(data) + len(chunk) > 4096:
                    raise ValueError('invalid_bootstrap')
                data.extend(chunk)
            try:
                body = json.loads(data)
            except RecursionError:
                raise ValueError('invalid_bootstrap') from None
            if not isinstance(body, dict):
                raise ValueError('invalid_bootstrap')
            return body

        def error_response(error):
            allowed = {'forbidden', 'agent_access_disabled', 'bootstrap_unavailable',
                       'workspace_unavailable', 'invalid_bootstrap', 'token_limit'}
            code = str(error) if str(error) in allowed else 'invalid_bootstrap'
            status = 403 if isinstance(error, PermissionError) else 400
            return JSONResponse({'code': code}, status_code=status, headers=NO_STORE)

        @app.post('/api/account/agent-bootstrap')
        async def issue(request: Request):
            try:
                origin = installer_origin(str(request.base_url))
                if (request.headers.get('origin') != origin
                        or request.headers.get('x-reroll-intent') != 'agent-bootstrap'):
                    raise PermissionError('forbidden')
                target = installer_origin((await read_body(request)).get('target'))
                if target != origin and target not in lan_addresses(request):
                    raise PermissionError('forbidden')
                result = await asyncio.to_thread(self.issue, request.state.user['id'], target)
                return JSONResponse(result, headers=NO_STORE)
            except (ValueError, PermissionError) as error:
                return error_response(error)

        @app.post('/api/agent/bootstrap/redeem')
        async def redeem(request: Request):
            try:
                target = installer_origin(str(request.base_url))
                result = await asyncio.to_thread(self.redeem, target, await read_body(request))
                return JSONResponse(result, headers=NO_STORE)
            except (ValueError, PermissionError) as error:
                return error_response(error)

"""CLI onboarding and target selection shared by all command entry points."""
import getpass
import json
import os
import sys
from urllib.parse import quote, urlencode

from bridge import BridgeError
from cli_http import Client
from credentials import credential_path
from reroll_cli_i18n import tr
from targets import DEFAULT_URL, Target, TargetError, canonical_url, default_name, probe, url_port


ACCESS_COMMANDS = {'doctor', 'status', 'login', 'targets', 'profiles', 'use'}


def credential_options(target):
    return {
        'client_name': os.environ.get('REROLL_CLIENT_NAME', 'Reroll CLI'),
        'credential_directory': os.environ.get('REROLL_CREDENTIAL_DIR'),
    }


def configured_token(args, target, profiles):
    token = os.environ.get('REROLL_AGENT_TOKEN', '')
    if not token:
        return ''
    url = os.environ.get('REROLL_URL')
    if url:
        if canonical_url(url) != target.url:
            return ''
        if any(item.url == target.url and item.identity != target.identity for item in profiles.saved().values()):
            return ''
        return token
    overridden = args.target or os.environ.get('REROLL_TARGET') or profiles.default()
    return token if target.url == DEFAULT_URL and not overridden else ''


def credential_file(target):
    options = credential_options(target)
    return credential_path(target.url, options['client_name'], options['credential_directory'], scope=target.credential_scope)


def row(target, default, health):
    status = 'offline' if not health else 'ready'
    if health and target.service_id and target.identity != (health['service_id'], health['workspace_id']):
        status = 'changed'
    name = target.name or default_name(target.url)
    return {'name': name, 'url': target.url, 'port': url_port(target.url),
            'workspace_id': target.workspace_id, 'service_id': target.service_id,
            'credential_path': str(credential_file(target)), 'health': status,
            'default': bool(target.name and target.name == default)}


def resolve_target(profiles, args):
    selector = args.target or os.environ.get('REROLL_TARGET') or os.environ.get('REROLL_URL') or None
    target = profiles.resolve(selector)
    token = configured_token(args, target, profiles)
    health = probe(target.url)
    if token and not target.service_id and args.command not in ACCESS_COMMANDS:
        if not health:
            # Explicit credentials still support an older server before its
            # first identity-aware connection. A saved binding always wins.
            return target, token
        target = profiles.save(target.bind(health), default=False)
    return target.bind(health), token


def print_payload(args, payload, lines=()):
    if args.json or not lines:
        print(json.dumps(payload, ensure_ascii=False))
    else:
        print('\n'.join(lines))


def access_command(args, profiles, bridge_factory):
    command = args.command
    if command in ('targets', 'profiles'):
        saved = profiles.saved()
        default = profiles.default()
        status, live = profiles.health(saved)
        choices = [row(target, default, status.get(target.url)) for target in saved.values()]
        for url, identity in live.items():
            target = Target(url).bind(identity)
            if not any(item.url == url and item.identity == target.identity for item in saved.values()):
                choices.append(row(target, default, identity))
        selection_error = None
        selected_name = default
        selector = args.target or os.environ.get('REROLL_TARGET') or os.environ.get('REROLL_URL')
        if selector:
            try:
                selected = profiles.resolve(selector)
            except TargetError as error:
                selection_error = error.code
            else:
                if not any(item['url'] == selected.url and item['service_id'] == selected.service_id for item in choices):
                    health = status[selected.url] if selected.url in status else probe(selected.url)
                    if health and not selected.service_id:
                        selected = selected.bind(health)
                    if not any(item['url'] == selected.url and item['service_id'] == selected.service_id for item in choices):
                        choices.append(row(selected, default, health))
                selected_name = selected.name or default_name(selected.url)
        lines = [f"{'* ' if item['default'] else '  '}{item['name']}\t{item['url']}\t{item['workspace_id'] or '—'}\t{tr('health_' + item['health'])}" for item in choices]
        if selection_error:
            lines.append(tr(selection_error))
        print_payload(args, {'targets': choices, 'selected': selected_name, 'selection_error': selection_error}, lines or [tr('no_targets')])
        return 0
    if command == 'use':
        target = profiles.resolve(args.selector, fresh=bool(args.name))
        health = probe(target.url)
        selected = profiles.save(target.bind(health), args.name)
        print_payload(args, {'target': row(selected, selected.name, health)}, [tr('target_selected', name=selected.name, url=selected.url)])
        return 0

    target, token = resolve_target(profiles, args)
    if command == 'login' and not target.name:
        target = profiles.save(target, default=False)
    health = {'service_id': target.service_id, 'workspace_id': target.workspace_id}
    target_row = row(target, profiles.default(), health)
    skill = str(profiles.root / 'skills/reroll/SKILL.md')
    if command == 'login':
        bridge = bridge_factory(target.url, token=token, binding=target, **credential_options(target))
        try:
            info = bridge.login(None)
        except BridgeError as error:
            if error.code != 'authorization_required':
                raise
            if args.code_stdin:
                code = sys.stdin.readline(256).strip()
            elif sys.stdin.isatty():
                print(tr('authorization_required', url=target.url), file=sys.stderr)
                code = getpass.getpass(tr('pairing_code_prompt')).strip()
            else:
                raise
            def show_device_code(value):
                print(tr('pairing_show_device', code=value, url=target.url), file=sys.stderr, flush=True)

            info = bridge.login(code, on_device_code=show_device_code)
        print_payload(args, {'authorization': 'authorized', 'target': target_row},
                      [tr('login_success', account=info.get('account', {}).get('username', ''), url=target.url)])
        return 0

    account = None
    has_approved_grant = bool(token)
    try:
        if token or credential_file(target).is_file():
            bridge = bridge_factory(target.url, token=token, binding=target, **credential_options(target))
            has_approved_grant = has_approved_grant or bool(bridge.credentials and bridge.credentials.data['approved'])
            info = bridge.info()
            account = info.get('account', {}).get('username')
            authorization = 'authorized'
        else:
            response = Client(target.url, headers=target.headers, timeout=5).get('api/agent/v1/info')
            code = response.json().get('code', 'unauthorized')
            if code not in {'unauthorized', 'agent_access_disabled'}:
                raise BridgeError(code)
            authorization = 'disabled' if code == 'agent_access_disabled' else 'required'
    except BridgeError as error:
        states = {'unauthorized': 'revoked' if has_approved_grant else 'required',
                  'forbidden': 'forbidden', 'agent_access_disabled': 'disabled'}
        if error.code not in states:
            raise
        authorization = states[error.code]
    lines = [f"{target_row['name']}\t{target.url}\t{target.workspace_id or '—'}",
             tr('doctor_' + authorization, url=target.url, account=account or ''), tr('doctor_skill', path=skill)]
    print_payload(args, {'status': 'ready', 'target': target_row, 'authorization': authorization,
                         'account': account, 'skill_path': skill}, lines)
    return 0


def workspace_command(args, bridge):
    if args.command == 'canvases':
        payload = bridge.request('GET', 'canvases')
        lines = [f"{canvas['id']}\t{canvas['name']}" for canvas in payload['canvases']]
        print_payload(args, payload, lines)
    elif args.command == 'canvas':
        canvas_id = bridge.canvas(args.canvas or '')
        print_payload(args, bridge.request('GET', 'canvases/' + quote(canvas_id, safe='')))
    elif args.command == 'search':
        payload = bridge.search_corpus(
            args.query, kind=args.kind, media_kind=args.media_kind, model=args.model,
            canvas_id=args.canvas_id, succeeded_only=args.succeeded_only,
            limit=args.limit, offset=args.offset,
        )
        print_payload(args, payload, [] if args.json else corpus_summary(payload))
    elif args.command == 'upload':
        print_payload(args, bridge.import_media(args.file))
    elif args.command == 'media':
        canvas = bridge.canvas(args.canvas) if args.canvas else ''
        url = f'/api/agent/v1/media/{quote(args.media_id, safe="")}/content'
        if canvas:
            url += '?' + urlencode({'canvas': canvas})
        print_payload(args, bridge.download([{'outputs': [{'name': args.name, 'download_url': url}]}]))
    return 0


def corpus_summary(payload):
    def compact(text):
        return ''.join(char for char in ' '.join(text.split()) if char.isprintable())

    lines = []
    for item in payload['items']:
        label = tr('search_result_' + item['kind'])
        title = item['title'] or item['node_title'] or item['canvas_title']
        location = ' · '.join(compact(value) for value in (item['model'], item['canvas_title']) if value)
        lines.append(f"[{label}] {compact(title)}" + (f" — {location}" if location else ''))
        prompt = compact(item['prompt'])
        if prompt:
            lines.append('  ' + prompt[:160] + ('…' if len(prompt) > 160 else ''))
        if media := item.get('media'):
            lines.append('  ' + compact(media['media_id']))
    if payload.get('next_offset') is not None:
        lines.append(tr('search_more', offset=payload['next_offset']))
    return lines or [tr('search_empty')]

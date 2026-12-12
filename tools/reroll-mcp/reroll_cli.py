"""Generate images and videos through the paired Reroll service."""
import argparse
import io
import hashlib
import json
import mimetypes
import os
from pathlib import Path
import re
import sys
import tempfile
import time
from urllib.parse import quote
import uuid
import warnings
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor

try:
    from PIL import Image
except ImportError:
    Image = None

from bridge import Bridge, BridgeError, TRANSPORT_ERRORS
from cli_access import ACCESS_COMMANDS, access_command, credential_options, resolve_target, workspace_command
from cli_images import MIME, SUFFIXES, raster_info
from targets import Profiles, TargetError, DEFAULT_URL
from reroll_cli_i18n import tr


PIL_ERRORS = (Image.DecompressionBombError, Image.DecompressionBombWarning) if Image else ()
WORKSPACE_COMMANDS = {'canvases', 'canvas', 'upload', 'media', 'search'}
IMAGE_OPTIONS = ('quality', 'output_format', 'frame_size', 'frame_count', 'frame_duration_ms', 'output_compression', 'n')
VIDEO_OPTIONS = ('duration', 'fps', 'seed', 'reference_mode', 'generate_audio', 'camera_fixed',
                 'enhance_prompt', 'enable_upsample', 'watermark')
VIDEO_EXTENSIONS = frozenset(('.mp4', '.webm', '.mov', '.m4v', '.flv', '.avi', '.mkv'))
AV_EXTENSIONS = {
    'video': VIDEO_EXTENSIONS,
    'audio': frozenset(('.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac')),
}


class UsageError(ValueError):
    pass


class Formatter(argparse.HelpFormatter):
    def _format_usage(self, usage, actions, groups, prefix):
        return super()._format_usage(usage, actions, groups, tr('usage_prefix') if prefix is None else prefix)


class Parser(argparse.ArgumentParser):
    def __init__(self, *args, **kwargs):
        kwargs['formatter_class'] = Formatter
        super().__init__(*args, **kwargs)
        self._positionals.title = tr('arguments')
        self._optionals.title = tr('options')

    def error(self, message):
        raise UsageError()


def parser():
    result = Parser(prog='reroll', description=tr('description'), add_help=False, allow_abbrev=False)
    result.add_argument('-h', '--help', action='help', help=tr('help'))
    result.add_argument('--target', help=tr('target_help'))
    result.add_argument('--json', action='store_true', help=tr('json_help'))
    commands = result.add_subparsers(dest='command', parser_class=Parser, title=tr('commands'))
    for name in ('doctor', 'status', 'login', 'targets', 'profiles', 'use', 'models', 'generate', 'result', 'canvases', 'canvas', 'search', 'upload', 'media'):
        command = commands.add_parser(name, help=tr(name + '_help'), description=tr(name + '_help'), add_help=False, allow_abbrev=False)
        command.add_argument('-h', '--help', action='help', help=tr('help'))
        command.add_argument('--json', action='store_true', default=argparse.SUPPRESS, help=tr('json_help'))
        command.add_argument('--target', default=argparse.SUPPRESS, help=tr('target_help'))
        if name == 'login':
            command.add_argument('--code-stdin', action='store_true', help=tr('code_stdin_help'))
        if name == 'use':
            command.add_argument('selector', help=tr('target_help'))
            command.add_argument('--name', help=tr('profile_name_help'))
        if name == 'canvas':
            command.add_argument('canvas', nargs='?', help=tr('canvas_help'))
        if name == 'upload':
            command.add_argument('file', help=tr('local_file_help'))
        if name == 'media':
            command.add_argument('media_id', help=tr('media_id_help'))
            command.add_argument('--canvas', help=tr('canvas_help'))
            command.add_argument('--name', help=tr('media_name_help'))
        if name == 'models':
            command.add_argument('--kind', choices=('all', 'image', 'video'), default='all', help=tr('models_kind_help'))
        if name == 'search':
            command.add_argument('query', help=tr('search_query_help'))
            command.add_argument('--kind', choices=('all', 'solutions', 'prompts', 'assets', 'media'),
                                 default='all', help=tr('search_kind_help'))
            command.add_argument('--media-kind', choices=('all', 'image', 'video', 'text'),
                                 default='all', help=tr('search_media_kind_help'))
            command.add_argument('--model', default='', help=tr('search_model_help'))
            command.add_argument('--canvas-id', '--canvas', default='', help=tr('search_canvas_help'))
            command.add_argument('--succeeded-only', action='store_true', help=tr('search_succeeded_help'))
            command.add_argument('--limit', type=int, choices=range(1, 101), metavar='1-100', default=30,
                                 help=tr('search_limit_help'))
            command.add_argument('--offset', type=int, default=0, help=tr('search_offset_help'))
        if name in ('generate', 'result', 'media'):
            command.add_argument('--output', default='./reroll-output', help=tr('output_help'))
        if name == 'generate':
            command.add_argument('prompt', nargs='?', help=tr('prompt_help'))
            command.add_argument('--provider', help=tr('provider_help'))
            command.add_argument('--model', help=tr('model_help'))
            command.add_argument('--image', action='append', default=[], help=tr('image_help'))
            command.add_argument('--kind', choices=('image', 'video'), help=tr('generate_kind_help'))
            command.add_argument('--ratio', '--aspect-ratio', help=tr('ratio_help'))
            command.add_argument('--resolution', help=tr('resolution_help'))
            for flag in ('quality', 'output-format', 'frame-size', 'svg-model'):
                command.add_argument('--' + flag, help=tr(flag.replace('-', '_') + '_help'))
            for flag in ('frame-count', 'frame-duration-ms', 'output-compression', 'n'):
                command.add_argument('--' + flag, type=int, help=tr(flag.replace('-', '_') + '_help'))
            command.add_argument('--request-id', help=tr('request_help'))
            command.add_argument('--async', dest='async_mode', action='store_true', help=tr('async_help'))
            for flag in ('video', 'audio'):
                command.add_argument('--' + flag, action='append', default=[], help=tr(flag + '_help'))
            for flag in ('first-frame', 'last-frame'):
                command.add_argument('--' + flag, help=tr(flag.replace('-', '_') + '_help'))
            for flag in ('duration', 'fps', 'seed'):
                command.add_argument('--' + flag, type=int, help=tr(flag + '_help'))
            for flag in ('generate-audio', 'camera-fixed', 'enhance-prompt', 'enable-upsample', 'watermark'):
                command.add_argument('--' + flag, action=argparse.BooleanOptionalAction, default=None,
                                     help=tr(flag.replace('-', '_') + '_help'))
            command.add_argument('--reference-mode', choices=('image_to_video', 'first_last_frames', 'multimodal_all_around'),
                                 help=tr('reference_mode_help'))
        elif name == 'result':
            command.add_argument('run_id', nargs='?', help=tr('run_help'))
    return result


def empty_result():
    return {'status':'failed', 'request_id':None, 'run_id':None, 'provider_id':None, 'model':None,
        'operation':None, 'settings':{'requested_ratio':None,'ratio':None,'requested_resolution':None,'resolution':None},
        'inputs':[], 'outputs':[], 'error':None}


def prepare_directory(value):
    try:
        directory = Path(value).expanduser().resolve()
        directory.mkdir(parents=True, exist_ok=True)
        fd, temporary = tempfile.mkstemp(prefix='.reroll-check-', dir=directory)
        os.close(fd)
        Path(temporary).unlink()
        return directory
    except (OSError, ValueError):
        raise BridgeError('output_unwritable') from None


def image_info(source):
    try:
        prefix = source.read(512).lstrip(b"\xef\xbb\xbf \t\r\n")
        source.seek(0)
        if prefix.startswith(b"<"):
            content = source.read(8 * 1024 * 1024 + 1)
            source.seek(0)
            if len(content) > 8 * 1024 * 1024 or b"<!DOCTYPE" in content.upper() or b"<!ENTITY" in content.upper():
                raise ValueError()
            root = ET.fromstring(content)
            if root.tag not in ("svg", "{http://www.w3.org/2000/svg}svg"):
                raise ValueError()
            viewport = root.get("viewBox", "").replace(",", " ").split()
            dimensions = []
            for index, field in enumerate(("width", "height")):
                match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)(?:px)?", root.get(field, ""))
                dimensions.append(float(match[1]) if match else float(viewport[index + 2]) if len(viewport) == 4 else 0)
            if not all(0 < value <= 32768 for value in dimensions):
                raise ValueError()
            return *dimensions, "SVG"
        if Image is None:
            width, height, kind = raster_info(source)
            if not (0 < width * height <= 89_478_485 and width > 0 and height > 0):
                raise ValueError()
            return width, height, kind
        with warnings.catch_warnings():
            warnings.simplefilter('error', Image.DecompressionBombWarning)
            with Image.open(source) as image:
                image.verify()
            source.seek(0)
            with Image.open(source) as image:
                image.load()
                width, height = image.size
                kind = image.format
        if width <= 0 or height <= 0 or not kind:
            raise ValueError()
        return width, height, kind
    except (OSError, ValueError, SyntaxError, ET.ParseError, *PIL_ERRORS):
        raise BridgeError('invalid_image') from None


def read_images(paths, limits):
    images = []
    for index, value in enumerate(paths):
        try:
            path = Path(value).expanduser().resolve(strict=True)
            if not path.is_file():
                raise BridgeError('invalid_image', {'index':index + 1})
            maximum = limits.get('maximum_bytes')
            if maximum is not None and path.stat().st_size > maximum:
                raise BridgeError('image_too_large', {'index':index + 1, 'maximum_bytes':maximum})
            extensions = limits.get('extensions')
            if extensions and path.suffix.lower() not in extensions:
                raise BridgeError('unsupported_image_type', {'index':index + 1, 'extensions':extensions})
            with path.open('rb') as source:
                data = source.read(maximum + 1 if maximum is not None else -1)
            if maximum is not None and len(data) > maximum:
                raise BridgeError('image_too_large', {'index':index + 1, 'maximum_bytes':maximum})
            width, height, kind = image_info(io.BytesIO(data))
            images.append({'name':path.name,'data':data,'width':width,'height':height,'format':kind})
        except (OSError, ValueError) as error:
            if isinstance(error, BridgeError):
                raise
            raise BridgeError('invalid_image', {'index':index + 1}) from None
    return images


def capability(bridge, provider, model, operation):
    return bridge.request('GET', 'models/' + quote(provider, safe='') + '/' + quote(model, safe=''), params={'operation':operation})


def validate_parameter(value, rule, code, required_code, *, normalize=False):
    if value is None:
        if rule and rule.get('values') != [] and rule.get('required') and rule.get('default') in (None,''):
            raise BridgeError(required_code, {'options':rule.get('values',[])})
        return None
    options = (rule or {}).get('values', [])
    if normalize:
        matches = [item for item in options if isinstance(item,str) and item.casefold() == value.casefold()]
        if matches:
            return matches[0]
    elif value in options:
        return value
    raise BridgeError(code, {'options':options})


def validate_generate(args, cap, images):
    maximum_prompt = cap.get('authoring',{}).get('prompt_maximum_characters',100000)
    if len(args.prompt) > maximum_prompt:
        raise BridgeError('prompt_too_long',{'maximum':maximum_prompt})
    rules = cap.get('parameters',{})
    bounds = cap.get('inputs',{}).get('image',{})
    if len(images) > bounds.get('maximum',0) or (images and len(images) < bounds.get('minimum',0)):
        raise BridgeError('invalid_reference_count', {'minimum':bounds.get('minimum',0),'maximum':bounds.get('maximum',0)})
    if getattr(args, 'output_format', None) == 'gif':
        if args.ratio or args.resolution:
            raise BridgeError('image_format_conflict')
        return None
    if len(images) > 1 and (not args.ratio or args.ratio == 'auto'):
        raise BridgeError('explicit_ratio_required')
    if args.ratio == 'auto':
        if len(images) != 1:
            raise BridgeError('invalid_auto_ratio')
    else:
        validate_parameter(args.ratio, rules.get('aspect_ratio'), 'invalid_ratio', 'ratio_required')
    return validate_parameter(args.resolution, rules.get('resolution_tier'), 'invalid_resolution', 'resolution_required', normalize=True)


def list_models(bridge, kind):
    result = bridge.request('GET', 'models')
    models = [
        {**item, 'operations': {}}
        for item in result.get('models', [])
        if item.get('kind') in ('image', 'video') and kind in ('all', item['kind'])
    ]
    work = [(item, operation) for item in models for operation in (
        ('image.generate', 'image.edit') if item['kind'] == 'image' else ('video.generate',)
    )]

    def fetch(entry):
        item, operation = entry
        try:
            return capability(bridge, item['provider_id'], item['model'], operation)
        except BridgeError as error:
            if error.code not in ('model_unavailable', 'unsupported_operation',
                                  'model_operation_unavailable', 'image_operation_unsupported'):
                raise
            return None

    with ThreadPoolExecutor(max_workers=8) as pool:
        for (item, operation), details in zip(work, pool.map(fetch, work)):
            if details is not None:
                item['operations'][operation] = details
    return {**result, 'models': models}


def adopt_result(result, payload):
    if not isinstance(payload,dict) or not payload.get('run_id') or not isinstance(payload.get('status'),str):
        raise BridgeError('invalid_response')
    for key in result:
        if key in payload:
            result[key] = payload[key]


def generation_kind(args):
    video_requested = (args.video or args.audio or args.first_frame or args.last_frame
                       or any(getattr(args, field) is not None for field in VIDEO_OPTIONS))
    image_requested = args.svg_model or any(getattr(args, field) is not None for field in IMAGE_OPTIONS)
    if video_requested and (image_requested or args.kind == 'image') or image_requested and args.kind == 'video':
        raise UsageError()
    return args.kind or ('video' if video_requested else 'image' if image_requested else None)


def select_generation(bridge, args, kind):
    if args.request_id:
        try:
            found_kind, receipt = bridge.direct_run(request_id=args.request_id, kind=kind)
        except BridgeError as error:
            if error.code != 'run_not_found':
                raise
        else:
            if not isinstance(receipt, dict) or not receipt.get('run_id'):
                raise BridgeError('invalid_response')
            return found_kind, receipt, {}
    catalog = bridge.request('GET', 'models')
    matches = {item['kind'] for item in catalog.get('models', [])
               if item.get('provider_id') == args.provider and item.get('model') == args.model}
    kind = kind or ('image' if 'image' in matches else 'video')
    if kind not in matches:
        raise BridgeError('model_unavailable')
    return kind, None, catalog


def image_reference(bridge, image, replay):
    if replay:
        media_id = hashlib.sha256(image['data']).hexdigest()
    else:
        uploaded = bridge.direct_write('media', files={'file': (
            image['name'], io.BytesIO(image['data']), MIME.get(image['format']) or (Image.MIME.get(image['format']) if Image else None) or 'application/octet-stream',
        )})
        media_id = uploaded['media_id']
    return {'media_id': media_id, 'name': image['name']}


def image_inputs(bridge, args, result, catalog, replay):
    if not replay:
        cap = capability(bridge, args.provider, args.model, result['operation'])
        validate_generate(args, cap, args.image)
    images = read_images(args.image, catalog.get('media_upload', {}))
    body = {'images': [image_reference(bridge, image, replay) for image in images]}
    for field in ('ratio', 'resolution', *IMAGE_OPTIONS):
        if getattr(args, field) is not None:
            body[field] = getattr(args, field)
    if args.svg_model:
        body['svg'] = {'model': args.svg_model}
    return body


def media_file(value, kind, limits):
    try:
        path = Path(value).expanduser().resolve(strict=True)
        if not path.is_file():
            raise OSError()
        maximum = limits.get('maximum_bytes')
        extensions = limits.get('extensions')
        if path.suffix.lower() not in AV_EXTENSIONS[kind] or (extensions and path.suffix.lower() not in extensions):
            raise BridgeError('unsupported_media', {'kind': kind})
        size = path.stat().st_size
        if size == 0 or (maximum is not None and size > maximum):
            raise BridgeError('media_size_limit', {'kind': kind, 'maximum_bytes': maximum})
        return path
    except OSError:
        raise BridgeError('media_unavailable', {'kind': kind}) from None


def file_reference(bridge, path, kind, replay):
    with path.open('rb') as source:
        if replay:
            media_id = hashlib.file_digest(source, 'sha256').hexdigest()
        else:
            mime = mimetypes.guess_type(path.name)[0] or ''
            media_id = bridge.direct_write('media', files={'file': (
                path.name, source, mime if mime.startswith(kind + '/') else 'application/octet-stream',
            )})['media_id']
    return {'media_id': media_id, 'name': path.name}


def video_inputs(bridge, args, catalog, replay):
    settings = {field: getattr(args, field) for field in ('resolution', *VIDEO_OPTIONS)
                if getattr(args, field) is not None}
    if args.ratio is not None:
        settings['aspect_ratio'] = args.ratio
    maximum = catalog.get('video_prompt_maximum')
    if maximum is not None and len(args.prompt) > maximum:
        raise BridgeError('prompt_too_long', {'maximum': maximum})
    limits = catalog.get('media_upload', {})
    images = read_images(args.image, limits)
    frames = {role: read_images([getattr(args, role)], limits)[0]
              for role in ('first_frame', 'last_frame') if getattr(args, role)}
    media = {kind: [media_file(path, kind, limits) for path in getattr(args, kind)]
             for kind in AV_EXTENSIONS}
    return {
        **settings,
        'images': [image_reference(bridge, image, replay) for image in images],
        **{role: image_reference(bridge, image, replay) for role, image in frames.items()},
        **{kind + 's': [file_reference(bridge, path, kind, replay) for path in paths]
           for kind, paths in media.items()},
    }


def download(bridge, result, directory, deadline, clock, kind):
    outputs = result.get('outputs')
    if not isinstance(outputs, list) or not outputs:
        raise BridgeError('invalid_response')
    saved = []
    for index in range(len(outputs)):
        saved.append(download_output(bridge, result, directory, deadline, clock, kind, index))
    return saved


def download_output(bridge, result, directory, deadline, clock, media_kind, index):
    outputs = result.get('outputs')
    if not isinstance(outputs,list) or index >= len(outputs):
        raise BridgeError('invalid_response')
    output = outputs[index]
    run_id = str(result['run_id'])
    expected = f'/api/agent/v1/{media_kind}-runs/{quote(run_id, safe="")}/outputs/{index}'
    url = output.get('download_url','')
    if url != expected or not bridge.valid_download_url(url):
        raise BridgeError('invalid_download_url')
    temporary = None
    final = None
    try:
        if clock() >= deadline:
            raise TimeoutError()
        fd, name = tempfile.mkstemp(prefix='.reroll-download-', suffix='.part', dir=directory)
        temporary = Path(name)
        with os.fdopen(fd,'wb') as stream, bridge.client.stream('GET',url,timeout=max(0.01,min(60,deadline-clock()))) as response:
            if not response.is_success:
                response.read()
                try:
                    error = response.json()
                except ValueError:
                    error = {}
                code = error.get('code','download_failed') if isinstance(error,dict) else 'download_failed'
                raise BridgeError('authorization_revoked' if code == 'unauthorized' else code)
            for chunk in response.iter_bytes():
                if clock() >= deadline:
                    raise TimeoutError()
                stream.write(chunk)
            stream.flush()
            os.fsync(stream.fileno())
        name = Path(str(output.get('name') or media_kind).replace('\\', '/'))
        metadata = {}
        if media_kind == 'video':
            suffix = name.suffix.lower()
            if suffix not in VIDEO_EXTENSIONS or not temporary.stat().st_size:
                raise BridgeError('download_failed')
        else:
            with temporary.open('rb') as source:
                width, height, image_format = image_info(source)
            metadata = {'width': width, 'height': height}
            suffix = SUFFIXES.get(image_format)
            if suffix is None and Image:
                suffix = next((ext for ext, fmt in Image.registered_extensions().items() if fmt == image_format), None)
            if suffix is None:
                raise BridgeError('download_failed')
        stem = re.sub(r'[\x00-\x1f<>:"/\\|?*]', '_', name.stem).strip(' .')[:120] or media_kind
        for number in range(100000):
            target = directory / (stem + (f' ({number})' if number else '') + suffix)
            try:
                # Exclusive creation works on Windows and POSIX and never overwrites.
                with target.open('xb') as destination, temporary.open('rb') as source:
                    final = target
                    while chunk := source.read(1024 * 1024):
                        destination.write(chunk)
                    destination.flush()
                    os.fsync(destination.fileno())
                break
            except FileExistsError:
                continue
        else:
            raise BridgeError('download_failed')
        with final.open('rb') as source:
            source.read(1)
        if clock() >= deadline:
            raise TimeoutError()
        return {'path': str(final), **metadata}
    except (OSError, BridgeError, TimeoutError, KeyboardInterrupt, *TRANSPORT_ERRORS) as error:
        if final:
            final.unlink(missing_ok=True)
        if isinstance(error,(TimeoutError,KeyboardInterrupt)):
            raise
        if isinstance(error,BridgeError) and error.code != 'invalid_image':
            raise
        raise BridgeError('download_failed') from None
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def clean_details(value, token=''):
    if isinstance(value,dict):
        return {str(key):clean_details(item,token) for key,item in value.items() if not any(part in str(key).lower() for part in ('token','secret','password','authorization','api_key','instruction'))}
    if isinstance(value,list):
        return [clean_details(item,token) for item in value]
    if isinstance(value,str):
        text = value.replace(token,'<REDACTED>') if token else value
        return re.sub(r'(?:reroll_agent_|sk-)[A-Za-z0-9_-]+','<REDACTED>',text)
    if value is None or isinstance(value,(bool,int,float)):
        return value
    return None


def main(argv=None, *, bridge_factory=Bridge, clock=time.monotonic, sleep=time.sleep, wait_seconds=900):
    argv = list(sys.argv[1:] if argv is None else argv)
    json_mode = '--json' in argv
    result = empty_result()
    bridge = None
    url = DEFAULT_URL
    async_mode = False
    submitting = False
    try:
        args, unknown = parser().parse_known_args(argv)
        if unknown or not args.command:
            raise UsageError()
        if args.command == 'search' and args.offset < 0:
            raise UsageError()
        profiles = Profiles()
        if args.command in ACCESS_COMMANDS:
            return access_command(args, profiles, bridge_factory)
        kind = None
        if args.command == 'generate':
            if args.prompt is None or not args.provider or not args.model:
                raise UsageError()
            kind = generation_kind(args)
            result.update(request_id=args.request_id or 'req_' + uuid.uuid4().hex,
                          provider_id=args.provider, model=args.model)
            result['settings'].update(requested_ratio=args.ratio, requested_resolution=args.resolution)
            if not args.prompt.strip():
                raise BridgeError('invalid_prompt')
            if not 1 <= len(result['request_id']) <= 160 or not result['request_id'].isprintable():
                raise BridgeError('invalid_request_id')
        elif args.command == 'result':
            if not args.run_id:
                raise UsageError()
            result['run_id'] = args.run_id
        async_mode = args.command == 'generate' and args.async_mode
        directory = prepare_directory(args.output) if args.command in {'generate', 'result', 'media'} and not async_mode else None
        target, token = resolve_target(profiles, args)
        url = target.url
        options = credential_options(target)
        if target.service_id:
            options['binding'] = target
        if args.command == 'upload':
            options['roots'] = [Path(args.file).expanduser().resolve().parent]
        if args.command == 'media':
            options['download_directory'] = directory
        bridge = bridge_factory(url, token=token, **options)
        if args.command in WORKSPACE_COMMANDS:
            bridge.authorize()
            return workspace_command(args, bridge)
        if args.command == 'models':
            payload = list_models(bridge, args.kind)
            if json_mode:
                print(json.dumps(payload, ensure_ascii=False))
            else:
                for item in payload['models']:
                    print(item['kind'], item['provider_id'], item['model'], sep='\t')
            return 0
        bridge.authorize()
        if args.command == 'generate':
            kind, existing, catalog = select_generation(bridge, args, kind)
            if existing is not None:
                result['run_id'] = existing['run_id']
            if kind == 'image':
                result['operation'] = 'image.edit' if args.image else 'image.generate'
                inputs = image_inputs(bridge, args, result, catalog, existing is not None)
            else:
                result['operation'] = 'video.generate'
                inputs = video_inputs(bridge, args, catalog, existing is not None)
            body = {'request_id': result['request_id'], 'prompt': args.prompt,
                    'provider_id': args.provider, 'model': args.model, **inputs}
            deadline = clock() + wait_seconds
            submitting = True
            payload = bridge.direct_write(f'{kind}-runs', body=body, key=result['request_id'],
                                          deadline=deadline, clock=clock, sleep=sleep)
            adopt_result(result, payload)
            submitting = False
        else:
            deadline = clock() + wait_seconds
            kind, payload = bridge.direct_run(run_id=args.run_id, deadline=deadline, clock=clock)
            adopt_result(result, payload)
        if async_mode:
            if result['status'] in ('failed', 'canceled', 'cancelled', 'discarded'):
                raw = result.get('error') or {}
                raise BridgeError(raw.get('code', 'generation_failed'), raw.get('details', {}))
            result['outputs'] = []
        else:
            announced = False
            while result['status'] not in ('succeeded', 'failed', 'canceled', 'cancelled', 'discarded'):
                if clock() >= deadline:
                    raise TimeoutError()
                if not announced:
                    print(tr('waiting', run_id=result['run_id']), file=sys.stderr)
                    announced = True
                sleep(min(1, max(0, deadline - clock())))
                _, payload = bridge.direct_run(run_id=result['run_id'], kind=kind, deadline=deadline, clock=clock)
                adopt_result(result, payload)
            if result['status'] != 'succeeded':
                raw = result.get('error') or {}
                raise BridgeError(raw.get('code', 'generation_failed'), raw.get('details', {}))
            result['outputs'] = download(bridge, result, directory, deadline, clock, kind)
        result['error'] = None
        exit_code = 0
    except UsageError:
        result['error'] = {'code':'usage_error','message':tr('usage_error'),'details':{}}
        exit_code = 2
    except TimeoutError:
        result['status'] = 'pending' if result['run_id'] else 'unknown'
        result['error'] = {'code':result['status'],'message':tr(result['status'],run_id=result['run_id']),'details':{}}
        exit_code = 3 if result['run_id'] else 4
    except KeyboardInterrupt:
        result['status'] = 'pending' if result['run_id'] else 'unknown' if submitting else 'failed'
        result['error'] = {'code':'interrupted','message':tr('interrupted'),'details':{}}
        exit_code = 130
    except (BridgeError, TargetError, OSError, ValueError, KeyError, TypeError, *TRANSPORT_ERRORS) as error:
        code = error.code if isinstance(error, (BridgeError, TargetError)) else 'server_unreachable' if isinstance(error, TRANSPORT_ERRORS) else 'invalid_response'
        details = clean_details(error.details, bridge.token if bridge else '') if isinstance(error, (BridgeError, TargetError)) else {}
        if submitting and code in ('server_unreachable','invalid_response','api_error'):
            result['status'] = 'pending' if result['run_id'] else 'unknown'
            result['error'] = {'code':result['status'],'message':tr(result['status'],run_id=result['run_id']),'details':{'cause':code}}
            exit_code = 3 if result['run_id'] else 4
        else:
            result['status'] = 'failed'
            result['error'] = {'code':code,'message':tr(code, url=details.get('url') or (bridge.url if bridge else url), run_id=result['run_id'], code=details.get('code','')),'details':details}
            exit_code = 1
    if json_mode:
        print(json.dumps(result,ensure_ascii=False))
    elif exit_code == 0 and async_mode:
        print(result['run_id'])
    elif exit_code == 0:
        for output in result['outputs']:
            print(tr('saved',path=output['path']))
    else:
        print(result['error']['message'],file=sys.stderr)
        print(json.dumps(result,ensure_ascii=False))
    return exit_code


if __name__ == '__main__':
    raise SystemExit(main())

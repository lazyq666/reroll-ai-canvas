"""Generate images and videos through the paired Reroll service."""
import argparse
import io
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.parse import quote
import uuid
import warnings

os.environ.setdefault('REROLL_USE_STDLIB_HTTP', '1')

_PIL_LOADED = False
Image = None
PIL_ERRORS = ()


def _load_pil():
    global _PIL_LOADED, Image, PIL_ERRORS
    if not _PIL_LOADED:
        _PIL_LOADED = True
        try:
            from PIL import Image as _Image
        except ImportError:
            Image = None
            PIL_ERRORS = ()
        else:
            Image = _Image
            PIL_ERRORS = (_Image.DecompressionBombError, _Image.DecompressionBombWarning)
    return Image


from bridge import Bridge, BridgeError, TRANSPORT_ERRORS
import cli_studio
from cli_access import ACCESS_COMMANDS, access_command, credential_options, resolve_target, workspace_command
from cli_images import MIME, SUFFIXES, raster_info
from targets import Profiles, TargetError, DEFAULT_URL
from reroll_cli_i18n import tr


WORKSPACE_COMMANDS = {'canvases', 'canvas', 'upload', 'media', 'search'}
IMAGE_OPTIONS = ('quality', 'background', 'thinking_level', 'output_format', 'frame_size',
                 'frame_count', 'frame_duration_ms', 'output_compression', 'n')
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
    for name in ('doctor', 'status', 'targets', 'profiles', 'use', 'models', 'generate', 'repair', 'layers', 'result', 'canvases', 'canvas', 'search', 'upload', 'media'):
        command = commands.add_parser(name, help=tr(name + '_help'), description=tr(name + '_help'), add_help=False, allow_abbrev=False)
        command.add_argument('-h', '--help', action='help', help=tr('help'))
        command.add_argument('--json', action='store_true', default=argparse.SUPPRESS, help=tr('json_help'))
        command.add_argument('--target', default=argparse.SUPPRESS, help=tr('target_help'))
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
        if name in ('generate', 'repair', 'layers', 'result', 'media'):
            command.add_argument('--output', default='./reroll-output', help=tr('output_help'))
        if name in ('repair', 'layers', 'result'):
            cli_studio.add_arguments(command, name)
        if name == 'generate':
            command.add_argument('prompt', nargs='?', help=tr('prompt_help'))
            command.add_argument('--provider', default='auto', help=tr('provider_help'))
            command.add_argument('--model', help=tr('model_help'))
            command.add_argument('--image', action='append', default=[], help=tr('image_help'))
            command.add_argument('--kind', choices=('image', 'video'), help=tr('generate_kind_help'))
            command.add_argument('--ratio', '--aspect-ratio', help=tr('ratio_help'))
            command.add_argument('--resolution', help=tr('resolution_help'))
            background = command.add_mutually_exclusive_group()
            background.add_argument('--background', choices=('auto', 'transparent'), help=tr('background_help'))
            background.add_argument('--transparent-png', '--transparent', action='store_const',
                                    dest='background', const='transparent', help=tr('transparent_png_help'))
            command.add_argument('--dry-run', action='store_true', help=tr('dry_run_help'))
            command.add_argument('--quality', type=str.lower, help=tr('quality_help'))
            for flag in ('thinking-level', 'output-format', 'frame-size', 'svg-model'):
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
    import tempfile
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
    parse_errors = (OSError, ValueError, SyntaxError)
    try:
        prefix = source.read(512).lstrip(b"\xef\xbb\xbf \t\r\n")
        source.seek(0)
        if prefix.startswith(b"<"):
            import xml.etree.ElementTree as ET
            parse_errors = (*parse_errors, ET.ParseError)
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
        pil_image = _load_pil()
        parse_errors = (*parse_errors, *PIL_ERRORS)
        if pil_image is None:
            width, height, kind = raster_info(source)
            if not (0 < width * height <= 89_478_485 and width > 0 and height > 0):
                raise ValueError()
            return width, height, kind
        with warnings.catch_warnings():
            warnings.simplefilter('error', pil_image.DecompressionBombWarning)
            with pil_image.open(source) as image:
                image.verify()
            source.seek(0)
            with pil_image.open(source) as image:
                image.load()
                width, height = image.size
                kind = image.format
        if width <= 0 or height <= 0 or not kind:
            raise ValueError()
        return width, height, kind
    except parse_errors:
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


def capability(bridge, provider, model, operation, *, hints=None):
    params = {'operation': operation}
    if str(provider or '').strip().lower() in ('', 'auto') and isinstance(hints, dict):
        for key, value in hints.items():
            if value not in (None, '', 0):
                params[key] = value
    return bridge.request('GET', 'models/' + quote(provider or 'auto', safe='') + '/' + quote(model, safe=''), params=params)


def validate_parameter(value, rule, code, required_code, *, normalize=False):
    if value is None:
        if not rule or rule.get('values') == []:
            return None
        if rule.get('required') and rule.get('default') in (None, ''):
            raise BridgeError(required_code, {'options':rule.get('values',[])})
        return rule.get('default')
    options = (rule or {}).get('values', [])
    if normalize:
        matches = [item for item in options if isinstance(item,str) and item.casefold() == value.casefold()]
        if matches:
            return matches[0]
    elif value in options:
        return value
    raise BridgeError(code, {'options':options})


def validate_image_options(args, cap):
    rules = cap.get('parameters', {})
    # Older servers only accept the native background enum on direct Runs.
    # Their transparent_png switch applies to Canvas tasks only.
    backgrounds = cap.get('direct_run', {}).get('background', rules.get('background', {}).get('values', []))
    if args.background == 'transparent':
        if (args.output_format or 'png') != 'png' or args.output_compression is not None:
            raise BridgeError('image_format_conflict', {'field': 'background'})
        if 'transparent' not in backgrounds:
            if 'direct_run' not in cap and True in rules.get('transparent_png', {}).get('values', []):
                raise BridgeError('transparency_requires_update')
            raise BridgeError('transparency_unsupported')
    elif args.background is not None and args.background not in backgrounds:
        raise BridgeError('parameter_not_applicable', {'field': 'background', 'allowed': backgrounds})
    for field in ('thinking_level', 'quality', 'output_format'):
        value = getattr(args, field)
        if value is None:
            continue
        rule = rules.get(field)
        if not rule and field == 'output_format' and args.background == 'transparent' and value == 'png':
            continue
        if not rule:
            raise BridgeError('parameter_not_applicable', {'field': field})
        if field == 'quality' and value != 'auto' and (
            not rule.get('visible', True) or not rule.get('editable', True)
        ):
            raise BridgeError('parameter_not_applicable', {'field': field, 'allowed': []})
        if value not in rule.get('values', []):
            raise BridgeError('parameter_value', {'field': field, 'allowed': rule.get('values', [])})
    if args.output_format != 'gif' and any(v is not None for v in (args.frame_size, args.frame_count, args.frame_duration_ms)):
        raise BridgeError('image_format_conflict')
    if args.output_format == 'svg' and (args.image or args.n not in (None, 1)):
        raise BridgeError('image_format_conflict')
    if args.output_format != 'svg' and args.svg_model is not None:
        raise BridgeError('image_format_conflict')
    if args.output_compression is not None and args.output_format not in ('jpeg', 'webp'):
        raise BridgeError('image_format_conflict')
    if args.n is not None:
        count = rules.get('count', {})
        minimum, maximum = count.get('minimum', 1), count.get('maximum')
        if args.n < minimum or (maximum is not None and args.n > maximum):
            raise BridgeError('parameter_value', {'field': 'count', 'minimum': minimum, 'maximum': maximum})


def validate_generate(args, cap, images):
    maximum_prompt = cap.get('authoring',{}).get('prompt_maximum_characters',100000)
    if len(args.prompt) > maximum_prompt:
        raise BridgeError('prompt_too_long',{'maximum':maximum_prompt})
    rules = cap.get('parameters',{})
    bounds = cap.get('inputs',{}).get('image',{})
    if len(images) > bounds.get('maximum',0) or (images and len(images) < bounds.get('minimum',0)):
        raise BridgeError('invalid_reference_count', {'minimum':bounds.get('minimum',0),'maximum':bounds.get('maximum',0)})
    validate_image_options(args, cap)
    if getattr(args, 'output_format', None) == 'gif':
        if args.ratio or args.resolution:
            raise BridgeError('image_format_conflict')
        return None, None
    if len(images) > 1 and (not args.ratio or args.ratio == 'auto'):
        raise BridgeError('explicit_ratio_required')
    if args.ratio == 'auto':
        if len(images) != 1:
            raise BridgeError('invalid_auto_ratio')
        ratio = 'auto'
    else:
        ratio = validate_parameter(args.ratio, rules.get('aspect_ratio'), 'invalid_ratio', 'ratio_required')
    resolution = validate_parameter(args.resolution, rules.get('resolution_tier'), 'invalid_resolution',
                                    'resolution_required', normalize=True)
    return ratio, resolution


def list_models(bridge, kind):
    result = bridge.request('GET', 'models', params={'kind': kind, 'include_capabilities': 'true'})
    raw_models = [
        item
        for item in result.get('models', [])
        if item.get('kind') in ('image', 'video') and kind in ('all', item['kind'])
    ]
    if all(isinstance(item.get('operations'), dict) for item in raw_models):
        return {**result, 'models': raw_models}
    models = [{**item, 'operations': {}} for item in raw_models]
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

    from concurrent.futures import ThreadPoolExecutor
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
    if 'routing' in payload:
        result['routing'] = payload['routing']


def generation_kind(args):
    video_requested = (args.video or args.audio or args.first_frame or args.last_frame
                       or any(getattr(args, field) is not None for field in VIDEO_OPTIONS))
    image_requested = args.dry_run or args.svg_model or any(getattr(args, field) is not None for field in IMAGE_OPTIONS)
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
    provider = str(args.provider or 'auto').strip()
    if kind in ('repair', 'layer'):
        if provider.lower() != 'auto' and not getattr(args, 'grid_only', False):
            if not any(item.get('kind') == 'image' and item.get('provider_id') == provider
                       and item.get('model') == args.model for item in catalog.get('models', [])):
                raise BridgeError('model_unavailable')
        return kind, None, catalog
    if provider.lower() == 'auto':
        if kind in ('image', 'video'):
            return kind, None, catalog
        target_norm = args.model.rsplit('/', 1)[-1].lower().replace('_', '-')
        matches = {
            item['kind'] for item in catalog.get('models', [])
            if item.get('model') == args.model
            or str(item.get('model') or '').lower() == args.model.lower()
            or str(item.get('model') or '').rsplit('/', 1)[-1].lower().replace('_', '-') == target_norm
        }
        if matches:
            return ('image' if 'image' in matches else 'video'), None, catalog
        for candidate_kind, op in (('image', 'image.generate'), ('video', 'video.generate')):
            try:
                capability(bridge, 'auto', args.model, op)
                return candidate_kind, None, catalog
            except BridgeError as error:
                if error.code not in ('model_unavailable', 'no_capable_provider', 'image_operation_unsupported'):
                    raise
        raise BridgeError('model_unavailable')
    matches = {item['kind'] for item in catalog.get('models', [])
               if item.get('provider_id') == provider and item.get('model') == args.model}
    kind = kind or ('image' if 'image' in matches else 'video')
    if kind not in matches:
        raise BridgeError('model_unavailable')
    return kind, None, catalog


def image_reference(bridge, image, replay):
    if replay:
        media_id = hashlib.sha256(image['data']).hexdigest()
    else:
        uploaded = bridge.direct_write('media', files={'file': (
            image['name'], io.BytesIO(image['data']), MIME.get(image['format']) or ((pil := _load_pil()) and pil.MIME.get(image['format'])) or 'application/octet-stream',
        )})
        media_id = uploaded['media_id']
    return {'media_id': media_id, 'name': image['name']}


def automatic_ratio(image, cap):
    # Match the server's relative error and tie-break. Older servers resolve it on submission.
    tolerance = cap.get('direct_run', {}).get('auto_ratio_tolerance')
    if tolerance is None:
        return 'auto'
    actual = image['width'] / image['height']
    matches = []
    for ratio in cap.get('parameters', {}).get('aspect_ratio', {}).get('values', []):
        try:
            width, height = map(float, ratio.split(':'))
        except (AttributeError, ValueError):
            continue
        target = width / height if height > 0 else 0
        if 0 < target < float('inf'):
            matches.append((abs(actual - target) / target, ratio))
    error, ratio = min(matches, default=(float('inf'), None))
    if error > tolerance + 1e-12:
        raise BridgeError('auto_ratio_unavailable')
    return ratio


def image_inputs(bridge, args, result, catalog, replay):
    if not replay:
        hints = {
            'resolution': args.resolution,
            'ratio': args.ratio,
            'background': args.background,
            'quality': args.quality,
            'output_format': args.output_format,
            'image_count': len(args.image) if args.image else 0,
        }
        cap = capability(bridge, args.provider, args.model, result['operation'], hints=hints)
        if isinstance(cap.get('routing'), dict):
            result['routing'] = cap['routing']
            if cap['routing'].get('selected_provider'):
                result['provider_id'] = cap['routing']['selected_provider']
            if cap['routing'].get('selected_model'):
                result['model'] = cap['routing']['selected_model']
        ratio, resolution = validate_generate(args, cap, args.image)
    images = read_images(args.image, catalog.get('media_upload', {}))
    if not replay and args.ratio == 'auto':
        ratio = automatic_ratio(images[0], cap)
    body = {key: getattr(args, key) for key in ('ratio', 'resolution', *IMAGE_OPTIONS)
            if getattr(args, key) is not None}
    if args.svg_model:
        body['svg'] = {'model': args.svg_model}
    if args.dry_run:
        result.update(status='validated', request_id=None, support_state=cap.get('support_state', 'unknown'),
                      inputs=[{k: img[k] for k in ('name', 'width', 'height', 'format')} for img in images])
        result['settings'].update(body, ratio=ratio, resolution=resolution, n=args.n or 1)
        return
    if args.background == 'transparent':
        body.pop('output_format', None)  # Fixed PNG models reject a redundant format selector.
    body['images'] = [image_reference(bridge, image, replay) for image in images]
    return body


def studio_inputs(bridge, args, result, catalog, replay):
    limits = catalog.get('media_upload', {})
    if args.command == 'layers':
        if len(args.image) != 1:
            raise BridgeError('invalid_reference_count', {'minimum': 1, 'maximum': 1})
        result['operation'] = 'image.layer_decomposition'
        images = read_images(args.image, limits)
        options = {k: getattr(args, k) for k in ('resolution', 'thinking_level', 'save_layers')
                   if getattr(args, k) is not None}
        if not replay:
            cap = capability(bridge, args.provider, args.model, result['operation'], hints={'resolution': args.resolution})
            mode = cap.get('media_contract', {}).get('layer_decomposition_mode')
            if mode not in ('prompt', 'regions') or cap.get('support_state') != 'supported':
                raise BridgeError('image_operation_unsupported')
            if mode == 'prompt' and not args.prompt.strip():
                raise BridgeError('prompt_required')
            maximum = catalog.get('image_prompt_maximum', 100000)
            if len(args.prompt) > maximum:
                raise BridgeError('prompt_too_long', {'maximum': maximum})
            rules = cap.get('parameters', {})
            resolution = validate_parameter(args.resolution, rules.get('resolution_tier'), 'invalid_resolution',
                                            'resolution_required', normalize=True)
            thinking = validate_parameter(args.thinking_level, rules.get('thinking_level'), 'parameter_value',
                                          'parameter_required', normalize=True)
            if args.dry_run:
                result.update(status='validated', request_id=None, support_state='supported',
                              inputs=[{k: images[0][k] for k in ('name', 'width', 'height', 'format')}])
                result['settings'].update(resolution=resolution, layer_decomposition_mode=mode)
                if thinking:
                    result['settings']['thinking_level'] = thinking
                if 'routing' in cap:
                    result.update(routing=cap['routing'], provider_id=cap['routing']['selected_provider'],
                                  model=cap['routing']['selected_model'])
                return
        return {**options, 'images': [image_reference(bridge, images[0], replay)]}

    options = cli_studio.repair_settings(args)
    result['operation'] = 'image.edit'
    images = read_images(args.image, limits)
    mask = read_images([args.mask], limits)[0] if args.mask else None
    if mask and mask['format'] != 'PNG':
        raise BridgeError('repair_mask_binary')
    refs = [image_reference(bridge, image, replay) for image in images]
    if args.grid_only:
        grid = bridge.direct_write('repair-runs/grid', body={'image': refs[0], **options})
        path = Path(args.output) / (Path(images[0]['name']).stem + '-grid.png')
        result.update(status='succeeded', request_id=None, provider_id=None, model=None, operation='image.grid',
                      settings={'original_size': grid['original_size'], **options}, inputs=refs,
                      outputs=[cli_studio.save_preview(grid, path, 'grid')])
        return
    if mask:
        options['mask'] = image_reference(bridge, mask, replay)
    if args.dry_run:
        payload = bridge.direct_write('repair-runs/preview', body={
            'model': args.model, 'provider_id': args.provider, 'prompt': args.prompt, 'images': refs,
            'preview_mask': bool(args.preview_mask), **options,
        })
        if payload.get('status') != 'validated':
            raise BridgeError('invalid_response')
        result.update({k: v for k, v in payload.items() if k in result or k == 'routing'}, request_id=None)
        if args.preview_mask:
            result['outputs'] = [cli_studio.save_preview(payload, args.preview_mask, 'preview')]
        return
    return {**options, 'images': refs}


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
            import mimetypes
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


def download(bridge, result, directory, deadline, clock, kind, args):
    outputs = result.get('outputs')
    if not isinstance(outputs, list) or not outputs:
        raise BridgeError('invalid_response')
    saved = []
    for index, output in enumerate(outputs):
        if kind == 'repair' and output.get('role') == 'psd' and not (args.psd or result['settings'].get('psd')):
            continue
        if kind == 'layer' and output.get('role') != 'psd' and not (args.save_layers or result['settings'].get('save_layers')):
            continue
        saved.append(download_output(bridge, result, directory, deadline, clock, kind, index, saved))
    if not saved:
        raise BridgeError('invalid_response')
    return saved


def download_output(bridge, result, directory, deadline, clock, media_kind, index, saved):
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
        import tempfile
        fd, name = tempfile.mkstemp(prefix='.reroll-download-', suffix='.part', dir=directory)
        temporary = Path(name)
        timeout = deadline - clock() if output.get('role') == 'psd' else min(60, deadline - clock())
        with os.fdopen(fd,'wb') as stream, bridge.client.stream('GET',url,timeout=max(0.01,timeout)) as response:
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
        if media_kind in ('repair', 'layer') and output.get('role') in ('psd', 'manifest'):
            suffix, metadata = cli_studio.check_artifact(temporary, output, saved)
        elif media_kind == 'video':
            suffix = name.suffix.lower()
            if suffix not in VIDEO_EXTENSIONS or not temporary.stat().st_size:
                raise BridgeError('download_failed')
        else:
            with temporary.open('rb') as source:
                width, height, image_format = image_info(source)
            metadata = {'width': width, 'height': height}
            if isinstance(output.get('has_transparency'), bool):
                metadata['has_transparency'] = output['has_transparency']
            suffix = SUFFIXES.get(image_format)
            if suffix is None and (pil_image := _load_pil()):
                suffix = next((ext for ext, fmt in pil_image.registered_extensions().items() if fmt == image_format), None)
            if suffix is None:
                raise BridgeError('download_failed')
        if media_kind in ('repair', 'layer'):
            metadata['role'] = output['role']
        stem = re.sub(r'[\x00-\x1f<>:"/\\|?*]', '_', name.stem).strip(' .')[:120] or media_kind
        with temporary.open('rb') as source:
            final = cli_studio.copy_unique(source, directory / (stem + suffix))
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


def generation_error_message(details):
    status = details.get('http_status')
    context = [f'HTTP {status}'] if isinstance(status, int) and 400 <= status <= 599 else []
    for key in ('provider_code', 'param'):
        value = details.get(key)
        if isinstance(value, str) and re.fullmatch(r'[a-z][a-z0-9_]{0,63}', value):
            context.append(value)
    message_key = 'generation_failed'
    if details.get('reason') in (
        'transparency_unsupported', 'monthly_spending_cap', 'agy_quota_exhausted', 'agy_accounts_disabled',
        'layer_download_failed', 'layer_download_blocked', 'layer_output_invalid',
        'repair_download_failed', 'repair_download_blocked', 'repair_result_invalid', 'repair_result_dimensions',
    ):
        message_key = details['reason']
    elif details.get('reason') in ('provider_network_timeout', 'provider_connection_interrupted'):
        context.append(details['reason'])
    elif details.get('provider_code') in ('invalid_value', 'unsupported_value'):
        message_key = 'parameter_value'
    return ' · '.join([tr(message_key), *context])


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
        submitting_command = args.command in ('generate', 'repair', 'layers')
        grid = args.command == 'repair' and args.grid_only
        if submitting_command:
            args.provider = (args.provider or 'auto').strip() or 'auto'
            if args.command in ('repair', 'layers') and args.model is None:
                args.model = 'auto' if args.command == 'layers' and args.provider == 'gemini-cli' else 'gemini-nano-banana-3'
            if args.prompt is None or not args.model:
                raise UsageError()
            if args.dry_run and (args.async_mode or args.request_id):
                raise UsageError()
            kind = generation_kind(args) if args.command == 'generate' else 'repair' if args.command == 'repair' else 'layer'
            result.update(request_id=args.request_id or 'req_' + uuid.uuid4().hex,
                          provider_id=args.provider, model=args.model)
            result['settings'].update(requested_ratio=getattr(args, 'ratio', None),
                                      requested_resolution=getattr(args, 'resolution', None))
            if not args.prompt.strip() and not (grid or kind == 'layer'):
                raise BridgeError('invalid_prompt')
            if not 1 <= len(result['request_id']) <= 160 or not result['request_id'].isprintable():
                raise BridgeError('invalid_request_id')
        elif args.command == 'result':
            if not args.run_id:
                raise UsageError()
            result['run_id'] = args.run_id
        async_mode = submitting_command and args.async_mode
        dry_run = submitting_command and (args.dry_run or grid)
        directory = prepare_directory(args.output) if (submitting_command or args.command in {'result', 'media'}) and not (async_mode or dry_run) else None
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
        if submitting_command:
            kind, existing, catalog = select_generation(bridge, args, kind)
            if existing is not None:
                result['run_id'] = existing['run_id']
            if kind in ('repair', 'layer'):
                inputs = studio_inputs(bridge, args, result, catalog, existing is not None)
            elif kind == 'image':
                result['operation'] = 'image.edit' if args.image else 'image.generate'
                inputs = image_inputs(bridge, args, result, catalog, existing is not None)
            else:
                result['operation'] = 'video.generate'
                inputs = video_inputs(bridge, args, catalog, existing is not None)
            if dry_run:
                if json_mode:
                    print(json.dumps(result, ensure_ascii=False))
                elif result['outputs']:
                    print(tr('saved', path=result['outputs'][0]['path']))
                else:
                    print(tr('repair_dry_run_ok' if kind == 'repair' else 'dry_run_ok'))
                return 0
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
            if (args.psd and kind != 'repair') or (args.save_layers and kind != 'layer'):
                raise UsageError()
        if async_mode:
            if result['status'] in ('failed', 'canceled', 'cancelled', 'discarded'):
                raw = result.get('error') or {}
                raise BridgeError(raw.get('code', 'generation_failed'), raw.get('details', {}))
            result['outputs'] = []
        else:
            announced = False
            poll_delay = 0.05
            while result['status'] not in ('succeeded', 'failed', 'canceled', 'cancelled', 'discarded'):
                if clock() >= deadline:
                    raise TimeoutError()
                if not announced:
                    print(tr('waiting', run_id=result['run_id']), file=sys.stderr)
                    announced = True
                sleep(min(poll_delay, max(0, deadline - clock())))
                poll_delay = min(1.0, poll_delay * 2)
                _, payload = bridge.direct_run(run_id=result['run_id'], kind=kind, deadline=deadline, clock=clock)
                adopt_result(result, payload)
            if result['status'] != 'succeeded':
                raw = result.get('error') or {}
                raise BridgeError(raw.get('code', 'generation_failed'), raw.get('details', {}))
            result['outputs'] = download(bridge, result, directory, deadline, clock, kind, args)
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
            message = generation_error_message(details) if code == 'generation_failed' else tr(
                code, url=details.get('url') or (bridge.url if bridge else url),
                run_id=result['run_id'], code=details.get('code',''))
            result['error'] = {'code':code,'message':message,'details':details}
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

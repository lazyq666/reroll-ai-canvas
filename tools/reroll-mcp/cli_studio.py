"""Standard-library CLI controls and file checks for repair and layer runs."""
import base64
import io
import json
import math
import os
from pathlib import Path
import shutil
import struct

from bridge import BridgeError
from cli_images import raster_info
from reroll_cli_i18n import tr


def add_arguments(command, name):
    if name in ('repair', 'layers'):
        command.add_argument('prompt', nargs='?', default='', help=tr('prompt_help'))
        command.add_argument('--provider', default='auto', help=tr('provider_help'))
        command.add_argument('--model', default='gemini-nano-banana-3', help=tr('model_help'))
        command.add_argument('--image', action='append', required=True, help=tr(name + '_image_help'))
        command.add_argument('--request-id', help=tr('request_help'))
        command.add_argument('--async', dest='async_mode', action='store_true', help=tr('async_help'))
        command.add_argument('--dry-run', action='store_true', help=tr(name + '_dry_run_help'))
    if name == 'repair':
        for shape in ('box', 'rect', 'polygon', 'ellipse'):
            command.add_argument('--' + shape, action='append', default=[], help=tr(shape + '_help'))
        command.add_argument('--mask', help=tr('mask_help'))
        command.add_argument('--expand', type=int, default=0, help=tr('expand_help'))
        command.add_argument('--n', type=int, default=1, help=tr('n_help'))
        command.add_argument('--grid-only', action='store_true', help=tr('grid_help'))
        command.add_argument('--crop', help=tr('crop_help'))
        command.add_argument('--preview-mask', help=tr('preview_help'))
    if name == 'layers':
        command.add_argument('--resolution', help=tr('resolution_help'))
        command.add_argument('--thinking-level', type=str.lower, help=tr('thinking_level_help'))
    if name in ('repair', 'result'):
        command.add_argument('--psd', action='store_true', help=tr('psd_help'))
    if name in ('layers', 'result'):
        command.add_argument('--save-layers', '--all', action='store_true', help=tr('save_layers_help'))


def _shape(kind, raw):
    shape = {'type': kind}
    if kind == 'polygon':
        unit, sep, spec = raw.partition(':')
        if sep:
            if unit not in ('norm', 'px'):
                raise BridgeError('invalid_repair_selection')
            shape['unit'] = unit
            raw = spec
        pairs = [pair.split(',') for pair in raw.split(';')]
        if not 3 <= len(pairs) <= 512 or any(len(pair) != 2 for pair in pairs):
            raise BridgeError('invalid_repair_selection')
        parts = [v for pair in pairs for v in pair]
    else:
        parts = raw.split(',')
        if len(parts) != 4:
            raise BridgeError('invalid_repair_selection')
    try:
        coords = [float(v) for v in parts]
    except ValueError:
        raise BridgeError('invalid_repair_selection') from None
    normalized = kind == 'box' or kind == 'polygon' and shape.get('unit') != 'px'
    if (any(not math.isfinite(v) or v < 0 or normalized and v > 1000 for v in coords)
            or kind == 'box' and (coords[0] >= coords[2] or coords[1] >= coords[3])
            or kind in ('rect', 'ellipse') and min(coords[2:]) <= 0):
        raise BridgeError('invalid_repair_selection')
    return {**shape, 'coords': coords}


def repair_settings(args):
    shapes = [_shape(kind, raw) for kind in ('box', 'rect', 'polygon', 'ellipse')
              for raw in getattr(args, kind)]
    if args.grid_only:
        if (len(args.image) != 1 or args.mask or shapes or args.expand or args.preview_mask
                or args.request_id or args.async_mode or args.psd or args.n != 1):
            raise BridgeError('invalid_grid_options')
        return {'crop': _shape('box', args.crop)['coords']} if args.crop is not None else {}
    if args.crop is not None or args.preview_mask is not None and not args.dry_run:
        raise BridgeError('invalid_grid_options')
    if args.preview_mask is not None and Path(args.preview_mask).suffix.lower() != '.png':
        raise BridgeError('preview_filename')
    if bool(shapes) == bool(args.mask) or args.expand < 0 or args.mask and args.expand:
        raise BridgeError('invalid_repair_selection')
    if not 1 <= args.n <= 8:
        raise BridgeError('invalid_repair_count')
    return {'shapes': shapes, 'expand': args.expand, 'n': args.n, 'psd': args.psd}


def copy_unique(source, target):
    """Create the first unused filename without overwriting or leaving a partial file."""
    for number in range(100000):
        path = target if not number else target.with_name(f'{target.stem} ({number}){target.suffix}')
        try:
            destination = path.open('xb')
        except FileExistsError:
            continue
        try:
            with destination:
                shutil.copyfileobj(source, destination, length=1024 * 1024)
                destination.flush()
                os.fsync(destination.fileno())
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        return path
    raise FileExistsError(target)


def save_preview(payload, target, role):
    try:
        pixels = base64.b64decode(payload['image']['data'], validate=True)
        width, height, fmt = raster_info(io.BytesIO(pixels))
        if fmt != 'PNG' or [width, height] != payload['preview_size']:
            raise ValueError()
    except (ValueError, KeyError, TypeError):
        raise BridgeError('invalid_response') from None
    target = Path(target).expanduser().absolute()
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        path = copy_unique(io.BytesIO(pixels), target)
        return {'role': role, 'path': str(path), 'width': width, 'height': height}
    except OSError:
        raise BridgeError('output_unwritable') from None


def _check_psd(path, output):
    """Check the layer section and the RLE row lengths written by Reroll's PSD encoder."""
    with path.open('rb') as stream:
        magic, version, channels, height, width, depth, mode = struct.unpack('>4sH6xHIIHH', stream.read(26))
        if ((magic, version, channels, depth, mode) != (b'8BPS', 1, 4, 8, 3)
                or not 0 < width <= 30000 or not 0 < height <= 30000
                or (width, height) != (output['width'], output['height'])):
            raise ValueError()
        for _ in range(2):  # Color data and image resources.
            size, = struct.unpack('>I', stream.read(4))
            stream.seek(size, 1)
        layer_size, = struct.unpack('>I', stream.read(4))
        if layer_size < 10:
            raise ValueError()
        stream.seek(layer_size, 1)
        if stream.read(2) != b'\x00\x01':
            raise ValueError()
        rows = channels * height
        lengths = struct.unpack(f'>{rows}H', stream.read(rows * 2))
        if not all(lengths) or stream.tell() + sum(lengths) != path.stat().st_size:
            raise ValueError()
    return '.psd', {'width': width, 'height': height}


def check_artifact(path, output, saved):
    """Verify downloaded documents and link the manifest to collision-safe local names."""
    try:
        if output['role'] == 'psd':
            return _check_psd(path, output)
        manifest = json.loads(path.read_bytes())
        images = [item for item in saved if item['role'] in ('base', 'layer')]
        entries = [manifest['base'], *manifest['layers']]
        if manifest['manifest_version'] != 1 or len(entries) != len(images):
            raise ValueError()
        for entry, item in zip(entries, images):
            entry['file'] = Path(item['path']).name
        path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        return '.json', {}
    except (KeyError, ValueError, TypeError, struct.error):
        raise BridgeError('download_failed') from None

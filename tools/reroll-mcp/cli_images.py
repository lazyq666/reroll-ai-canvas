"""Read common image headers when the standalone CLI has no Pillow runtime.

The server decodes image references before generation. Local header checks catch
unrecognized files and incomplete downloads without a native decoder install.
"""
import struct


SUFFIXES = {'JPEG': '.jpg', 'PNG': '.png', 'WEBP': '.webp', 'GIF': '.gif',
            'SVG': '.svg', 'TIFF': '.tiff', 'BMP': '.bmp', 'AVIF': '.avif'}
MIME = {kind: 'image/' + kind.lower() for kind in SUFFIXES} | {'SVG': 'image/svg+xml'}
JPEG_FRAMES = {0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf}


def jpeg_size(source, size):
    if size < 4:
        raise ValueError('invalid JPEG')
    source.seek(max(2, size - 4096))
    if b'\xff\xd9' not in source.read():
        raise ValueError('incomplete JPEG')
    source.seek(2)
    while source.tell() < size:
        if source.read(1) != b'\xff':
            break
        marker = source.read(1)
        while marker == b'\xff':
            marker = source.read(1)
        if not marker or marker in (b'\xda', b'\xd9'):
            break
        length = int.from_bytes(source.read(2), 'big')
        if length < 2 or source.tell() + length - 2 > size:
            break
        if marker[0] in JPEG_FRAMES:
            _, height, width = struct.unpack('>BHH', source.read(5))
            return width, height
        source.seek(length - 2, 1)
    raise ValueError('invalid JPEG')


def tiff_size(source, head, size):
    order = '<' if head.startswith(b'II') else '>'
    offset, = struct.unpack_from(order + 'I', head, 4)
    if offset < 8 or offset + 2 > size:
        raise ValueError('invalid TIFF')
    source.seek(offset)
    count, = struct.unpack(order + 'H', source.read(2))
    dimensions = {}
    for _ in range(count):
        tag, kind, values, value = struct.unpack(order + 'HHI4s', source.read(12))
        if tag in (256, 257) and values == 1 and kind in (3, 4):
            dimensions[tag] = struct.unpack_from(order + ('H' if kind == 3 else 'I'), value)[0]
            if len(dimensions) == 2:
                return dimensions[256], dimensions[257]
    raise ValueError('invalid TIFF')


def raster_info(source):
    try:
        source.seek(0, 2)
        size = source.tell()
        source.seek(0)
        head = source.read(64)
        if head.startswith(b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR') and size >= 45:
            source.seek(-12, 2)
            if source.read() == b'\x00\x00\x00\x00IEND\xaeB`\x82':
                return *struct.unpack_from('>II', head, 16), 'PNG'
        if head[:6] in (b'GIF87a', b'GIF89a') and size >= 14:
            source.seek(-1, 2)
            if source.read() == b';':
                return *struct.unpack_from('<HH', head, 6), 'GIF'
        if head.startswith(b'\xff\xd8\xff'):
            return *jpeg_size(source, size), 'JPEG'
        if head.startswith(b'RIFF') and head[8:12] == b'WEBP' and int.from_bytes(head[4:8], 'little') + 8 <= size:
            if head[12:16] == b'VP8X' and len(head) >= 30:
                width, height = (int.from_bytes(head[i:i + 3], 'little') + 1 for i in (24, 27))
                return width, height, 'WEBP'
            if head[12:16] == b'VP8L' and head[20:21] == b'\x2f':
                packed, = struct.unpack_from('<I', head, 21)
                return (packed & 0x3fff) + 1, ((packed >> 14) & 0x3fff) + 1, 'WEBP'
            if head[12:16] == b'VP8 ' and head[23:26] == b'\x9d\x01\x2a':
                width, height = struct.unpack_from('<HH', head, 26)
                return width & 0x3fff, height & 0x3fff, 'WEBP'
        if head.startswith((b'II*\x00', b'MM\x00*')):
            return *tiff_size(source, head, size), 'TIFF'
        if head.startswith(b'BM') and len(head) >= 26 and 26 <= int.from_bytes(head[2:6], 'little') <= size:
            width, height = struct.unpack_from('<ii', head, 18)
            return width, abs(height), 'BMP'
        if head[4:8] == b'ftyp' and head[8:12] in (b'avif', b'avis'):
            source.seek(0)
            metadata = source.read(512 * 1024)
            marker = metadata.find(b'\x00\x00\x00\x14ispe')
            if marker >= 0:
                return *struct.unpack_from('>II', metadata, marker + 12), 'AVIF'
    except struct.error as error:
        raise ValueError('invalid image header') from error
    raise ValueError('invalid image header')

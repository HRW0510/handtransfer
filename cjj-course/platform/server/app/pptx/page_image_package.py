"""Bounded reader for pre-exported PowerPoint PNG packages."""
from hashlib import sha256
from io import BytesIO
import json
import re
import stat
import struct
from zipfile import BadZipFile, ZipFile
import zlib

from anyio import fail_after
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from app.classroom.contracts import validate
from app.core.errors import Fault

from .parser import CENTRAL, EOCD, Limits, chunks, entry_data

MAX_PACKAGE = 40 * 1024 * 1024
MAX_IMAGE = 8 * 1024 * 1024
MAX_MANIFEST = 256 * 1024
MAX_PAGES = Limits().pages
MAX_SIDE = 4096
MAX_PIXELS = 8_000_000
PNG_SIGNATURE = b'\x89PNG\r\n\x1a\n'
PNG_METADATA = {b'sRGB': 1, b'gAMA': 4, b'cHRM': 32, b'pHYs': 9}


async def receive(request, archive, settings):
    limit = min(MAX_PACKAGE, settings.pptx_max_body_bytes)
    for name in ('content-type', 'content-encoding', 'content-length', 'x-csrf-token'):
        if len(request.headers.getlist(name)) > 1:
            raise Fault(400, 'BAD_REQUEST')
    if (request.headers.get('content-type', '').strip().lower() != 'application/zip' or
            request.headers.get('content-encoding', 'identity').lower() != 'identity'):
        raise Fault(415, 'UNSUPPORTED_MEDIA')
    raw = request.headers.get('content-length')
    if raw is not None and not re.fullmatch(r'[0-9]{1,20}', raw):
        raise Fault(400, 'BAD_REQUEST')
    length = int(raw) if raw is not None else None
    if length is not None and length > limit:
        raise Fault(413, 'FILE_TOO_LARGE')
    size = 0
    try:
        with fail_after(settings.pptx_receive_seconds):
            async for chunk in request.stream():
                size += len(chunk)
                if size > limit:
                    raise Fault(413, 'FILE_TOO_LARGE')
                if length is not None and size > length:
                    raise Fault(400, 'BAD_REQUEST')
                await run_in_threadpool(archive.write, chunk)
    except (TimeoutError, ClientDisconnect):
        raise Fault(400, 'BAD_REQUEST') from None
    if length is not None and size != length:
        raise Fault(400, 'BAD_REQUEST')


def check_png(data):
    if not data.startswith(PNG_SIGNATURE):
        raise ValueError
    pos = len(PNG_SIGNATURE)
    stride = expected = 0
    pixels = bytearray()
    decoder = zlib.decompressobj()
    seen_metadata = set()
    has_data = False
    while pos + 12 <= len(data):
        length, kind = struct.unpack_from('>I4s', data, pos)
        end = pos + 8 + length
        if end + 4 > len(data):
            raise ValueError
        chunk = memoryview(data)[pos + 8:end]
        crc, = struct.unpack_from('>I', data, end)
        if zlib.crc32(chunk, zlib.crc32(kind)) != crc:
            raise ValueError
        if pos == len(PNG_SIGNATURE):
            if kind != b'IHDR' or length != 13:
                raise ValueError
            width, height, depth, color, compression, filtering, interlace = struct.unpack('>IIBBBBB', chunk)
            if (not 1 <= width <= MAX_SIDE or not 1 <= height <= MAX_SIDE or width * height > MAX_PIXELS or
                    depth != 8 or color not in (2, 6) or (compression, filtering, interlace) != (0, 0, 0)):
                raise ValueError
            stride = 1 + width * (3 if color == 2 else 4)
            expected = stride * height
        elif kind == b'IDAT':
            has_data = True
            pixels.extend(decoder.decompress(chunk, expected - len(pixels) + 1))
            if len(pixels) > expected or decoder.unused_data:
                raise ValueError
        elif kind == b'IEND':
            if (length or end + 4 != len(data) or not decoder.eof or len(pixels) != expected or
                    any(value > 4 for value in pixels[::stride])):
                raise ValueError
            return
        elif has_data or kind in seen_metadata or PNG_METADATA.get(kind) != length:
            raise ValueError
        else:
            seen_metadata.add(kind)
        pos = end + 4
    raise ValueError


def unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def directory_bounds(data):
    # Bound central directory parsing before ZipFile allocates an object per entry.
    size = len(data)
    magic, disk, start, disk_count, count, central_size, offset, comment = EOCD.unpack(data[-EOCD.size:])
    if (magic != b'PK\x05\x06' or disk or start or comment or disk_count != count or
            not 2 <= count <= MAX_PAGES + 1 or central_size > MAX_MANIFEST or
            offset + central_size + EOCD.size != size):
        raise ValueError
    cursor = offset
    for _ in range(count):
        fields = CENTRAL.unpack_from(data, cursor)
        if fields[0] != b'PK\x01\x02':
            raise ValueError
        cursor += CENTRAL.size + sum(fields[10:13])
        if cursor > size - EOCD.size:
            raise ValueError
    if cursor != size - EOCD.size:
        raise ValueError
    return count, offset


def read_entry(entry, payload):
    data = bytearray()
    for block in chunks(payload, entry.compress_type):
        if len(data) + len(block) > entry.file_size:
            raise ValueError
        data.extend(block)
    if len(data) != entry.file_size or zlib.crc32(data) != entry.CRC:
        raise ValueError
    return bytes(data)


def unpack(archive, binding):
    try:
        archive.seek(0)
        data = archive.read()
        count, offset = directory_bounds(data)
        source, deck_id, version, page_ids = binding
        names = ['manifest.json', *(f'{i}.png' for i in range(1, len(page_ids) + 1))]
        with ZipFile(BytesIO(data)) as package:
            entries = sorted(package.infolist(), key=lambda entry: entry.header_offset)
            if package.start_dir != offset:
                raise ValueError
        if (len(entries) != count or entries[0].header_offset != 0 or
                sorted(info.orig_filename for info in entries) != sorted(names)):
            raise ValueError
        if sum(info.file_size for info in entries) > MAX_PACKAGE:
            raise Fault(413, 'FILE_TOO_LARGE')
        members = {}
        for info, end in zip(entries, [e.header_offset for e in entries[1:]] + [offset]):
            mode = stat.S_IFMT(info.external_attr >> 16)
            if (not 0 <= info.header_offset < end <= offset or mode not in (0, stat.S_IFREG) or
                    info.external_attr & (stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_DIRECTORY)):
                raise ValueError
            if info.file_size > (MAX_MANIFEST if info.filename == 'manifest.json' else MAX_IMAGE):
                raise Fault(413, 'FILE_TOO_LARGE')
            members[info.filename] = (info, entry_data(data, info, end))
        manifest = validate('PageImageManifest', json.loads(
            read_entry(*members['manifest.json']).decode('utf-8'), object_pairs_hook=unique_keys))
        if (type(manifest['deck_version']) is not int or
                (manifest['source_sha256'], manifest['deck_id'], manifest['deck_version'],
                 [page['page_id'] for page in manifest['pages']]) != (source, deck_id, version, page_ids)):
            raise Fault(422, 'INVALID_REFERENCE')
        images = []
        for name, page in zip(names[1:], manifest['pages']):
            image = read_entry(*members[name])
            if sha256(image).hexdigest() != page['sha256']:
                raise ValueError
            check_png(image)
            images.append(image)
        digest = sha256(json.dumps(manifest, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        return digest, images
    except (BadZipFile, EOFError, ValueError, NotImplementedError, RecursionError, struct.error, zlib.error):
        raise Fault(422, 'VALIDATION_ERROR') from None

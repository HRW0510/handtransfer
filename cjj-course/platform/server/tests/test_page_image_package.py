from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import stat
import struct
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import zlib

import anyio
import pytest
from starlette.requests import Request

from app.core.config import Settings
from app.core.errors import Fault
from app.pptx import page_image_package as package


EVIDENCE = Path(__file__).resolve().parents[2] / 'docs/evidence/050G'
IMAGES = [(EVIDENCE / f'slide-{i}.png').read_bytes() for i in (1, 2)]
BINDING = ('a' * 64, 'deck', 1, ['page-a', 'page-b'])


def manifest(images):
    source, deck, version, ids = BINDING
    return dict(source_sha256=source, deck_id=deck, deck_version=version,
                pages=[dict(page_id=pid, sha256=sha256(png).hexdigest())
                       for pid, png in zip(ids, images)])


def bundle(images=IMAGES, *, paths=('1.png', '2.png'), edit=lambda _: None, method=ZIP_DEFLATED):
    result = BytesIO()
    data = manifest(images)
    edit(data)
    with ZipFile(result, 'w', compression=method) as zipped:
        for path, png in zip(paths, images):
            zipped.writestr(path, png)
        zipped.writestr('manifest.json', json.dumps(data))
    return result


def rejected(archive, status=422, code='VALIDATION_ERROR'):
    with pytest.raises(Fault) as failure:
        package.unpack(archive, BINDING)
    assert (failure.value.status, failure.value.code) == (status, code)


def test_accepts_actual_powerpoint_pngs_and_fingerprints_content_not_zip_bytes():
    digest, images = package.unpack(bundle(), BINDING)
    assert images == IMAGES
    assert package.unpack(bundle(method=0), BINDING) == (digest, images)


@pytest.mark.parametrize('path', ('../1.png', '/1.png', 'C:/1.png', 'dir\\1.png', 'dir/1.png', '1.PNG'))
def test_rejects_unexpected_zip_paths(path):
    rejected(bundle(paths=(path, '2.png')))


def test_rejects_duplicate_entry_symlink_and_truncated_zip():
    with pytest.warns(UserWarning, match='Duplicate name'):
        rejected(bundle(paths=('1.png', '1.png')))
    symlink = ZipInfo('1.png')
    symlink.create_system = 3
    symlink.external_attr = (stat.S_IFLNK | 0o777) << 16
    rejected(bundle(paths=(symlink, '2.png')))
    rejected(BytesIO(bundle().getvalue()[:-1]))


def test_rejects_zip_payload_corruption_with_intact_directory():
    damaged = bytearray(bundle(method=0).getvalue())
    damaged[35] ^= 1  # Inside the first stored PNG, after local header and filename.
    rejected(BytesIO(damaged))


@pytest.mark.parametrize('edit', [
    lambda m: m.update(source_sha256='b' * 64),
    lambda m: m.update(deck_id='other'),
    lambda m: m.update(deck_version=2),
    lambda m: m['pages'].reverse(),
    lambda m: m['pages'].pop(),
    lambda m: m['pages'][1].update(page_id=m['pages'][0]['page_id']),
])
def test_rejects_mismatched_manifest(edit):
    rejected(bundle(edit=edit), code='INVALID_REFERENCE')


def chunk(kind, payload):
    return struct.pack('>I', len(payload)) + kind + payload + struct.pack('>I', zlib.crc32(kind + payload))


def png(width, height, stream):
    header = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    return package.PNG_SIGNATURE + chunk(b'IHDR', header) + chunk(b'IDAT', stream) + chunk(b'IEND', b'')


@pytest.mark.parametrize('bad', [
    b'<svg onload="alert(1)"/>', IMAGES[1][:-12], IMAGES[1] + b'payload',
    IMAGES[1][:-1] + bytes([IMAGES[1][-1] ^ 1]),
    png(4097, 1, zlib.compress(b'\0' * (4097 * 3 + 1))),
    png(4096, 4096, zlib.compress(b'\0')),
    png(1, 1, zlib.compress(b'\0' * 4)[:-1]),
    png(1, 1, zlib.compress(b'\0' * 5)),
    png(1, 1, zlib.compress(b'\x05\0\0\0')),
], ids=('svg', 'truncated', 'trailing', 'crc', 'width', 'pixels',
        'truncated-zlib', 'oversized-zlib', 'filter'))
def test_rejects_disguised_or_damaged_png_even_when_hash_matches(bad):
    rejected(bundle([IMAGES[0], bad]))


def test_image_hash_and_package_expansion_limits(monkeypatch):
    rejected(bundle(edit=lambda m: m['pages'][0].update(sha256='b' * 64)))
    monkeypatch.setattr(package, 'MAX_IMAGE', len(IMAGES[0]) - 1)
    rejected(bundle(), 413, 'FILE_TOO_LARGE')
    monkeypatch.setattr(package, 'MAX_IMAGE', max(map(len, IMAGES)))
    monkeypatch.setattr(package, 'MAX_PACKAGE', sum(map(len, IMAGES)))
    rejected(bundle(), 413, 'FILE_TOO_LARGE')


@pytest.mark.parametrize('length', (None, b'12'))
def test_body_limit_with_and_without_content_length(length):
    chunks = iter([b'abcde', b'fghijkl'])
    raw_headers = [(b'content-type', b'application/zip')]
    if length:
        raw_headers.append((b'content-length', length))

    async def receive():
        return {'type': 'http.request', 'body': next(chunks), 'more_body': True}

    request = Request({'type': 'http', 'headers': raw_headers}, receive)
    with pytest.raises(Fault) as failure:
        anyio.run(package.receive, request, BytesIO(), Settings(pptx_max_body_bytes=10))
    assert (failure.value.status, failure.value.code) == (413, 'FILE_TOO_LARGE')

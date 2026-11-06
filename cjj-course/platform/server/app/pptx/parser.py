"""Bounded OOXML parser for the first PPTX import format."""
from dataclasses import dataclass
from io import BytesIO
import re
import stat
from struct import Struct, error as StructError
import unicodedata
from xml.etree.ElementTree import TreeBuilder
from xml.parsers import expat
from zipfile import BadZipFile, ZipFile, ZIP_DEFLATED, ZIP_STORED
import zlib

P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
NS = {'p': P, 'a': A}
MAIN = 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'
SLIDE = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml'
REL_TYPE = 'application/vnd.openxmlformats-package.relationships+xml'
TYPES = '[Content_Types].xml'
GRID = 10**8


@dataclass(frozen=True)
class Limits:
    input_bytes: int = 20 * 1024**2
    entries: int = 2000
    expanded_bytes: int = 100 * 1024**2
    xml_bytes: int = 2 * 1024**2
    xml_depth: int = 64
    xml_nodes: int = 250_000
    ratio: int = 200
    pages: int = 100
    regions_per_page: int = 200
    text_bytes: int = 1024**2
    output_bytes: int = 4 * 1024**2


class Rejected(ValueError):
    pass


def require(condition, code='INVALID_PRESENTATION'):
    if not condition:
        raise Rejected(code)


def package_name(name):
    require(all(part and part not in ('.', '..') and not part.endswith(('.', ' '))
                for part in name.split('/')) and not re.search(r'[\\:%?#\x00-\x20\x7f]', name)
            and name == unicodedata.normalize('NFC', name), 'UNSAFE_PACKAGE_PATH')
    return name


def inactive(value):
    require(not any(word in value.casefold() for word in
                    ('macroenabled', 'vbaproject', 'vbadata', 'activex', 'oleobject', 'ms-office.active',
                     'ppaction://macro', 'ppaction://program', 'ppaction://ole')),
            'ACTIVE_CONTENT')


EOCD = Struct('<4s4H2LH')
LOCAL = Struct('<4s5H3L2H')
CENTRAL = Struct('<4s6H3L5H2L')
DESCRIPTOR = Struct('<3L')
EXTRA = Struct('<HH')


def check_extra(data):
    offset = 0
    while offset < len(data):
        kind, size = EXTRA.unpack_from(data, offset)
        # Reject ZIP64 and alternative Unicode paths (local or central).
        require(kind not in (0x0001, 0x7075), 'UNSUPPORTED_ZIP_ENTRY')
        offset += EXTRA.size + size
    require(offset == len(data), 'INVALID_ZIP')


def entry_data(data, entry, next_offset):
    offset = entry.header_offset
    sig, version, flags, method, _, _, crc, packed, size, name_len, extra_len = LOCAL.unpack_from(data, offset)
    require(sig == b'PK\x03\x04' and (flags, method) == (entry.flag_bits, entry.compress_type),
            'INVALID_ZIP')
    require(version < 45 and entry.extract_version < 45 and entry.volume == 0 and
            not flags & ~0x80e and method in (ZIP_STORED, ZIP_DEFLATED), 'UNSUPPORTED_ZIP_ENTRY')
    offset += LOCAL.size
    name = data[offset:offset + name_len].decode('utf-8' if flags & 0x800 else 'cp437')
    require(name == entry.orig_filename, 'INVALID_ZIP')
    offset += name_len
    check_extra(entry.extra)
    check_extra(data[offset:offset + extra_len])
    offset += extra_len
    end = offset + entry.compress_size
    expected = (entry.CRC, entry.compress_size, entry.file_size)
    if flags & 8:
        require(all(value in (0, target) for value, target in zip((crc, packed, size), expected)),
                'INVALID_ZIP')
        descriptor = data[end:next_offset]
        if len(descriptor) == 16 and descriptor.startswith(b'PK\x07\x08'):
            descriptor = descriptor[4:]
        require(end <= next_offset and DESCRIPTOR.unpack(descriptor) == expected, 'INVALID_ZIP')
    else:
        require(end == next_offset and (crc, packed, size) == expected, 'INVALID_ZIP')
    return memoryview(data)[offset:end]


def chunks(payload, method):
    decompressor = zlib.decompressobj(-zlib.MAX_WBITS) if method == ZIP_DEFLATED else None
    for offset in range(0, len(payload), 64 * 1024):
        block = payload[offset:offset + 64 * 1024]
        if decompressor is None:
            yield block
            continue
        while block:
            yield decompressor.decompress(block, 64 * 1024)
            require(not decompressor.unused_data, 'INVALID_ZIP')
            block = decompressor.unconsumed_tail
    if decompressor is not None:
        # zlib may still hold output from the last consumed input block.
        while not decompressor.eof:
            block = decompressor.decompress(b'', 64 * 1024)
            if not block:
                break
            yield block
        require(decompressor.eof, 'INVALID_ZIP')


class Package:
    def __init__(self, data, limits):
        self.limits = limits
        self.expanded = 0
        self.nodes = 0
        # Enforce the single-disk end record before ZipFile allocates entry objects.
        end = data.rfind(b'PK\x05\x06', max(0, len(data) - 65557))
        require(end >= 0, 'INVALID_ZIP')
        _, disk, central_disk, local_count, count, size, offset, comment = EOCD.unpack_from(data, end)
        require(disk == central_disk == 0 and local_count == count and count != 0xffff and
                offset + size == end and end + EOCD.size + comment == len(data), 'INVALID_ZIP')
        require(count <= limits.entries, 'ZIP_ENTRY_LIMIT')
        cursor = offset
        for _ in range(count):
            fields = CENTRAL.unpack_from(data, cursor)
            require(fields[0] == b'PK\x01\x02', 'INVALID_ZIP')
            cursor += CENTRAL.size + sum(fields[10:13])
            require(cursor <= end, 'INVALID_ZIP')
        require(cursor == end, 'INVALID_ZIP')
        # ZipFile checks the central record format. Validate counts and offsets
        # before accepting any member and independently decode the raw streams.
        with ZipFile(BytesIO(data)) as archive:
            entries = sorted(archive.infolist(), key=lambda entry: entry.header_offset)
            require(archive.start_dir == offset and len(entries) == count and
                    (not entries or entries[0].header_offset == 0), 'INVALID_ZIP')
        require(sum(entry.file_size for entry in entries) <= limits.expanded_bytes, 'ZIP_EXPANSION_LIMIT')
        require(sum(e.file_size for e in entries) <= limits.ratio * max(1, sum(e.compress_size for e in entries)),
                'ZIP_RATIO_LIMIT')
        self.members = {}
        seen = set()
        for entry, next_offset in zip(entries, [e.header_offset for e in entries[1:]] + [offset]):
            require(0 <= entry.header_offset < next_offset <= offset, 'INVALID_ZIP')
            name = package_name(entry.orig_filename.removesuffix('/'))
            inactive(name)
            require('embeddings' not in name.casefold().split('/'), 'ACTIVE_CONTENT')
            key = name.casefold()
            require(key not in seen, 'DUPLICATE_PACKAGE_PATH')
            seen.add(key)
            mode = stat.S_IFMT(entry.external_attr >> 16)
            require(mode in (0, stat.S_IFREG, stat.S_IFDIR) and
                    not entry.external_attr & stat.FILE_ATTRIBUTE_REPARSE_POINT, 'UNSUPPORTED_ZIP_ENTRY')
            payload = entry_data(data, entry, next_offset)
            if entry.is_dir():
                require(entry.file_size == 0, 'INVALID_ZIP')
                self.read(entry, payload, False)
            else:
                self.members[name] = (entry, payload)

    def read(self, entry, payload, xml):
        declared = entry.file_size
        max_ratio = self.limits.ratio * max(1, len(payload))
        require(declared <= max_ratio, 'ZIP_RATIO_LIMIT')
        require(not xml or declared <= self.limits.xml_bytes, 'XML_BYTES_LIMIT')
        size = crc = 0
        content = bytearray()
        for block in chunks(payload, entry.compress_type):
            size += len(block)
            self.expanded += len(block)
            require(self.expanded <= self.limits.expanded_bytes, 'ZIP_EXPANSION_LIMIT')
            require(size <= max_ratio, 'ZIP_RATIO_LIMIT')
            require(not xml or size <= self.limits.xml_bytes, 'XML_BYTES_LIMIT')
            require(size <= declared, 'INVALID_ZIP')
            crc = zlib.crc32(block, crc)
            if xml:
                content.extend(block)
        require(size == declared and crc == entry.CRC, 'INVALID_ZIP')
        return self.xml(content) if xml else None

    def xml(self, content):
        depth = 0
        builder = TreeBuilder()
        parser = expat.ParserCreate(namespace_separator='}')
        parser.buffer_text = True

        def qualified(name):
            return '{' + name if '}' in name else name

        def start(name, attrs):
            nonlocal depth
            depth += 1
            self.nodes += 1
            require(depth <= self.limits.xml_depth, 'XML_DEPTH_LIMIT')
            require(self.nodes <= self.limits.xml_nodes, 'XML_NODE_LIMIT')
            tag = qualified(name)
            require(tag not in (f'{{{P}}}oleObj', f'{{{P}}}control'), 'ACTIVE_CONTENT')
            inactive(attrs.get('action', ''))
            builder.start(tag, {qualified(key): value for key, value in attrs.items()})

        def end(name):
            nonlocal depth
            depth -= 1
            builder.end(qualified(name))

        def forbidden(*_args):
            raise Rejected('XML_DTD_FORBIDDEN')

        parser.StartElementHandler = start
        parser.EndElementHandler = end
        parser.CharacterDataHandler = builder.data
        parser.StartDoctypeDeclHandler = forbidden
        parser.EntityDeclHandler = forbidden
        parser.ExternalEntityRefHandler = forbidden
        parser.Parse(content, True)
        return builder.close()

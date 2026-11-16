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
    input_bytes: int = 40 * 1024**2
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
        require(decompressor.eof, 'INVALID_ZIP')


class Package:
    def __init__(self, data, limits, *, embedding_candidate=None):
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
            if 'embeddings' in name.casefold().split('/'):
                require(embedding_candidate is not None and embedding_candidate(name, entry.is_dir()),
                        'ACTIVE_CONTENT')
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


def content_types(package):
    root = package.read(*package.members[TYPES], True)
    require(root.tag == f'{{{CT}}}Types')
    defaults, overrides = {}, {}
    for entry in root:
        kind = entry.attrib['ContentType'].casefold()
        inactive(kind)
        if entry.tag == f'{{{CT}}}Override':
            path = entry.attrib['PartName']
            require(path.startswith('/'))
            name = package_name(path[1:])
            require(name in package.members and name not in overrides)
            overrides[name] = kind
        else:
            require(entry.tag == f'{{{CT}}}Default')
            suffix = entry.attrib['Extension'].casefold()
            require(suffix and suffix not in defaults)
            defaults[suffix] = kind
    result = {}
    for name in package.members:
        if name == TYPES:
            continue
        kind = overrides.get(name, defaults.get(name.rpartition('.')[2].casefold()))
        require(kind)
        result[name] = kind
    return result


def target_part(source, target):
    path = [] if target.startswith('/') else source.split('/')[:-1]
    for component in target.removeprefix('/').split('/'):
        if component == '..':
            require(path, 'UNSAFE_PACKAGE_PATH')
            path.pop()
        else:
            path.append(package_name(component))
    return '/'.join(path)


def relationship_source(name, types):
    require(name.endswith('.rels'))
    if name == '_rels/.rels':
        source = ''
    else:
        folder, _, part = name.rpartition('/')
        require(folder == '_rels' or folder.endswith('/_rels'))
        source = folder[:-5] + part.removesuffix('.rels')
        require(source in types and types[source] != REL_TYPE)
    return source


def relationships(root, name, types):
    require(root.tag == f'{{{PKG}}}Relationships')
    source = relationship_source(name, types)
    result = {}
    for rel in root:
        require(rel.tag == f'{{{PKG}}}Relationship')
        require(rel.get('TargetMode', 'Internal') == 'Internal', 'EXTERNAL_RELATIONSHIP')
        rel_id, kind = rel.attrib['Id'], rel.attrib['Type']
        require(rel_id and rel_id not in result)
        inactive(kind)
        require(kind.rsplit('/', 1)[-1].casefold() not in ('package', 'control'), 'ACTIVE_CONTENT')
        target = target_part(source, rel.attrib['Target'])
        require(target in types and types[target] != REL_TYPE, 'MISSING_PACKAGE_PART')
        result[rel_id] = (kind, target)
    return source, result


def bbox(shape, width, height):
    transform = shape.find('p:spPr/a:xfrm', NS)
    if transform is None or any(transform.get(key, '0') not in ('0', 'false')
                                for key in ('rot', 'flipH', 'flipV')):
        return None
    offset, extent = transform.find('a:off', NS), transform.find('a:ext', NS)
    if offset is None or extent is None:
        return None
    try:
        x, y = (emu(offset.attrib[key]) for key in ('x', 'y'))
        w, h = (emu(extent.attrib[key]) for key in ('cx', 'cy'))
    except (KeyError, ValueError):
        return None
    if not (0 <= x < x + w <= width and 0 <= y < y + h <= height):
        return None
    left, right = ((i * GRID + width // 2) // width for i in (x, x + w))
    top, bottom = ((i * GRID + height // 2) // height for i in (y, y + h))
    if left < right and top < bottom:
        return [left, top, right - left, bottom - top]
    return None


def emu(value):
    # Bound conversion work even on interpreters without a digit limit.
    if len(value) > 24 or not re.fullmatch(r'[+-]?[0-9]+', value):
        raise ValueError('Invalid EMU')
    return int(value)


def read_slide(slide, width, height, limits):
    tree = slide.find('p:cSld/p:spTree', NS)
    require(slide.tag == f'{{{P}}}sld' and tree is not None)
    blocks, regions = [], []
    for shape in tree.findall('p:sp', NS):
        paragraphs = []
        for paragraph in shape.findall('p:txBody/a:p', NS):
            runs = []
            for child in paragraph:
                if child.tag in (f'{{{A}}}r', f'{{{A}}}fld'):
                    runs.append(child.findtext('a:t', default='', namespaces=NS))
                elif child.tag == f'{{{A}}}br':
                    runs.append('\n')
            paragraphs.append(''.join(runs))
        block = '\n'.join(paragraphs)
        if block.strip():
            blocks.append(block)
            rect = bbox(shape, width, height)
            if rect is not None:
                regions.append(dict(id=f'r{len(blocks):06d}', kind='text', text=block, bbox=rect))
                require(len(regions) <= limits.regions_per_page, 'REGION_LIMIT')
    return dict(text='\n'.join(blocks), regions=regions)


def parse(data, limits):
    require(len(data) <= limits.input_bytes, 'INPUT_LIMIT')
    try:
        package = Package(data, limits)
        types = content_types(package)
        rels, slides, presentations, references = {}, {}, {}, {}
        for name, kind in types.items():
            xml = kind.endswith(('+xml', '/xml')) or name.casefold().endswith(('.xml', '.rels'))
            root = package.read(*package.members[name], xml)
            if kind == REL_TYPE or name.casefold().endswith('.rels'):
                source, values = relationships(root, name, types)
                require(source not in rels)
                rels[source] = values
            elif root is not None:
                ids = {value for element in root.iter() for key, value in element.attrib.items()
                       if key.startswith(f'{{{R}}}')}
                if ids:
                    references[name] = ids
                if kind == SLIDE:
                    slides[name] = root
                elif kind == MAIN:
                    presentations[name] = root
        for source, ids in references.items():
            require(ids <= rels.get(source, {}).keys(), 'MISSING_PACKAGE_PART')
        roots = [target for kind, target in rels[''].values() if kind == R + '/officeDocument']
        require(len(roots) == 1 and roots[0] in presentations)
        main = roots[0]
        presentation = presentations[main]
        require(presentation.tag == f'{{{P}}}presentation')
        ids = presentation.findall('p:sldIdLst/p:sldId', NS)
        require(ids, 'NO_SLIDES')
        require(len(ids) <= limits.pages, 'PAGE_LIMIT')
        size = presentation.find('p:sldSz', NS)
        require(size is not None)
        width, height = emu(size.attrib['cx']), emu(size.attrib['cy'])
        require(0 < width <= 2**31 - 1 and 0 < height <= 2**31 - 1)
        pages, seen = [], set()
        text_size = 0
        for number, slide_id in enumerate(ids, 1):
            kind, part = rels[main][slide_id.attrib[f'{{{R}}}id']]
            require(kind == R + '/slide' and part in slides and part not in seen)
            seen.add(part)
            page = read_slide(slides[part], width, height, limits)
            text_size += len(page['text'].encode('utf-8'))
            require(text_size <= limits.text_bytes, 'TEXT_LIMIT')
            pages.append(dict(page, page_number=number))
        return pages
    except (BadZipFile, StructError, EOFError, zlib.error, UnicodeError) as exc:
        raise Rejected('INVALID_ZIP') from exc
    except (expat.ExpatError, LookupError) as exc:
        # Missing package keys are handled below; Expat can also reject unknown encodings.
        code = 'MISSING_PACKAGE_PART' if isinstance(exc, KeyError) else 'INVALID_XML'
        raise Rejected(code) from exc
    except Rejected:
        raise
    except ValueError as exc:
        raise Rejected('INVALID_PRESENTATION') from exc

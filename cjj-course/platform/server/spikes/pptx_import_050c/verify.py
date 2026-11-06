"""050C offline probe for the checked-in fictional PPTX and derived cases."""

import argparse
from dataclasses import dataclass, replace
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import platform
import re
import stat
import sys
from xml.etree import ElementTree as ET
from xml.parsers import expat
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile
from zlib import ZLIB_RUNTIME_VERSION, error as ZlibError


P = 'http://schemas.openxmlformats.org/presentationml/2006/main'
A = 'http://schemas.openxmlformats.org/drawingml/2006/main'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PKG = 'http://schemas.openxmlformats.org/package/2006/relationships'
CT = 'http://schemas.openxmlformats.org/package/2006/content-types'
MAIN = 'ppt/presentation.xml'
MAIN_RELS = 'ppt/_rels/presentation.xml.rels'
SLIDE_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml'
MAIN_TYPE = 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'
NS = {'p': P, 'a': A}


class Rejected(ValueError):
    pass


def require(condition, code='INVALID_PRESENTATION'):
    if not condition:
        raise Rejected(code)


@dataclass(frozen=True)
class Limits:
    upload_bytes: int = 20 * 1024**2
    entries: int = 2000
    expanded_bytes: int = 100 * 1024**2
    xml_bytes: int = 2 * 1024**2
    ratio: int = 200
    pages: int = 100


def package_name(name):
    parts = name.rstrip('/').split('/')
    require(all(part not in ('', '.', '..') and not part.endswith(('.', ' '))
                for part in parts) and not re.search(r'[\\:%?#\x00-\x1f]', name),
            'UNSAFE_PACKAGE_PATH')
    return name


def read_parts(data, limits):
    require(len(data) <= limits.upload_bytes, 'UPLOAD_BYTES_LIMIT')
    parsed = {}
    with ZipFile(BytesIO(data)) as archive:
        entries = archive.infolist()
        require(len(entries) <= limits.entries, 'ZIP_ENTRY_LIMIT')
        require(sum(e.file_size for e in entries) <= limits.expanded_bytes, 'ZIP_EXPANSION_LIMIT')
        seen = set()
        actual_total = 0
        for entry in entries:
            name = package_name(entry.orig_filename)
            key = name.rstrip('/').casefold()
            require(key not in seen, 'DUPLICATE_PACKAGE_PATH')
            seen.add(key)
            require(not entry.flag_bits & 1 and entry.compress_type in (ZIP_STORED, ZIP_DEFLATED)
                    and not stat.S_ISLNK(entry.external_attr >> 16), 'UNSUPPORTED_ZIP_ENTRY')
            require(entry.file_size <= max(entry.compress_size, 1) * limits.ratio, 'ZIP_RATIO_LIMIT')
            require(not key.endswith(('vbaproject.bin', 'vbadata.xml')), 'ACTIVE_CONTENT')
            if entry.is_dir():
                require(entry.file_size == 0, 'INVALID_ZIP')
                continue
            is_xml = key.endswith(('.xml', '.rels'))
            require(not is_xml or entry.file_size <= limits.xml_bytes, 'XML_BYTES_LIMIT')
            actual_entry = 0
            chunks = []
            with archive.open(entry) as member:
                for chunk in iter(lambda: member.read(64 * 1024), b''):
                    actual_entry += len(chunk)
                    actual_total += len(chunk)
                    require(actual_total <= limits.expanded_bytes, 'ZIP_EXPANSION_LIMIT')
                    if is_xml:
                        require(actual_entry <= limits.xml_bytes, 'XML_BYTES_LIMIT')
                        chunks.append(chunk)
            require(actual_entry == entry.file_size, 'INVALID_ZIP')
            if is_xml:
                xml = b''.join(chunks).decode('utf-8-sig')
                require('\x00' not in xml, 'INVALID_XML')
                require(not re.search(r'<!DOCTYPE|<!ENTITY', xml, re.I), 'XML_DTD_FORBIDDEN')
                parsed[name] = ET.fromstring(xml)
    return parsed


def relationships(parts, name):
    root = parts[name]
    require(root.tag == f'{{{PKG}}}Relationships')
    result = {}
    for rel in root:
        require(rel.tag == f'{{{PKG}}}Relationship')
        require(rel.get('TargetMode', 'Internal') == 'Internal', 'EXTERNAL_RELATIONSHIP')
        rel_id, target, kind = rel.attrib['Id'], rel.attrib['Target'], rel.attrib['Type']
        require(rel_id and rel_id not in result)
        require('vba' not in kind.casefold() and not kind.endswith(('/oleObject', '/package', '/control')),
                'ACTIVE_CONTENT')
        result[rel_id] = (kind, target)
    return result


def read_bbox(shape, width, height):
    transform = shape.find('p:spPr/a:xfrm', NS)
    if transform is None or any(transform.get(k, '0') not in ('0', 'false')
                                for k in ('rot', 'flipH', 'flipV')):
        return None
    offset, extent = transform.find('a:off', NS), transform.find('a:ext', NS)
    if offset is None or extent is None:
        return None
    x, y = int(offset.attrib['x']), int(offset.attrib['y'])
    w, h = int(extent.attrib['cx']), int(extent.attrib['cy'])
    if not (x >= 0 and y >= 0 and w > 0 and h > 0 and x + w <= width and y + h <= height):
        return None
    return [x / width, y / height, w / width, h / height]


def read_page(slide, part, number, width, height):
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
            bbox = read_bbox(shape, width, height)
            if bbox is not None:
                regions.append({'id': f'r{len(blocks):04d}', 'kind': 'text',
                                'text': block, 'bbox': bbox})
    return {'page_number': number, 'text': '\n'.join(blocks),
            'source_file_id': 'fixture-file-050c', 'source_part': part, 'regions': regions}


def parse(data, limits=Limits()):
    try:
        parts = read_parts(data, limits)
        types = parts['[Content_Types].xml']
        require(types.tag == f'{{{CT}}}Types')
        require(all('macroenabled' not in t.attrib['ContentType'].casefold()
                    and 'vbaproject' not in t.attrib['ContentType'].casefold() for t in types),
                'ACTIVE_CONTENT')
        overrides = {t.attrib['PartName']: t.attrib['ContentType']
                     for t in types.findall(f'{{{CT}}}Override')}
        require(overrides.get('/' + MAIN) == MAIN_TYPE, 'UNSUPPORTED_PRESENTATION')
        rels = {name: relationships(parts, name) for name in parts if name.lower().endswith('.rels')}
        roots = [target for kind, target in rels['_rels/.rels'].values()
                 if kind == R + '/officeDocument']
        require(roots in ([MAIN], ['/' + MAIN]))
        presentation = parts[MAIN]
        require(presentation.tag == f'{{{P}}}presentation')
        size = presentation.find('p:sldSz', NS)
        require(size is not None)
        width, height = int(size.attrib['cx']), int(size.attrib['cy'])
        require(width > 0 and height > 0)
        ids = presentation.findall('p:sldIdLst/p:sldId', NS)
        require(ids, 'NO_SLIDES')
        require(len(ids) <= limits.pages, 'PAGE_LIMIT')
        pages, seen = [], set()
        for number, slide_id in enumerate(ids, 1):
            kind, target = rels[MAIN_RELS][slide_id.attrib[f'{{{R}}}id']]
            part = target[1:] if target.startswith('/') else 'ppt/' + target
            package_name(part)
            require(kind == R + '/slide' and overrides.get('/' + part) == SLIDE_TYPE and part not in seen)
            seen.add(part)
            pages.append(read_page(parts[part], part, number, width, height))
        return {'slide_size_emu': [width, height], 'pages': pages}
    except (BadZipFile, ZlibError, EOFError) as exc:
        raise Rejected('INVALID_ZIP') from exc
    except (UnicodeError, ET.ParseError) as exc:
        raise Rejected('INVALID_XML') from exc
    except Rejected:
        raise
    except (KeyError, ValueError) as exc:
        raise Rejected('INVALID_PRESENTATION') from exc


def variant(data, edit=None, extra=None):
    output = BytesIO()
    with ZipFile(BytesIO(data)) as source, ZipFile(output, 'w', ZIP_DEFLATED) as archive:
        for name in source.namelist():
            content = source.read(name)
            archive.writestr(name, edit(name, content) if edit else content)
        if extra:
            archive.writestr(*extra)
    return output.getvalue()


def reverse_slides(name, content):
    if name != MAIN:
        return content
    root = ET.fromstring(content)
    slides = root.find('p:sldIdLst', NS)
    slides[:] = list(reversed(slides))
    return ET.tostring(root, encoding='utf-8')


def expect_rejected(name, data, expected, limits=Limits()):
    try:
        parse(data, limits)
    except Rejected as exc:
        if str(exc) == expected:
            return {'case': name, 'result': 'rejected', 'error_code': str(exc)}
        raise AssertionError(f'{name}: expected {expected}, got {exc}') from exc
    raise AssertionError(f'{name}: package was accepted')


def verify(data, max_pages):
    result = parse(data, replace(Limits(), pages=max_pages))
    expected = [
        [('第一课：动作方向', [0.1, 0.1, 0.4, 0.2]), ('手掌向前', [0.2, 0.5, 0.5, 0.2])],
        [('第二课：动作节奏', [0.05, 0.2, 0.6, 0.2]), ('缓慢重复', [0.3, 0.6, 0.5, 0.2])],
    ]
    pages = result['pages']
    assert result['slide_size_emu'] == [9525000, 4762500]
    assert [p['page_number'] for p in pages] == [1, 2]
    assert [p['source_part'] for p in pages] == ['ppt/slides/slide1.xml', 'ppt/slides/slide2.xml']
    assert [[(r['text'], r['bbox']) for r in p['regions']] for p in pages] == expected
    assert [p['text'] for p in pages] == ['\n'.join(text for text, _ in page) for page in expected]
    reversed_pages = parse(variant(data, reverse_slides))['pages']
    assert reversed_pages == [dict(page, page_number=i) for i, page in enumerate(reversed(pages), 1)]
    broken_slide = variant(data, lambda n, b: b'<broken' if n == pages[1]['source_part'] else b)
    external = (f'<Relationships xmlns="{PKG}"><Relationship Id="rId1" Type="{R}/hyperlink" '
                'TargetMode="External" Target="https://example.invalid/"/></Relationships>')
    cases = [
        {'case': 'reversed_slide_list_same_zip_order', 'result': 'passed',
         'parts': [p['source_part'] for p in reversed_pages]},
        expect_rejected('truncated_zip', data[:32], 'INVALID_ZIP'),
        expect_rejected('max_pages=1', data, 'PAGE_LIMIT', replace(Limits(), pages=1)),
        expect_rejected('parent_path', variant(data, extra=('../escape.xml', '<x/>')),
                        'UNSAFE_PACKAGE_PATH'),
        expect_rejected('second_slide_invalid_xml', broken_slide, 'INVALID_XML'),
        expect_rejected('external_relationship', variant(data, extra=('ppt/_rels/test.xml.rels', external)),
                        'EXTERNAL_RELATIONSHIP'),
        expect_rejected('xml_dtd', variant(data, extra=('ppt/test.xml', '<!DOCTYPE x><x/>')),
                        'XML_DTD_FORBIDDEN'),
    ]
    return {'scope': '050C fictional fixture only; UTF-8 Transitional OOXML; local text shapes',
            'runtime': {'python': platform.python_version(), 'expat': expat.EXPAT_VERSION,
                        'zlib': ZLIB_RUNTIME_VERSION},
            'source': {'filename': 'fixture.pptx', 'size_bytes': len(data), 'sha256': sha256(data).hexdigest()},
            **result, 'cases': cases}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--max-pages', type=int, default=Limits().pages)
    args = parser.parse_args()
    if args.max_pages < 1:
        parser.error('--max-pages must be positive')
    try:
        with Path(__file__).with_name('fixture.pptx').open('rb') as fixture:
            data = fixture.read(Limits().upload_bytes + 1)
        print(json.dumps(verify(data, args.max_pages), ensure_ascii=False, indent=2))
    except Rejected as exc:
        print(json.dumps({'result': 'rejected', 'error_code': str(exc)}), file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())

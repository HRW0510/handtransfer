"""Create a local PPTX copy with cached charts and their data links removed."""
import argparse
from collections import Counter
from io import BytesIO
import json
import math
import os
from pathlib import Path
import re
from shutil import copyfileobj
from struct import error as StructError
from tempfile import NamedTemporaryFile
from xml.parsers import expat
from zipfile import BadZipFile, ZipFile
import zlib

from app.pptx.parser import (
    CT, PKG, R, REL_TYPE, TYPES, Limits, Package, Rejected, content_types, parse,
    relationship_source, require, target_part,
)

C = 'http://schemas.openxmlformats.org/drawingml/2006/chart'
CHART = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml'
XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
NS = {'c': C}
DATA = f'{{{C}}}externalData'
REL = f'{{{PKG}}}Relationship'
RID = f'{{{R}}}id'
WORKBOOK = re.compile(r'ppt/embeddings/[^/]+\.xlsx', re.IGNORECASE)
MARKUP = re.compile(rb"""<(?:[^"'<>]|"[^"]*"|'[^']*')*>""")
CACHES = {
    f'{{{C}}}numRef': 'numCache',
    f'{{{C}}}strRef': 'strCache',
    f'{{{C}}}multiLvlStrRef': 'multiLvlStrCache',
}
SERIES_GROUPS = {f'{{{C}}}{name}Chart' for name in (
    'area', 'area3D', 'bar', 'bar3D', 'bubble', 'doughnut', 'line', 'line3D', 'ofPie',
    'pie', 'pie3D', 'radar', 'scatter', 'stock', 'surface', 'surface3D',
)}


def embedding_candidate(name, is_dir):
    if is_dir:
        return name.casefold() == 'ppt/embeddings'
    return WORKBOOK.fullmatch(name) is not None


def cache_has_points(cache, *, numeric=False, multilevel=False):
    count = cache.find('c:ptCount', NS)
    count = '' if count is None else count.get('val', '')
    if not re.fullmatch(r'[0-9]{1,10}', count) or not int(count):
        return False
    count = int(count)
    point_path = 'c:lvl/c:pt' if multilevel else 'c:pt'
    for point in cache.findall(point_path, NS):
        index = point.get('idx', '')
        value = point.findtext('c:v', '', NS).strip()
        if not re.fullmatch(r'[0-9]{1,10}', index) or int(index) >= count or not value:
            continue
        if not numeric:
            return True
        try:
            if math.isfinite(float(value)):
                return True
        except ValueError:
            pass
    return False


def verify_cache(chart):
    plot = chart.find('c:chart/c:plotArea', NS)
    require(plot is not None, 'CHART_CACHE_REQUIRED')
    series = [item for group in plot if group.tag in SERIES_GROUPS
              for item in group.findall('c:ser', NS)]
    require(series, 'CHART_CACHE_REQUIRED')
    for item in series:
        values = [child for child in item if child.tag in (f'{{{C}}}val', f'{{{C}}}yVal')]
        require(len(values) == 1, 'CHART_CACHE_REQUIRED')
        cached = values[0].find('c:numRef/c:numCache', NS)
        if cached is None:
            cached = values[0].find('c:numLit', NS)
        require(cached is not None and cache_has_points(cached, numeric=True), 'CHART_CACHE_REQUIRED')
    refs = [node for node in chart.iter() if node.tag in CACHES]
    require(refs, 'CHART_CACHE_REQUIRED')
    for ref in refs:
        caches = ref.findall('c:' + CACHES[ref.tag], NS)
        require(len(caches) == 1, 'CHART_CACHE_REQUIRED')
        require(cache_has_points(caches[0], numeric=ref.tag == f'{{{C}}}numRef',
                                 multilevel=ref.tag == f'{{{C}}}multiLvlStrRef'), 'CHART_CACHE_REQUIRED')


def data_id(chart):
    nodes = list(chart.iter(DATA))
    require(chart.tag == f'{{{C}}}chartSpace' and len(nodes) == 1 and nodes[0] in list(chart),
            'UNSUPPORTED_CHART_DATA')
    node = nodes[0]
    ident = node.get(RID)
    require(ident and set(node.attrib) == {RID} and len(node) <= 1 and not (node.text or '').strip(),
            'UNSUPPORTED_CHART_DATA')
    if len(node):
        child = node[0]
        require(child.tag == f'{{{C}}}autoUpdate' and not len(child) and
                child.attrib in ({}, {'val': '0'}, {'val': '1'}, {'val': 'false'}, {'val': 'true'}) and
                not (child.text or '').strip() and not (child.tail or '').strip(), 'UNSUPPORTED_CHART_DATA')
    require(not any(value == ident for other in chart.iter() if other is not node
                    for key, value in other.attrib.items() if key.startswith(f'{{{R}}}')),
            'SHARED_CHART_DATA')
    verify_cache(chart)
    return ident


def plan(package, types):
    charts, rels = {}, {}
    for name, kind in types.items():
        xml = kind.endswith(('+xml', '/xml')) or name.casefold().endswith(('.xml', '.rels'))
        root = package.read(*package.members[name], xml)
        if kind == CHART and any(root.iter(DATA)):
            charts[name] = data_id(root)
        if kind == REL_TYPE or name.casefold().endswith('.rels'):
            source = relationship_source(name, types)
            require(root.tag == f'{{{PKG}}}Relationships' and source not in rels)
            entries = {}
            for rel in root:
                ident = rel.attrib['Id']
                require(rel.tag == REL and ident and ident not in entries)
                entries[ident] = rel
            rels[source] = name, entries
    require(charts, 'NO_CHART_DATA')

    internal, external = Counter(), Counter()
    for source, (_, entries) in rels.items():
        for rel in entries.values():
            target = rel.attrib['Target']
            if rel.get('TargetMode', 'Internal') == 'Internal':
                internal[target_part(source, target)] += 1
            elif rel.get('TargetMode') == 'External':
                external[target.casefold()] += 1

    edits, removed = {}, set()
    for chart, ident in charts.items():
        require(chart in rels and ident in rels[chart][1], 'UNSUPPORTED_CHART_DATA')
        name, entries = rels[chart]
        rel = entries[ident]
        require(set(rel.attrib) <= {'Id', 'Type', 'Target', 'TargetMode'} and
                not len(rel) and not (rel.text or '').strip(), 'UNSUPPORTED_CHART_DATA')
        kind, target = rel.attrib['Type'], rel.attrib['Target']
        mode = rel.get('TargetMode', 'Internal')
        if mode == 'Internal' and kind == R + '/package':
            part = target_part(chart, target)
            require(WORKBOOK.fullmatch(part) and types.get(part) == XLSX, 'UNSUPPORTED_CHART_DATA')
            require(internal[part] == 1 and part not in rels, 'SHARED_CHART_DATA')
            removed.add(part)
        else:
            require(mode == 'External' and kind in (R + '/oleObject', R + '/package') and target.strip(),
                    'UNSUPPORTED_CHART_DATA')
            require(external[target.casefold()] == 1, 'SHARED_CHART_DATA')
        edits[chart] = (DATA, RID, {ident})
        edits[name] = (REL, 'Id', {ident})
    require(all(not WORKBOOK.fullmatch(name) or name in removed for name in types), 'ACTIVE_CONTENT')
    if removed:
        edits[TYPES] = (f'{{{CT}}}Override', 'PartName', {'/' + part for part in removed})
    return edits, removed, len(charts)


def remove_children(content, tag, key, values, *, optional=False):
    # The source passed the bounded parser already. Use its markup offsets so
    # namespaces, compatibility prefixes, caches and adjacent bytes survive.
    parser = expat.ParserCreate(namespace_separator='}')
    tag, key = tag.removeprefix('{'), key.removeprefix('{')
    depth = 0
    start_tag = None
    spans = []

    def start(name, attrs):
        nonlocal depth, start_tag
        depth += 1
        if depth == 2 and name == tag and attrs.get(key) in values:
            start_tag = MARKUP.match(content, parser.CurrentByteIndex)
            require(start_tag is not None, 'UNSUPPORTED_CHART_XML_ENCODING')

    def end(_name):
        nonlocal depth, start_tag
        if depth == 2 and start_tag is not None:
            finish = start_tag.end()
            if not start_tag.group().endswith(b'/>'):
                end_tag = MARKUP.match(content, parser.CurrentByteIndex)
                require(end_tag is not None and end_tag.group().startswith(b'</'), 'UNSUPPORTED_CHART_XML_ENCODING')
                finish = end_tag.end()
            spans.append((start_tag.start(), finish))
            start_tag = None
        depth -= 1

    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.Parse(content, True)
    require(optional or len(spans) == len(values))
    pieces, cursor = [], 0
    for begin, finish in spans:
        pieces.append(content[cursor:begin])
        cursor = finish
    return b''.join([*pieces, content[cursor:]])


def rewrite(data, destination, limits):
    try:
        package = Package(data, limits, embedding_candidate=embedding_candidate)
        types = content_types(package)
        edits, removed, count = plan(package, types)
        with ZipFile(BytesIO(data)) as original, ZipFile(destination, 'w', allowZip64=False) as output:
            for entry in original.infolist():
                name = entry.filename
                if name in removed or (entry.is_dir() and embedding_candidate(name.rstrip('/'), True)):
                    continue
                if name in edits:
                    content = remove_children(original.read(entry), *edits[name], optional=name == TYPES)
                    output.writestr(entry, content)
                else:
                    with original.open(entry) as source, output.open(entry, 'w') as target:
                        copyfileobj(source, target)
        return count
    except (BadZipFile, StructError, EOFError, zlib.error, UnicodeError) as exc:
        raise Rejected('INVALID_ZIP') from exc
    except KeyError as exc:
        raise Rejected('MISSING_PACKAGE_PART') from exc
    except (expat.ExpatError, LookupError) as exc:
        raise Rejected('INVALID_XML') from exc


def create_copy(source, output):
    limits = Limits()
    require(source.suffix.lower() == output.suffix.lower() == '.pptx', 'PPTX_EXTENSION_REQUIRED')
    require(not os.path.lexists(output), 'OUTPUT_EXISTS')
    require(source.is_file(), 'INPUT_FILE_REQUIRED')
    with source.open('rb') as original:
        data = original.read(limits.input_bytes + 1)
    require(len(data) <= limits.input_bytes, 'INPUT_LIMIT')
    stage = None
    try:
        with NamedTemporaryFile(dir=output.parent, prefix='.pptx-chart-', suffix='.part', delete=False) as temp:
            stage = Path(temp.name)
            charts = rewrite(data, temp, limits)
        with stage.open('rb') as temp:
            pages = parse(temp.read(limits.input_bytes + 1), limits)
        payload = json.dumps({'pages': pages}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        require(len(payload) <= limits.output_bytes, 'OUTPUT_LIMIT')
        # Publish atomically without replacing even an output created after preflight.
        if os.name == 'nt':
            stage.rename(output)
        else:
            os.link(stage, output)
        return charts, len(pages)
    except FileExistsError as exc:
        raise Rejected('OUTPUT_EXISTS') from exc
    finally:
        if stage is not None:
            stage.unlink(missing_ok=True)


HINTS = {
    'OUTPUT_EXISTS': '输出已存在。请为副本选择新文件名。',
    'INPUT_FILE_REQUIRED': '请选择本机现有的 PPTX 文件。',
    'PPTX_EXTENSION_REQUIRED': '输入和输出都须使用 .pptx 扩展名。',
    'INPUT_LIMIT': '文件超过 40 MiB。请在 PowerPoint 中缩减课件后重新处理。',
    'CHART_CACHE_REQUIRED': '图表缺少足够的可用缓存。请在 PowerPoint 中人工核对图表数据并另存。',
    'SHARED_CHART_DATA': '图表数据源或关系有其他引用。请在 PowerPoint 中人工核对并解除共享。',
    'NO_CHART_DATA': '未找到可处理的标准图表数据关系。请在 PowerPoint 中人工检查课件。',
    'UNSUPPORTED_CHART_DATA': '无法可靠识别图表数据关系。请在 PowerPoint 中人工核对并移除该链接。',
    'UNSUPPORTED_CHART_XML_ENCODING': '无法安全保留此图表 XML 的编码。请在 PowerPoint 中人工处理。',
    'ACTIVE_CONTENT': '仍有活动内容。请在 PowerPoint 中人工检查嵌入对象、控件或宏。',
    'EXTERNAL_RELATIONSHIP': '仍有外部关系。请在 PowerPoint 中人工核对并移除链接。',
}


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--input', type=Path, required=True)
    cli.add_argument('--output', type=Path, required=True)
    args = cli.parse_args()
    try:
        charts, pages = create_copy(args.input, args.output)
    except Rejected as exc:
        hint = HINTS.get(str(exc), '文件未通过 PPTX 校验。请在 PowerPoint 中人工检查并另存。')
        cli.exit(1, f'{exc}: {hint}\n')
    except OSError:
        cli.exit(1, 'FILE_ERROR: 请检查本机输入文件、输出目录和写入权限。\n')
    print(f'已生成 {args.output}，正式解析器核对通过（{pages} 页）。'
          f'{charts} 张图表使用原文件中的缓存，数据链接已移除。')


if __name__ == '__main__':
    main()

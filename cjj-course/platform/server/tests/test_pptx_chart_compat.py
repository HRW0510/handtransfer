"""Reproduce the 050F acceptance decks with python -m tests.test_pptx_chart_compat DIR."""
import argparse
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import subprocess
import sys
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

import pytest

from app.pptx.parser import A, CT, P, PKG, R, TYPES, Limits, Rejected, parse
from scripts import pptx_chart_compat as compat
from scripts.pptx_chart_compat import C, CHART, XLSX, create_copy

SERVER = Path(__file__).resolve().parents[1]
BASE = SERVER / 'spikes/pptx_import_050c/fixture.pptx'
BOOK = 'ppt/embeddings/data.xlsx'
STYLE = 'ppt/charts/style1.xml'
STYLE_NS = 'http://schemas.microsoft.com/office/drawing/2012/chartStyle'
STYLE_REL = 'http://schemas.microsoft.com/office/2011/relationships/chartStyle'
NUM_CACHE = ('<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="2"/>'
             '<c:pt idx="0"><c:v>12</c:v></c:pt><c:pt idx="1"><c:v>29</c:v></c:pt></c:numCache>')
EXTERNAL_DATA = '<c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData>'
TEXT = ['第一课：动作方向\n手掌向前', '第二课：动作节奏\n缓慢重复']


def rel(ident, kind, target, *, external=False):
    mode = ' TargetMode="External"' if external else ''
    return f'<Relationship Id="{ident}" Type="{kind}" Target="{target}"{mode}/>'


def relationships(*entries):
    return f'<Relationships xmlns="{PKG}">' + ''.join(entries) + '</Relationships>'


def zip_bytes(parts):
    data = BytesIO()
    with ZipFile(data, 'w') as archive:
        for name, content in parts.items():
            archive.writestr(ZipInfo(name), content, compress_type=ZIP_DEFLATED)
    return data.getvalue()


def embedded_book():
    ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    types = (
        f'<Types xmlns="{CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'
    )
    return zip_bytes({
        TYPES: types,
        '_rels/.rels': relationships(rel('rId1', R + '/officeDocument', 'xl/workbook.xml')),
        'xl/_rels/workbook.xml.rels': relationships(rel('rId1', R + '/worksheet', 'worksheets/sheet1.xml')),
        'xl/workbook.xml': f'<workbook xmlns="{ns}" xmlns:r="{R}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
        'xl/worksheets/sheet1.xml': (
            f'<worksheet xmlns="{ns}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Alpha</t></is></c>'
            '<c r="B1"><v>12</v></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Beta</t></is></c>'
            '<c r="B2"><v>29</v></c></row></sheetData></worksheet>'
        ),
    })


def chart_style():
    fields = (
        'axisTitle categoryAxis chartArea dataLabel dataPoint dataPoint3D dataPointLine dataPointMarker '
        'dataPointWireframe dataTable downBar dropLine errorBar floor gridlineMajor gridlineMinor hiLoLine '
        'leaderLine legend plotArea plotArea3D seriesAxis seriesLine title trendline trendlineLabel upBar valueAxis wall'
    )
    refs = '<cs:lnRef idx="0"/><cs:fillRef idx="0"/><cs:effectRef idx="0"/><cs:fontRef idx="minor"/>'
    entries = ''.join(f'<cs:{field}>{refs}</cs:{field}>' for field in fields.split())
    return f'<cs:chartStyle xmlns:cs="{STYLE_NS}" id="102">{entries}</cs:chartStyle>'


def chart_xml(styled):
    style = ('<mc:AlternateContent><mc:Choice Requires="c14"><c14:style val="102"/></mc:Choice>'
             '<mc:Fallback><c:style val="2"/></mc:Fallback></mc:AlternateContent>') if styled else ''
    return (
        f'<c:chartSpace xmlns:c="{C}" xmlns:r="{R}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"'
        ' xmlns:c14="http://schemas.microsoft.com/office/drawing/2007/8/2/chart" mc:Ignorable="c14">'
        + style + '<c:chart><c:plotArea><c:pieChart><c:varyColors val="1"/><c:ser><c:idx val="0"/><c:order val="0"/>'
        '<c:cat><c:strRef><c:f>Sheet1!$A$1:$A$2</c:f><c:strCache><c:ptCount val="2"/>'
        '<c:pt idx="0"><c:v>Alpha</c:v></c:pt><c:pt idx="1"><c:v>Beta</c:v></c:pt></c:strCache></c:strRef></c:cat>'
        '<c:val><c:numRef><c:f>Sheet1!$B$1:$B$2</c:f>' + NUM_CACHE +
        '</c:numRef></c:val></c:ser></c:pieChart></c:plotArea></c:chart>'
        '<!-- chart cache is preserved -->' + EXTERNAL_DATA + '</c:chartSpace>'
    )


def fixture_parts(*sources):
    with ZipFile(BASE) as archive:
        parts = {name: archive.read(name) for name in archive.namelist()}
    declarations = []
    for index, source in enumerate(sources, 1):
        chart = f'ppt/charts/chart{index}.xml'
        slide = f'ppt/slides/slide{index}.xml'
        slide_rels = f'ppt/slides/_rels/slide{index}.xml.rels'
        frame = (
            f'<p:graphicFrame xmlns:a="{A}" xmlns:c="{C}" xmlns:r="{R}">'
            '<p:nvGraphicFramePr><p:cNvPr id="501" name="Synthetic chart"/>'
            '<p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>'
            '<p:xfrm><a:off x="5200000" y="2300000"/><a:ext cx="3000000" cy="2000000"/></p:xfrm>'
            f'<a:graphic><a:graphicData uri="{C}"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic>'
            '</p:graphicFrame>'
        )
        parts[slide] = parts[slide].replace(b'</p:spTree>', frame.encode() + b'</p:spTree>')
        parts[slide_rels] = parts[slide_rels].replace(
            b'</Relationships>', (rel('rIdChart', R + '/chart', f'../charts/chart{index}.xml') + '</Relationships>').encode())
        parts[chart] = chart_xml(styled=source == 'external').encode()
        declarations.append((chart, CHART))
        if source == 'embedded':
            parts['ppt/embeddings/'] = b''
            parts[BOOK] = embedded_book()
            declarations.append((BOOK, XLSX))
            entries = [rel('rId1', R + '/package', '../embeddings/data.xlsx')]
        else:
            parts[STYLE] = chart_style().encode()
            declarations.append((STYLE, 'application/vnd.ms-office.chartstyle+xml'))
            entries = [
                rel('rId1', R + '/oleObject', 'https://example.invalid/050f.xlsx?x=&gt;', external=True),
                rel('rId2', STYLE_REL, 'style1.xml'),
            ]
        parts[f'ppt/charts/_rels/chart{index}.xml.rels'] = relationships(*entries).encode()
    overrides = ''.join(f'<Override PartName="/{name}" ContentType="{kind}"/>' for name, kind in declarations)
    parts[TYPES] = parts[TYPES].replace(b'</Types>', (overrides + '</Types>').encode())
    return parts


@pytest.mark.parametrize('sources,code', [
    (('embedded',), 'ACTIVE_CONTENT'),
    (('external',), 'EXTERNAL_RELATIONSHIP'),
    (('embedded', 'external'), 'ACTIVE_CONTENT'),
])
def test_copy_preserves_pages_charts_and_styles(tmp_path, sources, code):
    parts = fixture_parts(*sources)
    source, output = (tmp_path / name for name in ('original.pptx', 'compatible.pptx'))
    source.write_bytes(zip_bytes(parts))
    original_hash = sha256(source.read_bytes()).hexdigest()
    with pytest.raises(Rejected, match=f'^{code}$'):
        parse(source.read_bytes(), Limits())
    result = subprocess.run([sys.executable, '-B', '-X', 'utf8', '-m', 'scripts.pptx_chart_compat', '--input', str(source),
                             '--output', str(output)], cwd=SERVER, capture_output=True,
                            text=True, encoding='utf-8')
    assert result.returncode == 0, result.stderr
    assert '数据链接已移除' in result.stdout
    assert sha256(source.read_bytes()).hexdigest() == original_hash
    pages = parse(output.read_bytes(), Limits())
    assert pages == parse(BASE.read_bytes(), Limits())
    assert [page['text'] for page in pages] == TEXT
    expected = parts.copy()
    for index in range(1, len(sources) + 1):
        chart = f'ppt/charts/chart{index}.xml'
        expected[chart] = expected[chart].replace(EXTERNAL_DATA.encode(), b'')
        chart_rels = f'ppt/charts/_rels/chart{index}.xml.rels'
        start = expected[chart_rels].index(b'<Relationship Id="rId1"')
        end = expected[chart_rels].index(b'/>', start) + 2
        expected[chart_rels] = expected[chart_rels][:start] + expected[chart_rels][end:]
    if 'embedded' in sources:
        del expected[BOOK], expected['ppt/embeddings/']
        expected[TYPES] = expected[TYPES].replace(f'<Override PartName="/{BOOK}" ContentType="{XLSX}"/>'.encode(), b'')
    with ZipFile(output) as archive:
        assert {name: archive.read(name) for name in archive.namelist()} == expected
    assert sorted(tmp_path.iterdir()) == [output, source]


@pytest.mark.parametrize('case,code', [
    ('ole', 'ACTIVE_CONTENT'), ('activex', 'ACTIVE_CONTENT'), ('macro', 'ACTIVE_CONTENT'),
    ('hyperlink', 'EXTERNAL_RELATIONSHIP'), ('cache', 'CHART_CACHE_REQUIRED'),
    ('cache-no-values', 'CHART_CACHE_REQUIRED'), ('shared-part', 'SHARED_CHART_DATA'),
    ('shared-id', 'SHARED_CHART_DATA'), ('shared-link', 'SHARED_CHART_DATA'),
    ('unsafe-path', 'UNSAFE_PACKAGE_PATH'), ('workbook-type', 'UNSUPPORTED_CHART_DATA'),
    ('missing-rel', 'UNSUPPORTED_CHART_DATA'), ('other-chart-link', 'UNSUPPORTED_CHART_DATA'),
    ('malformed-zip', 'INVALID_ZIP'), ('malformed-chart', 'INVALID_XML'),
])
def test_refuses_ambiguous_or_unsafe_packages(tmp_path, case, code):
    parts = fixture_parts('embedded', 'external')
    slide = 'ppt/slides/slide1.xml'
    slide_rels = 'ppt/slides/_rels/slide1.xml.rels'
    chart = 'ppt/charts/chart1.xml'
    chart_rels = 'ppt/charts/_rels/chart1.xml.rels'
    if case in ('ole', 'activex'):
        shape = b'<p:oleObj/>' if case == 'ole' else b'<p:control/>'
        parts[slide] = parts[slide].replace(b'</p:spTree>', shape + b'</p:spTree>')
    elif case in ('hyperlink', 'shared-part', 'shared-link'):
        extra = {
            'hyperlink': rel('rIdOther', R + '/hyperlink', 'https://example.invalid/', external=True),
            'shared-part': rel('rIdOther', R + '/package', '../embeddings/data.xlsx'),
            'shared-link': rel('rIdOther', R + '/oleObject', 'https://example.invalid/050f.xlsx?x=&gt;', external=True),
        }[case]
        parts[slide_rels] = parts[slide_rels].replace(b'</Relationships>', extra.encode() + b'</Relationships>')
    elif case == 'macro':
        parts[TYPES] = parts[TYPES].replace(b'presentationml.presentation.main+xml', b'presentation.macroEnabled.main+xml')
    elif case == 'cache':
        parts[chart] = parts[chart].replace(NUM_CACHE.encode(), b'')
    elif case == 'cache-no-values':
        parts[chart] = parts[chart].replace(b'<c:v>12</c:v>', b'<c:v>#N/A</c:v>').replace(b'<c:v>29</c:v>', b'<c:v/>')
    elif case == 'shared-id':
        parts[chart] = parts[chart].replace(b'</c:chartSpace>', b'<c:userShapes r:id="rId1"/></c:chartSpace>')
    elif case == 'unsafe-path':
        parts['ppt/../bad.xml'] = b'<bad/>'
    elif case == 'workbook-type':
        parts[TYPES] = parts[TYPES].replace(XLSX.encode(), b'application/octet-stream')
    elif case == 'missing-rel':
        del parts[chart_rels]
    elif case == 'other-chart-link':
        parts[chart_rels] = relationships(rel('rId1', R + '/hyperlink', 'https://example.invalid/', external=True)).encode()
    elif case == 'malformed-chart':
        parts[chart] = parts[chart][:-1]
    source, output = (tmp_path / name for name in ('original.pptx', 'compatible.pptx'))
    data = zip_bytes(parts) + (b'trailing' if case == 'malformed-zip' else b'')
    source.write_bytes(data)
    with pytest.raises(Rejected, match=f'^{code}$'):
        create_copy(source, output)
    assert list(tmp_path.iterdir()) == [source]
    assert source.read_bytes() == data


def test_never_replaces_source_or_existing_output(tmp_path, monkeypatch):
    source, output = (tmp_path / name for name in ('original.pptx', 'compatible.pptx'))
    data = zip_bytes(fixture_parts('embedded'))
    source.write_bytes(data)
    with pytest.raises(Rejected, match='OUTPUT_EXISTS'):
        create_copy(source, source)
    output.write_bytes(b'previous')
    with pytest.raises(Rejected, match='OUTPUT_EXISTS'):
        create_copy(source, output)
    assert output.read_bytes() == b'previous'
    output.unlink()

    def concurrent_writer(*args):
        output.write_bytes(b'concurrent')
        return parse(*args)

    monkeypatch.setattr(compat, 'parse', concurrent_writer)
    with pytest.raises(Rejected, match='OUTPUT_EXISTS'):
        create_copy(source, output)
    assert output.read_bytes() == b'concurrent'
    assert source.read_bytes() == data
    assert sorted(tmp_path.iterdir()) == [output, source]


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('directory', type=Path)
    directory = cli.parse_args().directory
    directory.mkdir(parents=True, exist_ok=True)
    for name, sources in [('embedded', ('embedded',)), ('external', ('external',)),
                          ('both', ('embedded', 'external'))]:
        with (directory / f'chart-{name}.pptx').open('xb') as file:
            file.write(zip_bytes(fixture_parts(*sources)))

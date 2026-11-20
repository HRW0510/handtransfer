"""Bind a local PowerPoint export record to the metadata of a ready import."""
import argparse
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
from xml.etree import ElementTree
from zipfile import BadZipFile, ZipFile

from app.core.errors import Fault
from app.pptx.page_image_package import MAX_IMAGE, MAX_PACKAGE, MAX_PAGES, unpack


def prepare(source, record, frames, task, file):
    source_hash = sha256()
    with source.open('rb') as handle:
        for block in iter(lambda: handle.read(64 * 1024), b''):
            source_hash.update(block)
    digest = source_hash.hexdigest()
    source_size = source.stat().st_size
    if (task['status'] != 'ready' or task['file_id'] != file['id'] or task['lesson_id'] != file['lesson_id'] or
            digest != file['sha256'] or digest != record['source_sha256'] or
            source_size != file['size_bytes'] or source_size != record['source_bytes']):
        raise ValueError('PPTX, PowerPoint export and ready import must refer to the same source bytes')
    with ZipFile(source) as pptx:
        root = ElementTree.fromstring(pptx.read('ppt/presentation.xml'))
    slide_ids = [int(node.attrib['id']) for node in root.findall('./{*}sldIdLst/{*}sldId')]
    pages = record['pages']
    imported_ids = task['ppt_page_ids']
    if (not 1 <= len(imported_ids) <= MAX_PAGES or len(set(imported_ids)) != len(imported_ids) or
            len(pages) != len(imported_ids) or slide_ids != [page['powerpoint_slide_id'] for page in pages]):
        raise ValueError('PowerPoint export and ready import must have the same full slide order')

    manifest = {'source_sha256': digest, 'deck_id': task['deck_id'], 'deck_version': task['deck_version'], 'pages': []}
    output = BytesIO()
    total = 0
    with ZipFile(output, 'w') as bundle:
        for number, (page, page_id) in enumerate(zip(pages, imported_ids), 1):
            name = f'slide-{number}.png'
            if page['page_number'] != number or page['file'] != name:
                raise ValueError(f'Unexpected export file or page number at slide {number}')
            with (frames / name).open('rb') as handle:
                png = handle.read(MAX_IMAGE + 1)
            total += len(png)
            if len(png) > MAX_IMAGE or total > MAX_PACKAGE:
                raise ValueError('Page image package exceeds the size limit')
            image_hash = sha256(png).hexdigest()
            if image_hash != page['sha256'] or len(png) != page['bytes']:
                raise ValueError(f'PNG differs from the recorded export at slide {number}')
            manifest['pages'].append({'page_id': page_id, 'sha256': image_hash})
            bundle.writestr(f'{number}.png', png)
        bundle.writestr('manifest.json', json.dumps(manifest, ensure_ascii=False))
    if output.tell() > MAX_PACKAGE:
        raise ValueError('ZIP exceeds 40 MiB')
    try:
        unpack(output, (digest, task['deck_id'], task['deck_version'], imported_ids))
    except Fault as exc:
        raise ValueError(f'Package fails API validation ({exc.code})') from None
    return output.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('pptx', 'export', 'frames', 'task', 'file', 'out'):
        parser.add_argument('--' + name, type=Path, required=True)
    args = parser.parse_args()
    try:
        record, task, file = [json.loads(path.read_text(encoding='utf-8-sig'))
                              for path in (args.export, args.task, args.file)]
        data = prepare(args.pptx, record, args.frames, task, file)
        with args.out.open('xb') as handle:
            handle.write(data)
    except (OSError, ValueError, KeyError, TypeError, BadZipFile, ElementTree.ParseError) as exc:
        parser.exit(1, f'{exc}\n')


if __name__ == '__main__':
    main()

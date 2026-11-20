"""Publish all images for one ready import and read by frozen classroom scope."""
from app.classroom.service import read_acl, room
from app.core.errors import Fault

from .page_image_package import MAX_PAGES
from .service import found, lesson_owner


def binding(conn, actor, lesson_id, import_id, *, snapshot=False):
    lesson_owner(conn, actor, lesson_id, snapshot=snapshot)
    row = found(conn.execute('''SELECT t.status, t.deck_id, t.deck_version, t.file_id,
        d.status AS deck_status, d.source_file_id, f.sha256
        FROM ppt_import t JOIN file_metadata f ON (f.lesson_id,f.id)=(t.lesson_id,t.file_id)
        LEFT JOIN deck_version d
            ON (d.lesson_id,d.deck_id,d.deck_version)=(t.lesson_id,t.deck_id,t.deck_version)
        WHERE t.lesson_id=%s AND t.id=%s''' + ('' if snapshot else ' FOR UPDATE OF t'),
        (lesson_id, import_id)).fetchone())
    if (row['status'] != 'ready' or row['deck_status'] != 'ready' or row['source_file_id'] != row['file_id']):
        raise Fault(409, 'INVALID_STATE')
    pages = conn.execute('''SELECT id, page_number, source_file_id FROM ppt_page
        WHERE lesson_id=%s AND deck_id=%s AND deck_version=%s ORDER BY page_number,id LIMIT %s''',
        (lesson_id, row['deck_id'], row['deck_version'], MAX_PAGES + 1)).fetchall()
    if (not 1 <= len(pages) <= MAX_PAGES or
            any(p['source_file_id'] != row['file_id'] or p['page_number'] != i for i, p in enumerate(pages, 1))):
        raise Fault(409, 'INVALID_STATE')
    return row['sha256'], row['deck_id'], row['deck_version'], [p['id'] for p in pages]


def prepare(db, actor, lesson_id, import_id):
    with db.transaction(snapshot=True) as conn:
        return binding(conn, actor, lesson_id, import_id, snapshot=True)


def publish(db, actor, lesson_id, import_id, expected, digest, images):
    source, deck_id, version, page_ids = expected
    scope = (lesson_id, deck_id, version)
    with db.transaction() as conn:
        # The task row serializes first publication and concurrent retries.
        if binding(conn, actor, lesson_id, import_id) != expected:
            raise Fault(409, 'INVALID_STATE')
        row = conn.execute('''SELECT manifest_sha256 FROM ppt_image_publication
            WHERE (lesson_id,deck_id,deck_version)=(%s,%s,%s)''', scope).fetchone()
        if row is not None:
            if row['manifest_sha256'] != digest:
                raise Fault(409, 'INVALID_STATE')
        else:
            conn.execute('''INSERT INTO ppt_image_publication (lesson_id,deck_id,deck_version,manifest_sha256)
                VALUES (%s,%s,%s,%s)''', (*scope, digest))
            with conn.cursor() as cursor:
                cursor.executemany('''INSERT INTO ppt_page_image (lesson_id,deck_id,deck_version,page_id,png)
                    VALUES (%s,%s,%s,%s,%s)''',
                    [(*scope, page_id, png) for page_id, png in zip(page_ids, images)])
        return {'lesson_id': lesson_id, 'import_id': import_id, 'deck_id': deck_id, 'deck_version': version,
                'source_sha256': source, 'manifest_sha256': digest, 'page_count': len(page_ids)}


def read(db, actor, classroom_id, page_id):
    with db.transaction(snapshot=True) as conn:
        classroom = room(conn, classroom_id)
        read_acl(conn, actor, classroom)
        # The composite foreign key proves that an image belongs to this exact frozen deck and page.
        row = found(conn.execute('''SELECT png FROM ppt_page_image
            WHERE (lesson_id,deck_id,deck_version,page_id)=(%s,%s,%s,%s)''',
            (classroom['lesson_id'], classroom['deck_id'], classroom['deck_version'], page_id)).fetchone())
        return row['png']

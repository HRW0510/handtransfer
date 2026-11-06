"""Upload transactions and snapshot reads over the approved migration."""
from uuid import uuid4

from app.classroom.contracts import entity
from app.classroom.service import page_entity
from app.core import acl
from app.core.errors import Fault
from app.core.http import MAX_SAFE_INTEGER, decode_cursor, encode_cursor, lock_version
from app.core.transactions import execute_once

from .storage import Stage, discard, storage_root, storage_scope


def found(row):
    if not row:
        raise Fault(404, 'NOT_FOUND')
    return row


def lesson_owner(conn, actor, lesson_id, *, snapshot=False):
    lesson = found(conn.execute('SELECT course_id FROM lesson WHERE id=%s', (lesson_id,)).fetchone())
    acl.owner(conn, actor, lesson['course_id'], snapshot=snapshot)


def prepare(db, actor, lesson_id, settings):
    stage = None
    try:
        with db.transaction(snapshot=True) as conn:
            lesson_owner(conn, actor, lesson_id, snapshot=True)
            stage = Stage(storage_root(settings), storage_scope(conn), settings.pptx_max_file_bytes, conn)
    except BaseException:
        if stage is not None:
            stage.close()
        raise
    return stage


def reserve(conn, lesson_id, expected, metadata, stage):
    lesson = found(conn.execute('SELECT version FROM lesson WHERE id=%s FOR UPDATE', (lesson_id,)).fetchone())
    lock_version(lesson, expected)
    deck = conn.execute('''SELECT deck_id FROM ppt_import WHERE lesson_id=%s AND deck_id IS NOT NULL
        ORDER BY created_at,id LIMIT 1''', (lesson_id,)).fetchone()
    deck_id = deck['deck_id'] if deck else str(uuid4())
    version = conn.execute('''SELECT COALESCE(max(deck_version),0) AS version
        FROM deck_version WHERE lesson_id=%s AND deck_id=%s''', (lesson_id, deck_id)).fetchone()['version'] + 1
    if version > MAX_SAFE_INTEGER:
        raise Fault(409, 'INVALID_STATE')

    file_id = str(uuid4())
    object_key = stage.promote(conn)
    conn.execute('''INSERT INTO file_metadata(id,lesson_id,filename,media_type,size_bytes,sha256,object_key)
        VALUES (%s,%s,%s,%s,%s,%s,%s)''',
        (file_id, lesson_id, metadata['filename'], metadata['media_type'], metadata['size_bytes'],
         metadata['sha256'], object_key))
    conn.execute('''INSERT INTO deck_version(lesson_id,deck_id,deck_version,source_file_id,status)
        VALUES (%s,%s,%s,%s,'processing')''', (lesson_id, deck_id, version, file_id))
    task = conn.execute('''INSERT INTO ppt_import(id,lesson_id,file_id,status,deck_id,deck_version)
        VALUES (%s,%s,%s,'queued',%s,%s) RETURNING *''',
        (str(uuid4()), lesson_id, file_id, deck_id, version)).fetchone()
    conn.execute('UPDATE lesson SET version=version+1,updated_at=now() WHERE id=%s', (lesson_id,))
    return 202, entity('ImportTask', task, ppt_page_ids=[])


def accept(db, actor, lesson_id, path, write_headers, metadata, stage):
    raw_version, expected, key = write_headers

    def authorize(conn):
        lesson_owner(conn, actor, lesson_id)
        if not stage.stem.startswith(storage_scope(conn)):
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    with db.transaction() as conn:
        try:
            return execute_once(conn, actor=actor, scope='lesson:' + lesson_id, key=key,
                                method='POST', path=path, if_match=raw_version, body={'file': metadata},
                                authorize=authorize,
                                operation=lambda c: reserve(c, lesson_id, expected, metadata, stage))
        except BaseException:
            # Only failures inside the body are known to precede COMMIT.
            # A connection failure exiting the transaction leaves the object for GC.
            if stage.moved:
                discard(stage.object_path)
            raise


def get_task(conn, actor, task_id):
    row = found(conn.execute('''SELECT t.*, l.course_id FROM ppt_import t
        JOIN lesson l ON l.id=t.lesson_id WHERE t.id=%s''', (task_id,)).fetchone())
    acl.owner(conn, actor, row['course_id'], snapshot=True)
    pages = []
    if row['status'] == 'ready':
        pages = [page['id'] for page in conn.execute('''SELECT id FROM ppt_page
            WHERE lesson_id=%s AND deck_id=%s AND deck_version=%s ORDER BY page_number,id''',
            (row['lesson_id'], row['deck_id'], row['deck_version']))]
    return entity('ImportTask', row, ppt_page_ids=pages)


def get_file(conn, actor, file_id):
    row = found(conn.execute('''SELECT f.*, l.course_id FROM file_metadata f
        JOIN lesson l ON l.id=f.lesson_id WHERE f.id=%s''', (file_id,)).fetchone())
    acl.owner(conn, actor, row['course_id'], snapshot=True)
    return entity('File', row)


def get_page(conn, actor, page_id):
    row = found(conn.execute('''SELECT p.*, l.course_id FROM ppt_page p
        JOIN deck_version d USING (lesson_id,deck_id,deck_version)
        JOIN lesson l ON l.id=p.lesson_id WHERE p.id=%s AND d.status='ready' ''',
        (page_id,)).fetchone())
    acl.owner(conn, actor, row['course_id'], snapshot=True)
    return page_entity(conn, row)


def list_pages(conn, actor, lesson_id, deck_id, deck_version, limit, cursor):
    lesson_owner(conn, actor, lesson_id, snapshot=True)
    scope = [lesson_id, deck_id, deck_version]
    deck = found(conn.execute('''SELECT status FROM deck_version
        WHERE lesson_id=%s AND deck_id=%s AND deck_version=%s''', scope).fetchone())
    anchor = (0, '')
    if cursor is not None:
        after = decode_cursor(cursor, 'ppt-pages', scope)
        if '\0' in after:
            raise Fault(400, 'BAD_REQUEST')
        row = conn.execute('''SELECT page_number,id FROM ppt_page
            WHERE lesson_id=%s AND deck_id=%s AND deck_version=%s AND id=%s''',
            (*scope, after)).fetchone()
        if not row or deck['status'] != 'ready':
            raise Fault(400, 'BAD_REQUEST')
        anchor = (row['page_number'], row['id'])
    if deck['status'] != 'ready':
        return {'items': [], 'next_cursor': None}
    rows = conn.execute('''SELECT * FROM ppt_page
        WHERE lesson_id=%s AND deck_id=%s AND deck_version=%s AND (page_number,id)>(%s,%s)
        ORDER BY page_number,id LIMIT %s''', (*scope, *anchor, limit + 1)).fetchall()
    next_cursor = encode_cursor('ppt-pages', scope, rows[limit - 1]['id']) if len(rows) > limit else None
    return {'items': [page_entity(conn, row) for row in rows[:limit]], 'next_cursor': next_cursor}

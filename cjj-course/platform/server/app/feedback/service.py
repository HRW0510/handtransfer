"""Feedback persistence; the caller owns each database transaction."""
from uuid import uuid4

from app.core import acl
from app.core.errors import Fault
from app.core.transactions import lock_classroom

from .contracts import MAX_INTEGER, entity


def require(condition, status=422, code='INVALID_REFERENCE'):
    if not condition:
        raise Fault(status, code)


def room(conn, classroom_id):
    row = conn.execute('SELECT * FROM classroom WHERE id=%s', (classroom_id,)).fetchone()
    require(row, 404, 'NOT_FOUND')
    return row


def authorize_member(conn, actor, classroom_id):
    room_row = room(conn, classroom_id)
    return acl.member(conn, actor, room_row['course_id'])


def authorize_owner(conn, actor, classroom_id):
    room_row = room(conn, classroom_id)
    acl.owner(conn, actor, room_row['course_id'])


def read_membership(conn, actor, room_row):
    # REPEATABLE READ READ ONLY cannot use the shared ACL's FOR SHARE locks.
    row = conn.execute('''SELECT m.role,c.owner_teacher_id
        FROM course_member m JOIN user_mapping u ON u.id=m.user_id
        JOIN course c ON c.id=m.course_id
        WHERE m.user_id=%s AND m.course_id=%s AND m.revoked_at IS NULL
        AND u.disabled_at IS NULL''', (actor, room_row['course_id'])).fetchone()
    require(row, 404, 'NOT_FOUND')
    return row


def is_owner(membership, actor):
    return membership['role'] == 'teacher' and membership['owner_teacher_id'] == actor


def feedback_scope(conn, feedback_id):
    row = conn.execute('SELECT classroom_id FROM feedback WHERE id=%s', (feedback_id,)).fetchone()
    require(row, 404, 'NOT_FOUND')
    return row['classroom_id']


def read_feedback(conn, actor, feedback_id):
    row = conn.execute('''SELECT f.*,c.course_id FROM feedback f
        JOIN classroom c ON c.id=f.classroom_id WHERE f.id=%s''', (feedback_id,)).fetchone()
    require(row, 404, 'NOT_FOUND')
    membership = read_membership(conn, actor, row)
    require(is_owner(membership, actor) or row['author_id'] == actor, 403, 'FORBIDDEN')
    return entity(row)


def create(conn, actor, classroom_id, body, expected_version):
    # CAS happens after execute_once's replay check and before reference checks.
    lock_classroom(conn, classroom_id, expected_version)
    require(isinstance(body['text'], str) and body['text'].strip(), 422, 'VALIDATION_ERROR')
    for identifier, version in (('caption_id', 'caption_text_version'),
                                ('term_id', 'term_version')):
        require((body.get(identifier) is None) == (body.get(version) is None))
    if body.get('ppt_page_id') is not None:
        acl.frozen_page(conn, classroom_id, body['ppt_page_id'])
    if body.get('caption_id') is not None:
        require(conn.execute('''SELECT 1 FROM caption_revision
            WHERE classroom_id=%s AND caption_id=%s AND text_version=%s''',
            (classroom_id, body['caption_id'], body['caption_text_version'])).fetchone())
    if body.get('term_id') is not None:
        require(conn.execute('''SELECT 1 FROM term_pack_entry
            WHERE classroom_id=%s AND term_id=%s AND term_version=%s''',
            (classroom_id, body['term_id'], body['term_version'])).fetchone())
    feedback_id = str(uuid4())
    conn.execute('''INSERT INTO feedback
        (id,classroom_id,author_id,ppt_page_id,caption_id,caption_text_version,
         term_id,term_version,type,text,status)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'open')''',
        (feedback_id, classroom_id, actor, body.get('ppt_page_id'), body.get('caption_id'),
         body.get('caption_text_version'), body.get('term_id'), body.get('term_version'),
         body['type'], body['text']))
    row = conn.execute('SELECT * FROM feedback WHERE id=%s', (feedback_id,)).fetchone()
    return 201, entity(row)


def append_audit(conn, feedback_id, actor, old_row, new_version, resolution):
    conn.execute('''INSERT INTO feedback_audit
        (id,feedback_id,actor_id,from_version,to_version,old_status,new_status,resolution)
        VALUES (%s,%s,%s,%s,%s,%s,'resolved',%s)''',
        (str(uuid4()), feedback_id, actor, old_row['version'], new_version,
         old_row['status'], resolution))


def resolve(conn, actor, classroom_id, feedback_id, body, expected_version):
    # Keep the shared member -> idempotency -> classroom -> child lock order.
    lock_classroom(conn, classroom_id)
    row = conn.execute('''SELECT * FROM feedback WHERE id=%s AND classroom_id=%s
        FOR UPDATE''', (feedback_id, classroom_id)).fetchone()
    require(row, 404, 'NOT_FOUND')
    require(row['version'] == expected_version, 409, 'VERSION_CONFLICT')
    require(row['version'] < MAX_INTEGER, 409, 'INVALID_STATE')
    new_version = row['version'] + 1
    updated = conn.execute('''UPDATE feedback SET status='resolved',resolution=%s,
        resolved_by=%s,version=%s,updated_at=now() WHERE id=%s AND version=%s
        RETURNING *''', (body['resolution'], actor, new_version, feedback_id,
                         expected_version)).fetchone()
    require(updated, 409, 'VERSION_CONFLICT')
    append_audit(conn, feedback_id, actor, row, new_version, body['resolution'])
    return 200, entity(updated)

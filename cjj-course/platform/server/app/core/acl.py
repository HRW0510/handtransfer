from .errors import Fault


def member(conn, actor, course_id, *, snapshot=False):
    # Membership locks must precede idempotency and resource locks. Revocation
    # writers take an exclusive lock on these same rows.
    row = conn.execute('''SELECT m.role, m.capabilities, c.owner_teacher_id
        FROM course_member m JOIN user_mapping u ON u.id=m.user_id
        JOIN course c ON c.id=m.course_id
        WHERE m.user_id=%s AND m.course_id=%s AND m.revoked_at IS NULL
        AND u.disabled_at IS NULL''' + ('' if snapshot else ' FOR SHARE OF m,u'),
        (actor, course_id)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    return row


def owner(conn, actor, course_id, *, snapshot=False):
    row = member(conn, actor, course_id, snapshot=snapshot)
    if row['role'] != 'teacher' or row['owner_teacher_id'] != actor:
        raise Fault(403, 'FORBIDDEN')


def classroom_teacher(conn, actor, classroom_id):
    row = conn.execute('SELECT course_id,teacher_id FROM classroom WHERE id=%s', (classroom_id,)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    membership = member(conn, actor, row['course_id'])
    if membership['role'] != 'teacher' or row['teacher_id'] != actor:
        raise Fault(403, 'FORBIDDEN')


def frozen_page(conn, classroom_id, page_id):
    if not conn.execute('''SELECT 1 FROM classroom c JOIN ppt_page p
        ON (c.lesson_id,c.deck_id,c.deck_version)=(p.lesson_id,p.deck_id,p.deck_version)
        WHERE c.id=%s AND p.id=%s''', (classroom_id, page_id)).fetchone():
        raise Fault(422, 'INVALID_REFERENCE')


def media_course(conn, classroom_id, resource_id, resource_version):
    if not conn.execute('''SELECT 1 FROM classroom c JOIN media_resource r ON c.course_id=r.course_id
        WHERE c.id=%s AND r.resource_id=%s AND r.resource_version=%s''',
        (classroom_id, resource_id, resource_version)).fetchone():
        raise Fault(422, 'INVALID_REFERENCE')

"""Course, lesson and versioned quiz content endpoints from OpenAPI v1.

Read-only snapshots cannot use acl.member/owner because those functions take row
locks. The equivalent unlocked membership checks below deliberately stay local
to this module; all writes still use the shared ACL before execute_once.
"""
import base64
import binascii
from datetime import timezone
import json
import re
from uuid import uuid4

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from psycopg.types.json import Jsonb
from pydantic import ValidationError

from app.core import acl
from app.core.errors import Fault
from app.core.transactions import execute_once
from .models import CoursePatch, LessonPatch, LessonWrite, QuizPatch, QuizWrite


IF_MATCH = re.compile(r'^"([0-9]+)"$')
INTEGER = re.compile(r'^[0-9]+$')
MAX_SAFE_INTEGER = 9007199254740991


def _timestamp(value):
    return value.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')


def _course(row):
    return {key: row[key] for key in ('id', 'version', 'owner_teacher_id', 'title')} | {
        'created_at': _timestamp(row['created_at']),
        'updated_at': _timestamp(row['updated_at']),
    }


def _lesson(row):
    return {key: row[key] for key in ('id', 'version', 'course_id', 'title', 'planned_minutes')} | {
        'created_at': _timestamp(row['created_at']),
        'updated_at': _timestamp(row['updated_at']),
    }


def _quiz(row, page_ids):
    return {
        'id': row['quiz_id'] if 'quiz_id' in row else row['id'],
        'version': row['version'],
        'created_at': _timestamp(row['created_at']),
        'updated_at': _timestamp(row['updated_at']),
        'lesson_id': row['lesson_id'],
        'title': row['title'],
        'instruction': row['instruction'],
        'content': row['content'],
        'code': row['code'],
        'steps': row['steps'],
        'ppt_page_ids': page_ids,
    }


def _read_access(conn, actor, course_id, *, owner=False):
    row = conn.execute('''SELECT m.role,c.owner_teacher_id
        FROM course_member m JOIN user_mapping u ON u.id=m.user_id
        JOIN course c ON c.id=m.course_id
        WHERE m.user_id=%s AND m.course_id=%s AND m.revoked_at IS NULL
        AND u.disabled_at IS NULL''', (actor, course_id)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    if owner and (row['role'] != 'teacher' or row['owner_teacher_id'] != actor):
        raise Fault(403, 'FORBIDDEN')


def _lesson_row(conn, lesson_id):
    row = conn.execute('SELECT id,course_id FROM lesson WHERE id=%s', (lesson_id,)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    return row


def _quiz_row(conn, quiz_id, *, lock=False):
    suffix = ' FOR UPDATE OF q' if lock else ''
    row = conn.execute('''SELECT q.id,q.lesson_id,q.current_version,l.course_id
        FROM quiz q JOIN lesson l ON l.id=q.lesson_id WHERE q.id=%s''' + suffix,
        (quiz_id,)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    return row


def _query(request, allowed):
    values = request.query_params
    if any(key not in allowed or len(values.getlist(key)) != 1 for key in values.keys()):
        raise Fault(400, 'BAD_REQUEST')
    return values


def _integer_query(values, name, default=None, maximum=None):
    raw = values.get(name)
    if raw is None:
        return default
    if not INTEGER.fullmatch(raw):
        raise Fault(400, 'BAD_REQUEST')
    try:
        value = int(raw)
    except ValueError:
        raise Fault(400, 'BAD_REQUEST')
    if value < 1 or (maximum is not None and value > maximum):
        raise Fault(400, 'BAD_REQUEST')
    return value


def _encode_cursor(kind, filter_id, after):
    raw = json.dumps({'v': 1, 'kind': kind, 'filter': filter_id, 'after': after},
                     ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip('=')


def _decode_cursor(raw, kind, filter_id):
    if not raw:
        raise Fault(400, 'BAD_REQUEST')
    try:
        padding = '=' * (-len(raw) % 4)
        decoded = base64.b64decode(raw + padding, altchars=b'-_', validate=True)
        value = json.loads(decoded)
    except (ValueError, UnicodeDecodeError, binascii.Error, json.JSONDecodeError):
        raise Fault(400, 'BAD_REQUEST')
    if (not isinstance(value, dict) or set(value) != {'v', 'kind', 'filter', 'after'} or
            value['v'] != 1 or type(value['v']) is not int or
            value['kind'] != kind or value['filter'] != filter_id or
            not isinstance(value['after'], str) or not value['after']):
        raise Fault(400, 'BAD_REQUEST')
    return value['after']


def _page(rows, limit, kind, filter_id, serializer):
    items = [serializer(row) for row in rows[:limit]]
    next_cursor = (_encode_cursor(kind, filter_id, items[-1]['id'])
                   if len(rows) > limit else None)
    return {'items': items, 'next_cursor': next_cursor}


async def _body(request, model):
    content_type = request.headers.get('content-type', '').split(';', 1)[0].strip().lower()
    if content_type != 'application/json':
        raise Fault(415, 'UNSUPPORTED_MEDIA')

    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError('duplicate JSON property')
            result[key] = value
        return result

    def constant(_):
        raise ValueError('non-finite JSON number')

    try:
        raw = await request.body()
        body = json.loads(raw, object_pairs_hook=pairs, parse_constant=constant)
    except (ValueError, UnicodeDecodeError, json.JSONDecodeError):
        raise Fault(400, 'BAD_REQUEST')
    try:
        model.model_validate(body)
    except ValidationError:
        raise Fault(422, 'VALIDATION_ERROR')
    return body


def _write_headers(request):
    if not request.headers.get('x-csrf-token'):
        raise Fault(403, 'CSRF_FAILED')
    raw = request.headers.get('if-match')
    key = request.headers.get('idempotency-key')
    if raw is None or key is None:
        raise Fault(428, 'PRECONDITION_REQUIRED')
    match = IF_MATCH.fullmatch(raw)
    if not match or not key:
        raise Fault(400, 'BAD_REQUEST')
    try:
        expected = int(match.group(1))
    except ValueError:
        raise Fault(400, 'BAD_REQUEST')
    return raw, expected, key


def _lock_version(row, expected):
    if row['version'] != expected:
        raise Fault(409, 'VERSION_CONFLICT', {'current_version': row['version']})
    if row['version'] >= MAX_SAFE_INTEGER:
        raise Fault(409, 'INVALID_STATE')


def _validate_quiz_content(conn, lesson_id, body):
    steps = body.get('steps', [])
    step_ids = [step['id'] for step in steps]
    if len(step_ids) != len(set(step_ids)):
        raise Fault(422, 'VALIDATION_ERROR', {'field': 'steps'})
    page_ids = sorted(set(body.get('ppt_page_ids', [])))
    if page_ids:
        rows = conn.execute('''SELECT id FROM ppt_page
            WHERE lesson_id=%s AND id=ANY(%s)''', (lesson_id, page_ids)).fetchall()
        if len(rows) != len(page_ids):
            raise Fault(422, 'INVALID_REFERENCE', {'field': 'ppt_page_ids'})
    return page_ids


def _quiz_version(conn, quiz_id, version):
    row = conn.execute('''SELECT quiz_id,lesson_id,version,title,instruction,content,code,steps,
        created_at,updated_at FROM quiz_version WHERE quiz_id=%s AND version=%s''',
        (quiz_id, version)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    pages = conn.execute('''SELECT ppt_page_id FROM quiz_page
        WHERE quiz_id=%s AND quiz_version=%s ORDER BY ppt_page_id''',
        (quiz_id, version)).fetchall()
    return _quiz(row, [page['ppt_page_id'] for page in pages])


def create_router(database, identity):
    """Build only the 11 content operations assigned to task 050A."""
    router = APIRouter(prefix='/api/classroom/v1')

    def actor(request):
        return identity.authenticate(request.headers)

    async def write(request, model):
        if request.url.query:
            raise Fault(400, 'BAD_REQUEST')
        raw_if_match, expected, key = _write_headers(request)
        body = await _body(request, model)
        return raw_if_match, expected, key, body

    @router.get('/courses')
    def list_courses(request: Request):
        actor_id = actor(request)
        values = _query(request, {'limit', 'cursor'})
        limit = _integer_query(values, 'limit', 20, 100)
        cursor = values.get('cursor')
        after = _decode_cursor(cursor, 'courses', actor_id) if cursor is not None else None
        with database.transaction(snapshot=True) as conn:
            rows = conn.execute('''SELECT c.* FROM course c
                JOIN course_member m ON m.course_id=c.id AND m.user_id=%s
                JOIN user_mapping u ON u.id=m.user_id AND u.disabled_at IS NULL
                WHERE m.revoked_at IS NULL AND (%s::text IS NULL OR c.id>%s)
                ORDER BY c.id LIMIT %s''', (actor_id, after, after, limit + 1)).fetchall()
            return _page(rows, limit, 'courses', actor_id, _course)

    @router.get('/courses/{course_id}')
    def get_course(course_id: str, request: Request):
        actor_id = actor(request)
        _query(request, set())
        with database.transaction(snapshot=True) as conn:
            _read_access(conn, actor_id, course_id)
            row = conn.execute('SELECT * FROM course WHERE id=%s', (course_id,)).fetchone()
            if not row:
                raise Fault(404, 'NOT_FOUND')
            return _course(row)

    @router.patch('/courses/{course_id}')
    async def edit_course(course_id: str, request: Request):
        actor_id = actor(request)
        raw_if_match, expected, key, body = await write(request, CoursePatch)
        with database.transaction() as conn:
            def authorize(tx):
                acl.owner(tx, actor_id, course_id)

            def operation(tx):
                row = tx.execute('SELECT * FROM course WHERE id=%s FOR UPDATE', (course_id,)).fetchone()
                if not row:
                    raise Fault(404, 'NOT_FOUND')
                _lock_version(row, expected)
                updated = tx.execute('''UPDATE course SET title=%s,version=version+1,updated_at=now()
                    WHERE id=%s RETURNING *''', (body['title'], course_id)).fetchone()
                return 200, _course(updated)

            status, result, replayed = execute_once(
                conn, actor=actor_id, scope='course:' + course_id, key=key,
                method='PATCH', path=request.url.path, if_match=raw_if_match,
                body=body, authorize=authorize, operation=operation)
        response = JSONResponse(result, status_code=status)
        if replayed:
            response.headers['Idempotency-Replayed'] = 'true'
        return response

    @router.get('/courses/{course_id}/lessons')
    def list_lessons(course_id: str, request: Request):
        actor_id = actor(request)
        values = _query(request, {'limit', 'cursor'})
        limit = _integer_query(values, 'limit', 20, 100)
        cursor = values.get('cursor')
        after = _decode_cursor(cursor, 'lessons', course_id) if cursor is not None else None
        with database.transaction(snapshot=True) as conn:
            _read_access(conn, actor_id, course_id)
            rows = conn.execute('''SELECT * FROM lesson WHERE course_id=%s
                AND (%s::text IS NULL OR id>%s) ORDER BY id LIMIT %s''',
                (course_id, after, after, limit + 1)).fetchall()
            return _page(rows, limit, 'lessons', course_id, _lesson)

    @router.post('/courses/{course_id}/lessons')
    async def create_lesson(course_id: str, request: Request):
        actor_id = actor(request)
        raw_if_match, expected, key, body = await write(request, LessonWrite)
        with database.transaction() as conn:
            def authorize(tx):
                acl.owner(tx, actor_id, course_id)

            def operation(tx):
                parent = tx.execute('SELECT * FROM course WHERE id=%s FOR UPDATE', (course_id,)).fetchone()
                if not parent:
                    raise Fault(404, 'NOT_FOUND')
                _lock_version(parent, expected)
                tx.execute('UPDATE course SET version=version+1,updated_at=now() WHERE id=%s', (course_id,))
                row = tx.execute('''INSERT INTO lesson(id,course_id,title,planned_minutes)
                    VALUES (%s,%s,%s,%s) RETURNING *''',
                    (str(uuid4()), course_id, body['title'], body['planned_minutes'])).fetchone()
                return 201, _lesson(row)

            status, result, replayed = execute_once(
                conn, actor=actor_id, scope='course:' + course_id, key=key,
                method='POST', path=request.url.path, if_match=raw_if_match,
                body=body, authorize=authorize, operation=operation)
        response = JSONResponse(result, status_code=status)
        if replayed:
            response.headers['Idempotency-Replayed'] = 'true'
        return response

    @router.get('/lessons/{lesson_id}')
    def get_lesson(lesson_id: str, request: Request):
        actor_id = actor(request)
        _query(request, set())
        with database.transaction(snapshot=True) as conn:
            scoped = _lesson_row(conn, lesson_id)
            _read_access(conn, actor_id, scoped['course_id'])
            row = conn.execute('SELECT * FROM lesson WHERE id=%s', (lesson_id,)).fetchone()
            return _lesson(row)

    @router.patch('/lessons/{lesson_id}')
    async def edit_lesson(lesson_id: str, request: Request):
        actor_id = actor(request)
        raw_if_match, expected, key, body = await write(request, LessonPatch)
        with database.transaction() as conn:
            scoped = _lesson_row(conn, lesson_id)

            def authorize(tx):
                acl.owner(tx, actor_id, scoped['course_id'])

            def operation(tx):
                row = tx.execute('SELECT * FROM lesson WHERE id=%s FOR UPDATE', (lesson_id,)).fetchone()
                if not row:
                    raise Fault(404, 'NOT_FOUND')
                _lock_version(row, expected)
                title = body.get('title', row['title'])
                minutes = body.get('planned_minutes', row['planned_minutes'])
                updated = tx.execute('''UPDATE lesson SET title=%s,planned_minutes=%s,
                    version=version+1,updated_at=now() WHERE id=%s RETURNING *''',
                    (title, minutes, lesson_id)).fetchone()
                return 200, _lesson(updated)

            status, result, replayed = execute_once(
                conn, actor=actor_id, scope='lesson:' + lesson_id, key=key,
                method='PATCH', path=request.url.path, if_match=raw_if_match,
                body=body, authorize=authorize, operation=operation)
        response = JSONResponse(result, status_code=status)
        if replayed:
            response.headers['Idempotency-Replayed'] = 'true'
        return response

    @router.get('/lessons/{lesson_id}/quizzes')
    def list_quizzes(lesson_id: str, request: Request):
        actor_id = actor(request)
        values = _query(request, {'limit', 'cursor'})
        limit = _integer_query(values, 'limit', 20, 100)
        cursor = values.get('cursor')
        after = _decode_cursor(cursor, 'quizzes', lesson_id) if cursor is not None else None
        with database.transaction(snapshot=True) as conn:
            scoped = _lesson_row(conn, lesson_id)
            _read_access(conn, actor_id, scoped['course_id'], owner=True)
            rows = conn.execute('''SELECT q.id AS quiz_id,q.lesson_id,v.version,v.title,
                v.instruction,v.content,v.code,v.steps,v.created_at,v.updated_at
                FROM quiz q JOIN quiz_version v ON v.quiz_id=q.id AND v.version=q.current_version
                WHERE q.lesson_id=%s AND (%s::text IS NULL OR q.id>%s)
                ORDER BY q.id LIMIT %s''', (lesson_id, after, after, limit + 1)).fetchall()
            items = []
            for row in rows[:limit]:
                pages = conn.execute('''SELECT ppt_page_id FROM quiz_page
                    WHERE quiz_id=%s AND quiz_version=%s ORDER BY ppt_page_id''',
                    (row['quiz_id'], row['version'])).fetchall()
                items.append(_quiz(row, [page['ppt_page_id'] for page in pages]))
            return {'items': items, 'next_cursor': (
                _encode_cursor('quizzes', lesson_id, items[-1]['id']) if len(rows) > limit else None)}

    @router.post('/lessons/{lesson_id}/quizzes')
    async def create_quiz(lesson_id: str, request: Request):
        actor_id = actor(request)
        raw_if_match, expected, key, body = await write(request, QuizWrite)
        with database.transaction() as conn:
            scoped = _lesson_row(conn, lesson_id)

            def authorize(tx):
                acl.owner(tx, actor_id, scoped['course_id'])

            def operation(tx):
                parent = tx.execute('SELECT * FROM lesson WHERE id=%s FOR UPDATE', (lesson_id,)).fetchone()
                if not parent:
                    raise Fault(404, 'NOT_FOUND')
                _lock_version(parent, expected)
                page_ids = _validate_quiz_content(tx, lesson_id, body)
                quiz_id = str(uuid4())
                tx.execute('INSERT INTO quiz(id,lesson_id,current_version) VALUES (%s,%s,1)',
                           (quiz_id, lesson_id))
                tx.execute('''INSERT INTO quiz_version
                    (quiz_id,lesson_id,version,title,instruction,content,code,steps)
                    VALUES (%s,%s,1,%s,%s,%s,%s,%s)''',
                    (quiz_id, lesson_id, body['title'], body['instruction'], body['content'],
                     body['code'], Jsonb(body['steps'])))
                for page_id in page_ids:
                    tx.execute('''INSERT INTO quiz_page(quiz_id,quiz_version,ppt_page_id)
                        VALUES (%s,1,%s)''', (quiz_id, page_id))
                tx.execute('UPDATE lesson SET version=version+1,updated_at=now() WHERE id=%s', (lesson_id,))
                return 201, _quiz_version(tx, quiz_id, 1)

            status, result, replayed = execute_once(
                conn, actor=actor_id, scope='lesson:' + lesson_id, key=key,
                method='POST', path=request.url.path, if_match=raw_if_match,
                body=body, authorize=authorize, operation=operation)
        response = JSONResponse(result, status_code=status)
        if replayed:
            response.headers['Idempotency-Replayed'] = 'true'
        return response

    @router.get('/quizzes/{quiz_id}')
    def get_quiz(quiz_id: str, request: Request):
        actor_id = actor(request)
        values = _query(request, {'version'})
        version = _integer_query(values, 'version', maximum=MAX_SAFE_INTEGER)
        with database.transaction(snapshot=True) as conn:
            scoped = _quiz_row(conn, quiz_id)
            _read_access(conn, actor_id, scoped['course_id'], owner=True)
            return _quiz_version(conn, quiz_id, version or scoped['current_version'])

    @router.patch('/quizzes/{quiz_id}')
    async def edit_quiz(quiz_id: str, request: Request):
        actor_id = actor(request)
        raw_if_match, expected, key, body = await write(request, QuizPatch)
        with database.transaction() as conn:
            scoped = _quiz_row(conn, quiz_id)

            def authorize(tx):
                acl.owner(tx, actor_id, scoped['course_id'])

            def operation(tx):
                current = _quiz_row(tx, quiz_id, lock=True)
                if current['current_version'] != expected:
                    raise Fault(409, 'VERSION_CONFLICT', {'current_version': current['current_version']})
                if expected >= MAX_SAFE_INTEGER:
                    raise Fault(409, 'INVALID_STATE')
                previous = _quiz_version(tx, quiz_id, expected)
                merged = {key: body.get(key, previous[key]) for key in
                          ('title', 'instruction', 'content', 'code', 'steps', 'ppt_page_ids')}
                page_ids = _validate_quiz_content(tx, current['lesson_id'], merged)
                version = expected + 1
                tx.execute('''INSERT INTO quiz_version
                    (quiz_id,lesson_id,version,title,instruction,content,code,steps)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s)''',
                    (quiz_id, current['lesson_id'], version, merged['title'], merged['instruction'],
                     merged['content'], merged['code'], Jsonb(merged['steps'])))
                for page_id in page_ids:
                    tx.execute('''INSERT INTO quiz_page(quiz_id,quiz_version,ppt_page_id)
                        VALUES (%s,%s,%s)''', (quiz_id, version, page_id))
                tx.execute('UPDATE quiz SET current_version=%s WHERE id=%s', (version, quiz_id))
                return 200, _quiz_version(tx, quiz_id, version)

            status, result, replayed = execute_once(
                conn, actor=actor_id, scope='quiz:' + quiz_id, key=key,
                method='PATCH', path=request.url.path, if_match=raw_if_match,
                body=body, authorize=authorize, operation=operation)
        response = JSONResponse(result, status_code=status)
        if replayed:
            response.headers['Idempotency-Replayed'] = 'true'
        return response

    return router

"""Term versions and professional-explanation review from OpenAPI v1.

Read-only ACL queries deliberately take no row locks. Writes use the shared ACL
before execute_once, then lock the parent course or current term in that order.
Only professional explanation review is implemented here; sign-resource and
comprehensibility review, merge, and media writes remain separate operations.
"""
import base64
import binascii
from datetime import timezone
import json
import re
from uuid import uuid4

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
import psycopg
from psycopg.types.json import Jsonb
from pydantic import ValidationError

from app.core import acl
from app.core.errors import Fault
from app.core.transactions import execute_once
from .models import MAX_SAFE_INTEGER, Review, TermPatch, TermWrite


IF_MATCH = re.compile(r'^"([0-9]+)"$')
INTEGER = re.compile(r'^[0-9]+$')
DEFAULT_SIGN_RESOURCE = {
    'status': 'missing',
    'resource_id': None,
    'resource_version': None,
    'review': 'pending',
}


def _timestamp(value):
    return value.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')


def _sign_resource(value):
    # Older fictional rows used {}. Never expose a non-contract partial object.
    result = dict(DEFAULT_SIGN_RESOURCE)
    if isinstance(value, dict):
        for key in result:
            if key in value:
                result[key] = value[key]
    return result


def _source(row):
    return {key: row[key] for key in ('ppt_page_id', 'deck_version', 'region_id', 'quote')}


def _term(row, sources):
    result = {
        'id': row['term_id'],
        'version': row['version'],
        'created_at': _timestamp(row['created_at']),
        'updated_at': _timestamp(row['updated_at']),
        'course_id': row['course_id'],
        'name': row['name'],
        'english': row['english'],
        'code': row['code'],
        'aliases': row['aliases'],
        'explanation': row['explanation'],
        'sources': sources,
        'explanation_review': row['explanation_review'],
        'inclusion': row['inclusion'],
        'sign_resource': _sign_resource(row['sign_resource']),
        'created_by': row['created_by'],
        'reviewed_by': row['reviewed_by'],
        'reviewed_at': _timestamp(row['reviewed_at']) if row['reviewed_at'] else None,
    }
    if row['merged_into_id'] is not None:
        result['merged_into_id'] = row['merged_into_id']
    return result


def _read_access(conn, actor, course_id):
    row = conn.execute('''SELECT m.role,c.owner_teacher_id
        FROM course_member m JOIN user_mapping u ON u.id=m.user_id
        JOIN course c ON c.id=m.course_id
        WHERE m.user_id=%s AND m.course_id=%s AND m.revoked_at IS NULL
        AND u.disabled_at IS NULL''', (actor, course_id)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    if row['role'] != 'teacher' or row['owner_teacher_id'] != actor:
        raise Fault(403, 'FORBIDDEN')


def _term_scope(conn, term_id, *, lock=False):
    suffix = ' FOR UPDATE OF t' if lock else ''
    row = conn.execute('''SELECT t.id,t.course_id,t.current_version
        FROM term t WHERE t.id=%s''' + suffix, (term_id,)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    return row


def _version_row(conn, term_id, version):
    row = conn.execute('SELECT * FROM term_version WHERE term_id=%s AND version=%s',
                       (term_id, version)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    return row


def _stored_sources(conn, term_id, version):
    return [_source(row) for row in conn.execute('''SELECT ppt_page_id,deck_version,region_id,quote
        FROM term_source WHERE term_id=%s AND term_version=%s
        ORDER BY ppt_page_id,region_id''', (term_id, version)).fetchall()]


def _term_version(conn, term_id, version):
    return _term(_version_row(conn, term_id, version), _stored_sources(conn, term_id, version))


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


def _encode_cursor(course_id, after):
    raw = json.dumps({'v': 1, 'kind': 'terms', 'course_id': course_id, 'after': after},
                     ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip('=')


def _decode_cursor(raw, course_id):
    if not raw:
        raise Fault(400, 'BAD_REQUEST')
    try:
        decoded = base64.b64decode(raw + '=' * (-len(raw) % 4), altchars=b'-_', validate=True)
        value = json.loads(decoded)
    except (ValueError, UnicodeDecodeError, binascii.Error, json.JSONDecodeError):
        raise Fault(400, 'BAD_REQUEST')
    if (not isinstance(value, dict) or set(value) != {'v', 'kind', 'course_id', 'after'} or
            type(value['v']) is not int or value['v'] != 1 or value['kind'] != 'terms' or
            value['course_id'] != course_id or not isinstance(value['after'], str) or
            not value['after']):
        raise Fault(400, 'BAD_REQUEST')
    return value['after']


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
    # Presence only: production session-bound CSRF remains an integration task.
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
    if expected > MAX_SAFE_INTEGER:
        raise Fault(400, 'BAD_REQUEST')
    return raw, expected, key


def _check_version(current, expected):
    if current != expected:
        raise Fault(409, 'VERSION_CONFLICT', {'current_version': current})
    if expected >= MAX_SAFE_INTEGER:
        raise Fault(409, 'INVALID_STATE')


def _validate_sources(conn, course_id, sources):
    identities = [(source['ppt_page_id'], source['region_id']) for source in sources]
    if len(identities) != len(set(identities)):
        raise Fault(422, 'VALIDATION_ERROR', {'field': 'sources', 'reason': 'duplicate_source'})
    for source in sources:
        row = conn.execute('''SELECT p.deck_version,l.course_id,r.text
            FROM ppt_page p JOIN lesson l ON l.id=p.lesson_id
            JOIN page_region r ON r.ppt_page_id=p.id AND r.id=%s
            JOIN deck_version d ON (d.lesson_id,d.deck_id,d.deck_version)=
                (p.lesson_id,p.deck_id,p.deck_version)
            WHERE p.id=%s''', (source['region_id'], source['ppt_page_id'])).fetchone()
        if (not row or row['course_id'] != course_id or
                row['deck_version'] != source['deck_version']):
            raise Fault(422, 'INVALID_REFERENCE', {'field': 'sources'})
        if not source['quote'].strip() or source['quote'] not in row['text']:
            raise Fault(422, 'VALIDATION_ERROR', {'field': 'sources', 'reason': 'invalid_quote'})
    return sorted((dict(source) for source in sources),
                  key=lambda source: (source['ppt_page_id'], source['region_id']))


def _insert_sources(conn, term_id, version, sources):
    for source in sources:
        conn.execute('''INSERT INTO term_source
            (term_id,term_version,ppt_page_id,region_id,deck_version,quote)
            VALUES (%s,%s,%s,%s,%s,%s)''',
            (term_id, version, source['ppt_page_id'], source['region_id'],
             source['deck_version'], source['quote']))


def _insert_review_audit(conn, term_id, version, actor, decision):
    conn.execute('''INSERT INTO term_review_audit
        (id,term_id,term_version,actor_id,kind,decision)
        VALUES (%s,%s,%s,%s,'professional',%s)''',
        (str(uuid4()), term_id, version, actor, decision))


def _reject_merged(row):
    if row['inclusion'] == 'merged':
        raise Fault(409, 'INVALID_STATE', {
            'reason': 'merged_term_requires_separate_merge_task'})


def _response(status, result, replayed):
    return JSONResponse(result, status_code=status,
                        headers={'Idempotency-Replayed': 'true'} if replayed else {})


def create_router(database, identity):
    """Build exactly the five term operations assigned to task 050B."""
    router = APIRouter(prefix='/api/classroom/v1')

    def actor(request):
        return identity.authenticate(request.headers)

    async def write(request, model):
        if request.url.query:
            raise Fault(400, 'BAD_REQUEST')
        raw_if_match, expected, key = _write_headers(request)
        body = await _body(request, model)
        return raw_if_match, expected, key, body

    @router.get('/courses/{course_id}/terms')
    def list_terms(course_id: str, request: Request):
        actor_id = actor(request)
        values = _query(request, {'limit', 'cursor'})
        limit = _integer_query(values, 'limit', 20, 100)
        cursor = values.get('cursor')
        after = _decode_cursor(cursor, course_id) if cursor is not None else None
        try:
            with database.transaction(snapshot=True) as conn:
                _read_access(conn, actor_id, course_id)
                rows = conn.execute('''SELECT v.* FROM term t
                    JOIN term_version v ON v.term_id=t.id AND v.version=t.current_version
                    WHERE t.course_id=%s AND (%s::text IS NULL OR t.id>%s)
                    ORDER BY t.id LIMIT %s''',
                    (course_id, after, after, limit + 1)).fetchall()
                items = [_term(row, _stored_sources(conn, row['term_id'], row['version']))
                         for row in rows[:limit]]
                return {'items': items, 'next_cursor': (
                    _encode_cursor(course_id, items[-1]['id']) if len(rows) > limit else None)}
        except psycopg.OperationalError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    @router.post('/courses/{course_id}/terms')
    async def create_term(course_id: str, request: Request):
        actor_id = actor(request)
        raw_if_match, expected, key, body = await write(request, TermWrite)
        try:
            with database.transaction() as conn:
                def authorize(tx):
                    acl.owner(tx, actor_id, course_id)

                def operation(tx):
                    parent = tx.execute('SELECT * FROM course WHERE id=%s FOR UPDATE',
                                        (course_id,)).fetchone()
                    if not parent:
                        raise Fault(404, 'NOT_FOUND')
                    _check_version(parent['version'], expected)
                    sources = _validate_sources(tx, course_id, body['sources'])
                    term_id = str(uuid4())
                    tx.execute('INSERT INTO term(id,course_id,current_version) VALUES (%s,%s,1)',
                               (term_id, course_id))
                    tx.execute('''INSERT INTO term_version
                        (term_id,course_id,version,name,english,code,aliases,explanation,
                         explanation_review,inclusion,sign_resource,created_by)
                        VALUES (%s,%s,1,%s,%s,%s,%s,%s,'pending','candidate',%s,%s)''',
                        (term_id, course_id, body['name'], body['english'], body['code'],
                         Jsonb(body['aliases']), body['explanation'],
                         Jsonb(DEFAULT_SIGN_RESOURCE), actor_id))
                    _insert_sources(tx, term_id, 1, sources)
                    tx.execute('UPDATE course SET version=version+1,updated_at=now() WHERE id=%s',
                               (course_id,))
                    return 201, _term_version(tx, term_id, 1)

                status, result, replayed = execute_once(
                    conn, actor=actor_id, scope='course:' + course_id, key=key,
                    method='POST', path=request.url.path, if_match=raw_if_match,
                    body=body, authorize=authorize, operation=operation)
            return _response(status, result, replayed)
        except psycopg.OperationalError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    @router.get('/terms/{term_id}')
    def get_term(term_id: str, request: Request):
        actor_id = actor(request)
        values = _query(request, {'version'})
        version = _integer_query(values, 'version', maximum=MAX_SAFE_INTEGER)
        try:
            with database.transaction(snapshot=True) as conn:
                scoped = _term_scope(conn, term_id)
                _read_access(conn, actor_id, scoped['course_id'])
                return _term_version(conn, term_id, version or scoped['current_version'])
        except psycopg.OperationalError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    @router.patch('/terms/{term_id}')
    async def edit_term(term_id: str, request: Request):
        actor_id = actor(request)
        raw_if_match, expected, key, body = await write(request, TermPatch)
        try:
            with database.transaction() as conn:
                scoped = _term_scope(conn, term_id)

                def authorize(tx):
                    acl.owner(tx, actor_id, scoped['course_id'])

                def operation(tx):
                    current = _term_scope(tx, term_id, lock=True)
                    _check_version(current['current_version'], expected)
                    previous = _version_row(tx, term_id, expected)
                    _reject_merged(previous)
                    merged = {field: body.get(field, previous[field]) for field in
                              ('name', 'english', 'code', 'aliases', 'explanation', 'inclusion')}
                    requested_sources = (body['sources'] if 'sources' in body else
                                         _stored_sources(tx, term_id, expected))
                    sources = _validate_sources(tx, current['course_id'], requested_sources)
                    version = expected + 1
                    tx.execute('''INSERT INTO term_version
                        (term_id,course_id,version,name,english,code,aliases,explanation,
                         explanation_review,inclusion,sign_resource,created_by)
                        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,'pending',%s,%s,%s)''',
                        (term_id, current['course_id'], version, merged['name'], merged['english'],
                         merged['code'], Jsonb(merged['aliases']), merged['explanation'],
                         merged['inclusion'], Jsonb(previous['sign_resource']), actor_id))
                    _insert_sources(tx, term_id, version, sources)
                    tx.execute('UPDATE term SET current_version=%s WHERE id=%s', (version, term_id))
                    return 200, _term_version(tx, term_id, version)

                status, result, replayed = execute_once(
                    conn, actor=actor_id, scope='term:' + term_id, key=key,
                    method='PATCH', path=request.url.path, if_match=raw_if_match,
                    body=body, authorize=authorize, operation=operation)
            return _response(status, result, replayed)
        except psycopg.OperationalError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    @router.post('/terms/{term_id}/review')
    async def review_term(term_id: str, request: Request):
        actor_id = actor(request)
        raw_if_match, expected, key, body = await write(request, Review)
        try:
            with database.transaction() as conn:
                scoped = _term_scope(conn, term_id)

                def authorize(tx):
                    # PM-approved first slice: only the valid owner teacher.
                    acl.owner(tx, actor_id, scoped['course_id'])

                def operation(tx):
                    current = _term_scope(tx, term_id, lock=True)
                    _check_version(current['current_version'], expected)
                    previous = _version_row(tx, term_id, expected)
                    _reject_merged(previous)
                    sources = _stored_sources(tx, term_id, expected)
                    if body['decision'] == 'confirmed':
                        if not previous['explanation'].strip():
                            raise Fault(422, 'VALIDATION_ERROR', {
                                'field': 'explanation', 'reason': 'confirmation_requires_explanation'})
                        if not sources:
                            raise Fault(422, 'VALIDATION_ERROR', {
                                'field': 'sources', 'reason': 'confirmation_requires_source'})
                    sources = _validate_sources(tx, current['course_id'], sources)
                    version = expected + 1
                    tx.execute('''INSERT INTO term_version
                        (term_id,course_id,version,name,english,code,aliases,explanation,
                         explanation_review,inclusion,sign_resource,created_by,reviewed_by,reviewed_at)
                        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,now())''',
                        (term_id, current['course_id'], version, previous['name'], previous['english'],
                         previous['code'], Jsonb(previous['aliases']), previous['explanation'],
                         body['decision'], previous['inclusion'], Jsonb(previous['sign_resource']),
                         actor_id, actor_id))
                    _insert_sources(tx, term_id, version, sources)
                    tx.execute('UPDATE term SET current_version=%s WHERE id=%s', (version, term_id))
                    _insert_review_audit(tx, term_id, version, actor_id, body['decision'])
                    return 200, _term_version(tx, term_id, version)

                status, result, replayed = execute_once(
                    conn, actor=actor_id, scope='term:' + term_id, key=key,
                    method='POST', path=request.url.path, if_match=raw_if_match,
                    body=body, authorize=authorize, operation=operation)
            return _response(status, result, replayed)
        except psycopg.OperationalError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    return router

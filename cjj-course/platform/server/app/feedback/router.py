"""Composable feedback REST surface. ProductionIdentity remains fail-closed."""
import base64
import binascii
import json
import re

import psycopg
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from app.core.errors import Fault
from app.core.transactions import execute_once

from . import service
from .contracts import MAX_INTEGER, entity, validate


def _query(request, allowed):
    values = request.query_params
    if any(key not in allowed or len(values.getlist(key)) != 1 for key in values.keys()):
        raise Fault(400, 'BAD_REQUEST')
    return values


def _encode_cursor(binding, row):
    raw = json.dumps({'v': 1, 'filter': binding, 'after': [row['id'], row['version']]},
                     ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip('=')


def _decode_cursor(raw, binding):
    service.require(raw, 400, 'BAD_REQUEST')
    try:
        decoded = base64.b64decode(raw + '=' * (-len(raw) % 4), altchars=b'-_', validate=True)
        value = json.loads(decoded)
    except (ValueError, UnicodeError, binascii.Error, json.JSONDecodeError):
        raise Fault(400, 'BAD_REQUEST')
    valid = (isinstance(value, dict) and set(value) == {'v', 'filter', 'after'} and
             type(value['v']) is int and value['v'] == 1 and value['filter'] == binding and
             isinstance(value['after'], list) and len(value['after']) == 2 and
             isinstance(value['after'][0], str) and bool(value['after'][0]) and
             type(value['after'][1]) is int and 1 <= value['after'][1] <= MAX_INTEGER)
    service.require(valid, 400, 'BAD_REQUEST')
    return value['after']


def _list(conn, request, classroom_id, membership, actor):
    values = _query(request, {'limit', 'cursor'})
    raw_limit = values.get('limit', '20')
    service.require(re.fullmatch(r'[0-9]+', raw_limit) is not None, 400, 'BAD_REQUEST')
    limit = int(raw_limit)
    service.require(1 <= limit <= 100, 400, 'BAD_REQUEST')
    owner = service.is_owner(membership, actor)
    binding = {'classroom_id': classroom_id, 'actor': actor,
               'audience': 'owner' if owner else 'self'}
    after = _decode_cursor(values['cursor'], binding) if 'cursor' in values else None
    where, args = 'classroom_id=%s', [classroom_id]
    if not owner:
        where += ' AND author_id=%s'
        args.append(actor)
    if after is not None:
        where += ' AND (id,version) > (%s,%s)'
        args.extend(after)
    rows = conn.execute('SELECT * FROM feedback WHERE ' + where +
                        ' ORDER BY id,version LIMIT %s', (*args, limit + 1)).fetchall()
    items = [entity(row) for row in rows[:limit]]
    cursor = _encode_cursor(binding, rows[limit - 1]) if len(rows) > limit else None
    return validate('FeedbackList', {'items': items, 'next_cursor': cursor})


async def _write_request(request, schema):
    actor = request.state.feedback_actor
    key, original = request.headers.get('idempotency-key'), request.headers.get('if-match')
    service.require(key and original is not None and request.headers.get('x-csrf-token'),
                    428, 'PRECONDITION_REQUIRED')
    service.require(re.fullmatch(r'"(0|[1-9][0-9]*)"', original) is not None,
                    400, 'BAD_REQUEST')
    expected = int(original[1:-1])
    service.require(expected <= MAX_INTEGER, 400, 'BAD_REQUEST')
    service.require(not request.query_params, 400, 'BAD_REQUEST')
    content_type = request.headers.get('content-type', '').split(';', 1)[0].strip().lower()
    service.require(content_type == 'application/json', 415, 'UNSUPPORTED_MEDIA_TYPE')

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
        body = json.loads(await request.body(), object_pairs_hook=pairs, parse_constant=constant)
    except (ValueError, UnicodeError, json.JSONDecodeError):
        raise Fault(400, 'BAD_REQUEST')
    validate(schema, body)
    return actor, key, original, expected, body


def create_router(database, identity):
    router = APIRouter(prefix='/api/classroom/v1')

    @router.get('/classrooms/{id}/feedback')
    def list_feedback(id: str, request: Request):
        actor = identity.authenticate(request.headers)
        try:
            with database.transaction(snapshot=True) as conn:
                room_row = service.room(conn, id)
                membership = service.read_membership(conn, actor, room_row)
                return _list(conn, request, id, membership, actor)
        except psycopg.OperationalError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    @router.post('/classrooms/{id}/feedback')
    async def create_feedback(id: str, request: Request):
        request.state.feedback_actor = identity.authenticate(request.headers)
        actor, key, original, expected, body = await _write_request(request, 'FeedbackWrite')
        try:
            with database.transaction() as conn:
                status, result, replay = execute_once(
                    conn, actor=actor, scope=id, key=key, method=request.method,
                    path=request.url.path, if_match=original, body=body,
                    authorize=lambda tx: service.authorize_member(tx, actor, id),
                    operation=lambda tx: service.create(tx, actor, id, body, expected))
            return JSONResponse(result, status_code=status,
                                headers={'Idempotency-Replayed': 'true'} if replay else {})
        except psycopg.OperationalError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    @router.get('/feedback/{id}')
    def get_feedback(id: str, request: Request):
        actor = identity.authenticate(request.headers)
        service.require(not request.query_params, 400, 'BAD_REQUEST')
        try:
            with database.transaction(snapshot=True) as conn:
                return service.read_feedback(conn, actor, id)
        except psycopg.OperationalError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    @router.patch('/feedback/{id}')
    async def resolve_feedback(id: str, request: Request):
        request.state.feedback_actor = identity.authenticate(request.headers)
        actor, key, original, expected, body = await _write_request(request, 'Resolve')
        try:
            with database.transaction() as conn:
                classroom_id = service.feedback_scope(conn, id)
                status, result, replay = execute_once(
                    conn, actor=actor, scope=classroom_id, key=key, method=request.method,
                    path=request.url.path, if_match=original, body=body,
                    authorize=lambda tx: service.authorize_owner(tx, actor, classroom_id),
                    operation=lambda tx: service.resolve(
                        tx, actor, classroom_id, id, body, expected))
            return JSONResponse(result, status_code=status,
                                headers={'Idempotency-Replayed': 'true'} if replay else {})
        except psycopg.OperationalError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')

    return router

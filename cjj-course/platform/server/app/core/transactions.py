"""Composable primitives, not business endpoints. Caller owns one DB transaction."""
import hashlib
import json
from pathlib import Path
from datetime import datetime, timezone
from uuid import uuid4
from psycopg.types.json import Jsonb
from jsonschema import Draft202012Validator, FormatChecker
from .errors import Fault

EVENTS = Draft202012Validator(json.loads((Path(__file__).resolve().parents[3] /
    'spec/events-v1.schema.json').read_text(encoding='utf-8-sig')), format_checker=FormatChecker())


def request_fingerprint(*parts):
    original = json.dumps(parts, sort_keys=True, ensure_ascii=False,
                          separators=(',', ':'), allow_nan=False)
    return hashlib.sha256(original.encode()).hexdigest()


def lock_idempotency_key(conn, *parts):
    lock = hashlib.sha256(json.dumps(parts, separators=(',', ':')).encode()).digest()[:8]
    conn.execute('SELECT pg_advisory_xact_lock(%s)', (int.from_bytes(lock, 'big', signed=True),))


def execute_once(conn, *, actor, scope, key, method, path, if_match, body, authorize, operation):
    # Always reauthorize before even reading a stored sensitive response.
    authorize(conn)
    fingerprint = request_fingerprint(method.upper(), path, body, if_match)
    lock_idempotency_key(conn, actor, scope, key)
    old = conn.execute('SELECT * FROM idempotency_record WHERE actor_id=%s AND scope=%s AND key=%s',
                       (actor, scope, key)).fetchone()
    if old:
        if old['fingerprint'] != fingerprint:
            raise Fault(409, 'IDEMPOTENCY_CONFLICT')
        return old['response_status'], old['response_body'], True
    status, result = operation(conn)
    conn.execute('''INSERT INTO idempotency_record
        (actor_id,scope,key,method,path,original_if_match,fingerprint,response_status,response_body)
        VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s)''',
        (actor, scope, key, method.upper(), path, if_match, fingerprint, status, Jsonb(result)))
    return status, result, False


def lock_classroom(conn, classroom_id, expected_version=None):
    row = conn.execute('SELECT * FROM classroom WHERE id=%s FOR UPDATE', (classroom_id,)).fetchone()
    if not row:
        raise Fault(404, 'NOT_FOUND')
    if expected_version is not None and expected_version != row['version']:
        raise Fault(409, 'VERSION_CONFLICT')
    return row


def append_event(conn, classroom_id, kind, payload):
    row = lock_classroom(conn, classroom_id)
    seq = row['last_seq'] + 1
    if seq > 9007199254740991:
        raise Fault(409, 'INVALID_STATE')
    event_id, occurred_at = str(uuid4()), datetime.now(timezone.utc).isoformat()
    EVENTS.validate({'classroom_id':classroom_id,'seq':seq,'version':seq,'event_id':event_id,
                     'type':kind,'payload':payload,'occurred_at':occurred_at})
    conn.execute('UPDATE classroom SET version=%s,last_seq=%s,updated_at=now() WHERE id=%s',
                 (seq, seq, classroom_id))
    conn.execute('''INSERT INTO classroom_event
        (classroom_id,seq,version,event_id,type,payload,occurred_at) VALUES (%s,%s,%s,%s,%s,%s,%s)''',
        (classroom_id, seq, seq, event_id, kind, Jsonb(payload), occurred_at))
    conn.execute('INSERT INTO outbox(classroom_id,seq) VALUES (%s,%s)', (classroom_id, seq))
    return seq


def current_caption(conn, classroom_id, caption_id, text_version):
    room = lock_classroom(conn, classroom_id)
    if room['status'] != 'live':
        raise Fault(409, 'INVALID_STATE')
    row = conn.execute('SELECT * FROM caption WHERE classroom_id=%s AND id=%s FOR UPDATE',
                       (classroom_id, caption_id)).fetchone()
    if not row:
        raise Fault(422, 'INVALID_REFERENCE')
    if row['current_text_version'] != text_version:
        raise Fault(409, 'STALE_TEXT')
    return row

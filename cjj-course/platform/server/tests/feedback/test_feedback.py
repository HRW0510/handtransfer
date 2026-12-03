"""HTTP contract tests against harness-owned PostgreSQL and runtime-role DML."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import os
import socket
import subprocess
import sys
import threading
import time

import httpx
import pytest

from app.core.config import Settings
from app.core.db import Database
from app.core.transactions import append_event, execute_once as core_execute_once
from app.feedback import create_router
from app.feedback import router as feedback_router
from app.feedback import service
from app.identity.adapters import ProductionIdentity
from app.main import create_app
from conftest import (BASE, FictionalFeedbackIdentity, checked, client, create,
                      get_feedback, headers, list_feedback, resolve, room_state,
                      valid_body)


def test_student_teacher_resolve_detail_audit_and_no_classroom_event(ctx):
    db, cl = ctx
    before = room_state(db)
    created = checked(create(cl, key='main-create'), 'createFeedback', 201)
    assert created['author_id'] == 'student-010c'
    assert created['version'] == 1 and created['status'] == 'open'
    assert created['ppt_page_id'] == 'page-a' and created['caption_text_version'] == 1
    assert created['resolution'] is None and created['resolved_by'] is None
    fid = created['id']
    assert checked(list_feedback(cl), 'listFeedback')['items'] == [created]
    assert checked(get_feedback(cl, fid), 'getFeedback') == created
    resolved = checked(resolve(cl, fid, key='main-resolve'), 'resolveFeedback')
    assert resolved['version'] == 2 and resolved['status'] == 'resolved'
    assert resolved['resolved_by'] == 'teacher-010c'
    assert resolved['resolution'] == 'Recorded for the next lesson.'
    assert checked(get_feedback(cl, fid), 'getFeedback') == resolved
    with db.runtime.transaction(snapshot=True) as conn:
        audit = conn.execute('SELECT * FROM feedback_audit WHERE feedback_id=%s', (fid,)).fetchone()
        assert audit['actor_id'] == 'teacher-010c'
        assert (audit['from_version'], audit['to_version']) == (1, 2)
        assert (audit['old_status'], audit['new_status']) == ('open', 'resolved')
        assert audit['resolution'] == resolved['resolution']
        assert conn.execute("SELECT scope FROM idempotency_record WHERE key='main-resolve'").fetchone()['scope'] == 'room-a'
    assert room_state(db) == before


def test_author_owner_and_non_owner_teacher_visibility(ctx):
    db, cl = ctx
    student = checked(create(cl, key='student'), 'createFeedback', 201)
    peer = checked(create(cl, user='student-peer', key='peer'), 'createFeedback', 201)
    other = checked(create(cl, user='other-teacher', key='other'), 'createFeedback', 201)
    assert {item['id'] for item in checked(list_feedback(cl), 'listFeedback')['items']} == {
        student['id'], peer['id'], other['id']}
    for user, expected in [('student-010c', student), ('student-peer', peer),
                           ('other-teacher', other)]:
        rows = checked(list_feedback(cl, user=user), 'listFeedback')['items']
        assert [item['id'] for item in rows] == [expected['id']]
    checked(get_feedback(cl, student['id'], 'student-010c'), 'getFeedback')
    checked(get_feedback(cl, student['id'], 'other-teacher'), 'getFeedback', 403)
    checked(get_feedback(cl, student['id'], 'student-peer'), 'getFeedback', 403)
    checked(resolve(cl, student['id'], user='other-teacher', key='not-owner'),
            'resolveFeedback', 403)
    checked(resolve(cl, student['id'], user='student-010c', key='not-teacher'),
            'resolveFeedback', 403)
    checked(list_feedback(cl, user='outsider-010c'), 'listFeedback', 404)
    checked(get_feedback(cl, 'missing'), 'getFeedback', 404)
    assert get_feedback(cl, student['id'], 'nobody').status_code == 401
    assert get_feedback(cl, student['id'] + '?x=1').status_code == 400
    with client(db, production=True) as production:
        assert list_feedback(production).status_code == 401
        assert create(production).status_code == 401
        assert get_feedback(production, student['id']).status_code == 401
        assert resolve(production, student['id']).status_code == 401


def test_revocation_and_disable_block_reads_and_sensitive_replays(ctx):
    db, cl = ctx
    created = checked(create(cl, key='revoke-create'), 'createFeedback', 201)
    fid = created['id']
    checked(resolve(cl, fid, key='revoke-resolve'), 'resolveFeedback')
    with db.admin.transaction() as conn:
        conn.execute("UPDATE course_member SET revoked_at=now() WHERE course_id='course-a' AND user_id='student-010c'")
    checked(create(cl, key='revoke-create'), 'createFeedback', 404)
    checked(list_feedback(cl, user='student-010c'), 'listFeedback', 404)
    checked(get_feedback(cl, fid, 'student-010c'), 'getFeedback', 404)
    checked(get_feedback(cl, fid), 'getFeedback')
    with db.admin.transaction() as conn:
        conn.execute("UPDATE user_mapping SET disabled_at=now() WHERE id='teacher-010c'")
    checked(list_feedback(cl), 'listFeedback', 404)
    checked(get_feedback(cl, fid), 'getFeedback', 404)
    checked(resolve(cl, fid, version=2, key='revoke-resolve'), 'resolveFeedback', 404)


@pytest.mark.parametrize('body,cid', [
    (valid_body(caption_id='cap-other'), 'room-a'),
    (valid_body(caption_id='cap'), 'room-c'),
    (valid_body(caption_text_version=99), 'room-a'),
    (valid_body(ppt_page_id='page-b'), 'room-a'),
    (valid_body(), 'room-c'),
    (valid_body(term_id='term-b'), 'room-a'),
    (valid_body(term_version=2), 'room-a'),
    (valid_body(caption_text_version=None), 'room-a'),
    (valid_body(caption_id=None), 'room-a'),
    (valid_body(term_version=None), 'room-a'),
    (valid_body(term_id=None), 'room-a'),
])
def test_invalid_or_cross_classroom_references_roll_back(ctx, body, cid):
    db, cl = ctx
    before = room_state(db, cid)
    checked(create(cl, body=body, cid=cid), 'createFeedback', 422)
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute('SELECT count(*) n FROM feedback').fetchone()['n'] == 0
        assert conn.execute('SELECT count(*) n FROM idempotency_record').fetchone()['n'] == 0
    assert room_state(db, cid) == before


@pytest.mark.parametrize('body', [
    {}, [], valid_body(text=''), valid_body(text='   \n\t'),
    valid_body(text='x' * 1001), valid_body(text=42), valid_body(type='wrong'),
    valid_body(author_id='teacher-010c'), valid_body(resolved_by='teacher-010c'),
    valid_body(caption_text_version=0), valid_body(term_version=True),
])
def test_write_schema_and_text_validation(ctx, body):
    db, cl = ctx
    response = create(cl, body=body)
    checked(response, 'createFeedback', 422)
    assert response.json()['error']['code'] == 'VALIDATION_ERROR'
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute('SELECT count(*) n FROM feedback').fetchone()['n'] == 0


def test_exact_text_limit_and_patch_schema(ctx):
    db, cl = ctx
    created = checked(create(cl, body=valid_body(text='字' * 1000)), 'createFeedback', 201)
    assert len(created['text']) == 1000
    for body in ({'status': 'open', 'resolution': 'no'},
                 {'status': 'resolved'},
                 {'status': 'resolved', 'resolution': 'x', 'resolved_by': 'student-010c'}):
        response = cl.patch(f"{BASE}/feedback/{created['id']}", headers=headers('teacher-010c', 1), json=body)
        checked(response, 'resolveFeedback', 422)
    assert checked(get_feedback(cl, created['id']), 'getFeedback')['version'] == 1


@pytest.mark.parametrize('missing', ['If-Match', 'Idempotency-Key', 'X-CSRF-Token'])
def test_required_write_headers(ctx, missing):
    db, cl = ctx
    request_headers = headers()
    del request_headers[missing]
    response = cl.post(f'{BASE}/classrooms/room-a/feedback', headers=request_headers, json=valid_body())
    checked(response, 'createFeedback', 428)


@pytest.mark.parametrize('value', ['0', '"01"', '"-1"', '"1.0"', '"9007199254740992"'])
def test_if_match_must_be_canonical_safe_version(ctx, value):
    db, cl = ctx
    request_headers = headers() | {'If-Match': value}
    response = cl.post(f'{BASE}/classrooms/room-a/feedback', headers=request_headers, json=valid_body())
    checked(response, 'createFeedback', 400)


def test_json_media_query_and_duplicate_property_validation(ctx):
    db, cl = ctx
    checked(cl.post(f'{BASE}/classrooms/room-a/feedback?x=1', headers=headers(), json=valid_body()),
            'createFeedback', 400)
    checked(cl.post(f'{BASE}/classrooms/room-a/feedback',
                    headers=headers() | {'Content-Type': 'application/json'},
                    content='{"type":"other"'), 'createFeedback', 400)
    duplicate = '{"type":"other","type":"sign_unclear","text":"x"}'
    checked(cl.post(f'{BASE}/classrooms/room-a/feedback',
                    headers=headers() | {'Content-Type': 'application/json'}, content=duplicate),
            'createFeedback', 400)
    checked(cl.post(f'{BASE}/classrooms/room-a/feedback',
                    headers=headers() | {'Content-Type': 'text/plain'}, content='{}'),
            'createFeedback', 415)


def test_replay_precedes_cas_and_patch_replay_returns_original(ctx):
    db, cl = ctx
    created = checked(create(cl, key='original-create'), 'createFeedback', 201)
    with db.admin.transaction() as conn:
        conn.execute("UPDATE classroom SET status='live',started_at=now() WHERE id='room-a'")
        usage = conn.execute("SELECT term_usage FROM classroom WHERE id='room-a'").fetchone()['term_usage']
        append_event(conn, 'room-a', 'classroom_started', {
            'status': 'live', 'started_at': datetime.now(timezone.utc).isoformat(),
            'term_usage': usage})
    replay = create(cl, key='original-create')
    checked(replay, 'createFeedback', 201)
    assert replay.json() == created and replay.headers['idempotency-replayed'] == 'true'
    checked(create(cl, body=valid_body(text='changed'), key='original-create'),
            'createFeedback', 409)
    checked(create(cl, key='original-create', version=1), 'createFeedback', 409)
    checked(create(cl, key='stale-create', version=0), 'createFeedback', 409)
    first = checked(resolve(cl, created['id'], key='resolve-one', resolution='first'),
                    'resolveFeedback')
    second = checked(resolve(cl, created['id'], version=2, key='resolve-two', resolution='second'),
                     'resolveFeedback')
    assert second['version'] == 3
    replayed = resolve(cl, created['id'], key='resolve-one', resolution='first')
    checked(replayed, 'resolveFeedback')
    assert replayed.json() == first and replayed.headers['idempotency-replayed'] == 'true'
    checked(resolve(cl, created['id'], key='resolve-one', resolution='changed'),
            'resolveFeedback', 409)
    checked(resolve(cl, created['id'], key='stale-resolve', resolution='stale'),
            'resolveFeedback', 409)
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute('SELECT count(*) n FROM feedback WHERE classroom_id=%s', ('room-a',)).fetchone()['n'] == 1
        assert conn.execute('SELECT count(*) n FROM feedback_audit WHERE feedback_id=%s',
                            (created['id'],)).fetchone()['n'] == 2


def test_concurrent_resolution_one_success_one_conflict(ctx):
    db, cl = ctx
    created = checked(create(cl), 'createFeedback', 201)
    barrier = threading.Barrier(2)

    def attempt(number):
        with client(db) as other:
            barrier.wait()
            return resolve(other, created['id'], key=f'concurrent-{number}', resolution=str(number))

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(attempt, range(2)))
    assert sorted(response.status_code for response in responses) == [200, 409]
    failure = next(response for response in responses if response.status_code == 409)
    checked(failure, 'resolveFeedback', 409)
    assert failure.json()['error']['code'] == 'VERSION_CONFLICT'
    current = checked(get_feedback(cl, created['id']), 'getFeedback')
    assert current['version'] == 2
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute('SELECT count(*) n FROM feedback_audit WHERE feedback_id=%s',
                            (created['id'],)).fetchone()['n'] == 1


def test_audit_failure_rolls_back_feedback_and_idempotency(ctx, monkeypatch):
    db, cl = ctx
    created = checked(create(cl), 'createFeedback', 201)
    before = room_state(db)
    original = service.append_audit

    def fail(*args):
        raise RuntimeError('injected audit failure')

    monkeypatch.setattr(service, 'append_audit', fail)
    assert resolve(cl, created['id'], key='audit-failure').status_code == 500
    with db.runtime.transaction(snapshot=True) as conn:
        row = conn.execute('SELECT * FROM feedback WHERE id=%s', (created['id'],)).fetchone()
        assert row['version'] == 1 and row['status'] == 'open' and row['resolved_by'] is None
        assert conn.execute('SELECT count(*) n FROM feedback_audit').fetchone()['n'] == 0
        assert not conn.execute("SELECT 1 FROM idempotency_record WHERE key='audit-failure'").fetchone()
    assert room_state(db) == before
    monkeypatch.setattr(service, 'append_audit', original)
    checked(resolve(cl, created['id'], key='audit-failure'), 'resolveFeedback')


def test_idempotency_insert_failure_rolls_back_business_effects(ctx, monkeypatch):
    db, cl = ctx

    class FailIdempotencyInsert:
        def __init__(self, conn):
            self.conn = conn

        def execute(self, query, params=None, **kwargs):
            if 'INSERT INTO idempotency_record' in str(query):
                raise RuntimeError('injected idempotency failure')
            return self.conn.execute(query, params, **kwargs)

        def __getattr__(self, name):
            return getattr(self.conn, name)

    def failing_once(conn, **kwargs):
        return core_execute_once(FailIdempotencyInsert(conn), **kwargs)

    monkeypatch.setattr(feedback_router, 'execute_once', failing_once)
    assert create(cl, key='idempotency-create-failure').status_code == 500
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute('SELECT count(*) n FROM feedback').fetchone()['n'] == 0
        assert conn.execute('SELECT count(*) n FROM idempotency_record').fetchone()['n'] == 0
    monkeypatch.setattr(feedback_router, 'execute_once', core_execute_once)
    created = checked(create(cl, key='create-before-patch-failure'), 'createFeedback', 201)
    monkeypatch.setattr(feedback_router, 'execute_once', failing_once)
    assert resolve(cl, created['id'], key='idempotency-patch-failure').status_code == 500
    with db.runtime.transaction(snapshot=True) as conn:
        row = conn.execute('SELECT * FROM feedback WHERE id=%s', (created['id'],)).fetchone()
        assert row['version'] == 1 and row['status'] == 'open'
        assert conn.execute('SELECT count(*) n FROM feedback_audit').fetchone()['n'] == 0
        assert not conn.execute("SELECT 1 FROM idempotency_record WHERE key='idempotency-patch-failure'").fetchone()


def test_stable_bound_cursor_pagination(ctx):
    db, cl = ctx
    created = [checked(create(cl, body=valid_body(text=f'item-{number}'), key=f'page-{number}'),
                       'createFeedback', 201) for number in range(3)]
    expected = [item['id'] for item in sorted(created, key=lambda item: (item['id'], item['version']))]
    first = checked(list_feedback(cl, query='?limit=2'), 'listFeedback')
    assert [item['id'] for item in first['items']] == expected[:2] and first['next_cursor']
    token = first['next_cursor']
    second = checked(list_feedback(cl, query='?limit=2&cursor=' + token), 'listFeedback')
    assert [item['id'] for item in second['items']] == expected[2:] and second['next_cursor'] is None
    for query in ('?cursor=invalid', '?cursor=', '?limit=0', '?limit=101',
                  '?limit=1.5', '?limit=1&limit=2', '?unknown=1'):
        response = list_feedback(cl, query=query)
        assert response.status_code == 400, (query, response.text)
        checked(response, 'listFeedback', 400)
    checked(list_feedback(cl, cid='room-b', query='?cursor=' + token), 'listFeedback', 400)
    checked(list_feedback(cl, user='student-010c', query='?cursor=' + token), 'listFeedback', 400)


def test_ended_classroom_accepts_feedback_without_new_restrictions(ctx):
    db, cl = ctx
    with db.admin.transaction() as conn:
        conn.execute("UPDATE classroom SET status='ended',started_at=now(),ended_at=now() WHERE id='room-a'")
    before = room_state(db)
    created = checked(create(cl), 'createFeedback', 201)
    checked(resolve(cl, created['id']), 'resolveFeedback')
    assert room_state(db) == before


def test_real_http_process_reconnect_preserves_feedback_and_replays(ctx):
    db, _ = ctx
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    code = '''import os,uvicorn
from app.main import create_app
from app.core.config import Settings
from app.core.db import Database
from app.feedback import create_router
from app.identity.adapters import FictionalDevelopmentIdentity
s=Settings(environment='development',dev_identity=True)
a=create_app(s)
a.include_router(create_router(Database(os.environ['OWNED_070_DSN']),FictionalDevelopmentIdentity(s)))
uvicorn.run(a,host='127.0.0.1',port=int(os.environ['OWNED_070_PORT']),log_level='critical')
'''
    env = dict(os.environ, OWNED_070_DSN=db.runtime.dsn, OWNED_070_PORT=str(port))
    for iteration in range(2):
        process = subprocess.Popen([sys.executable, '-c', code], env=env,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            with httpx.Client(base_url=f'http://127.0.0.1:{port}', timeout=2) as http:
                deadline = time.monotonic() + 15
                while True:
                    try:
                        if http.get('/health').status_code == 200:
                            break
                    except httpx.TransportError:
                        pass
                    assert process.poll() is None and time.monotonic() < deadline
                    time.sleep(.05)
                if iteration == 0:
                    created = checked(create(http, key='tcp-create'), 'createFeedback', 201)
                    resolved = checked(resolve(http, created['id'], key='tcp-resolve'), 'resolveFeedback')
                else:
                    assert checked(get_feedback(http, created['id']), 'getFeedback') == resolved
                    replay = create(http, key='tcp-create')
                    checked(replay, 'createFeedback', 201)
                    assert replay.json() == created and replay.headers['idempotency-replayed'] == 'true'
                    replay = resolve(http, created['id'], key='tcp-resolve')
                    checked(replay, 'resolveFeedback')
                    assert replay.json() == resolved and replay.headers['idempotency-replayed'] == 'true'
        finally:
            process.terminate()
            process.wait(timeout=10)


def test_only_assigned_feedback_routes_are_registered(ctx):
    db, cl = ctx
    app = create_app(Settings(environment='development', dev_identity=True))
    app.include_router(create_router(Database(''), FictionalFeedbackIdentity()))
    actual = {(method, route.path) for route in app.routes if route.path.startswith(BASE)
              for method in route.methods}
    assert actual == {
        ('GET', BASE + '/classrooms/{id}/feedback'),
        ('POST', BASE + '/classrooms/{id}/feedback'),
        ('GET', BASE + '/feedback/{id}'),
        ('PATCH', BASE + '/feedback/{id}'),
    }
    assert cl.post(BASE + '/classrooms/room-a/simulate/feedback', headers=headers(), json={}).status_code == 404
    assert cl.post(BASE + '/mock/reset', headers=headers(), json={}).status_code == 404

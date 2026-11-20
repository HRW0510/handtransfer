from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from app.core.config import Settings
from app.main import create_application
from seed import seed


BASE = '/api/classroom/v1'
INTERNAL = BASE + '/internal/classrooms/{}/captions'
TEACHER = {'X-Development-User': 'teacher-010c', 'X-CSRF-Token': 'development-placeholder'}
STUDENT = {**TEACHER, 'X-Development-User': 'student-010c'}


@pytest.mark.parametrize('environment,identity,flag,enabled', [
    ('production', 'false', None, False),
    ('production', 'false', 'true', False),
    ('development', 'false', 'true', False),
    ('development', 'true', None, False),
    ('development', 'true', 'false', False),
    ('development', 'true', 'true', True),
])
def test_internal_registration(monkeypatch, environment, identity, flag, enabled):
    monkeypatch.setenv('CLASSROOM_ENV', environment)
    monkeypatch.setenv('CLASSROOM_DEV_IDENTITY', identity)
    if flag is None:
        monkeypatch.delenv('CLASSROOM_DEV_CAPTION_INGEST', raising=False)
    else:
        monkeypatch.setenv('CLASSROOM_DEV_CAPTION_INGEST', flag)
    app = create_application()
    routes = [r for r in app.routes if r.path == INTERNAL.format('{id}')]
    assert len(routes) == int(enabled)
    if routes:
        assert routes[0].methods == {'POST'}
    assert all('/internal/' not in path for path in app.openapi()['paths'])
    assert TestClient(app).post(INTERNAL.format('room-a')).status_code == (401 if enabled else 404)


@pytest.fixture
def client(db):
    seed(db)
    app = create_application(Settings(environment='development', dev_identity=True,
                                      database_url=db.runtime.dsn, dev_caption_ingest=True))
    with TestClient(app) as test_client:
        yield test_client


def control(client, action, version):
    response = client.post(f'{BASE}/classrooms/room-a/{action}', json={},
                           headers={**TEACHER, 'If-Match': f'"{version}"', 'Idempotency-Key': str(uuid4())})
    assert response.status_code == 200, response.text


def error(response, status, code):
    assert response.status_code == status, response.text
    assert response.json()['error']['code'] == code


def test_caption_lifecycle_and_order(client, db):
    url = INTERNAL.format('room-a')
    body = {'event_id': str(uuid4()), 'text': '确认字幕'}
    error(client.post(url, json=body, headers=TEACHER), 409, 'INVALID_STATE')
    control(client, 'start', 0)
    error(client.post(url, json=body, headers={'X-Development-User': 'teacher-010c'}), 403, 'CSRF_FAILED')
    error(client.post(url, json=body, headers=STUDENT), 403, 'FORBIDDEN')
    error(client.post(url, json={**body, 'text': ' \t'}, headers=TEACHER), 422, 'VALIDATION_ERROR')
    error(client.post(url, json={**body, 'event_id': 'bad'}, headers=TEACHER), 422, 'VALIDATION_ERROR')
    error(client.post(url, json={**body, 'ppt_page_id': 'page-b'}, headers=TEACHER), 422, 'VALIDATION_ERROR')

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, second = pool.map(lambda _: client.post(url, json=body, headers=TEACHER), range(2))
    assert first.status_code == second.status_code == 201
    assert sum(response.headers.get('Idempotency-Replayed') == 'true' for response in (first, second)) == 1
    caption = first.json()
    assert caption == second.json()
    assert caption['ppt_page_id'] == 'page-a'
    assert caption['version'] == caption['text_version'] == 1
    assert caption['term_refs'] == [] and caption['sign']['status'] == 'text_only'

    error(client.post(url, json={**body, 'text': '改过的正文'}, headers=TEACHER), 409, 'IDEMPOTENCY_CONFLICT')
    error(client.post(INTERNAL.format('room-b'), json=body, headers=TEACHER), 409, 'IDEMPOTENCY_CONFLICT')
    with db.admin.transaction() as conn:
        conn.execute("UPDATE course_member SET role='teacher' WHERE user_id='student-010c' AND course_id='course-a'")
    error(client.post(url, json=body, headers=STUDENT), 403, 'FORBIDDEN')

    distinct = client.post(url, json={**body, 'event_id': str(uuid4())}, headers=TEACHER)
    assert distinct.status_code == 201 and distinct.json()['id'] != caption['id']
    control(client, 'end', 3)
    error(client.post(url, json={**body, 'event_id': str(uuid4())}, headers=TEACHER), 409, 'INVALID_STATE')
    replay = client.post(url, json=body, headers=TEACHER)
    assert replay.status_code == 201 and replay.headers['Idempotency-Replayed'] == 'true'
    assert replay.json() == caption

    base = f'{BASE}/classrooms/room-a'
    items = client.get(base + '/captions', headers=STUDENT).json()['items']
    assert {item['id'] for item in items} == {caption['id'], distinct.json()['id']}
    events = client.get(base + '/events?after_seq=0', headers=STUDENT).json()['events']
    assert [(event['seq'], event['type']) for event in events] == [
        (1, 'classroom_started'), (2, 'caption_appended'), (3, 'caption_appended'), (4, 'classroom_ended')]
    assert [event['payload']['caption'] for event in events[1:3]] == [caption, distinct.json()]
    with db.admin.transaction() as conn:
        conn.execute("UPDATE course_member SET revoked_at=now() WHERE user_id='teacher-010c' AND course_id='course-a'")
    error(client.post(url, json=body, headers=TEACHER), 404, 'NOT_FOUND')


def test_receipt_failure_rolls_back_caption_event_and_outbox(client, db):
    control(client, 'start', 0)
    with db.admin.transaction() as conn:
        conn.execute("""CREATE FUNCTION reject_receipt() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN RAISE EXCEPTION 'forced receipt failure'; END; $$""")
        conn.execute("""CREATE TRIGGER reject_receipt BEFORE INSERT ON adapter_receipt
            FOR EACH ROW EXECUTE FUNCTION reject_receipt()""")
    body = {'event_id': str(uuid4()), 'text': '事务重试'}
    url = INTERNAL.format('room-a')
    error(client.post(url, json=body, headers=TEACHER), 500, 'INTERNAL_ERROR')
    with db.admin.transaction() as conn:
        for table in ('caption', 'caption_revision', 'adapter_receipt'):
            assert conn.execute(f'SELECT count(*) AS n FROM {table}').fetchone()['n'] == 0
        for table in ('classroom_event', 'outbox'):
            assert conn.execute(f'SELECT seq FROM {table}').fetchall() == [{'seq': 1}]
        assert conn.execute("SELECT version,last_seq FROM classroom WHERE id='room-a'").fetchone() == {
            'version': 1, 'last_seq': 1}
        conn.execute('DROP TRIGGER reject_receipt ON adapter_receipt')
    result = client.post(url, json=body, headers=TEACHER)
    assert result.status_code == 201 and 'Idempotency-Replayed' not in result.headers
    with db.admin.transaction(snapshot=True) as conn:
        assert conn.execute('SELECT result FROM adapter_receipt').fetchone()['result'] == result.json()
        assert conn.execute('SELECT seq FROM outbox ORDER BY seq').fetchall() == [{'seq': 1}, {'seq': 2}]

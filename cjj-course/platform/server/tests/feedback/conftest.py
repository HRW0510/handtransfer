"""Feedback-only fixtures; shared harness and seed remain unchanged."""
import json
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker
from psycopg.types.json import Jsonb

from app.core.config import Settings
from app.core.db import Database
from app.core.errors import Fault
from app.core.permissions import HISTORY_TABLES
from app.feedback import create_router
from app.identity.adapters import ProductionIdentity
from app.main import create_app
from seed import seed

# Nested conftest modules share an import name during full-directory collection.
# Keep the root test_database.py import compatible without changing that file.
HISTORY = HISTORY_TABLES
BASE = '/api/classroom/v1'
SPEC = json.loads((Path(__file__).resolve().parents[3] /
                   'spec/openapi-v1.json').read_text(encoding='utf-8-sig'))
OPERATIONS = {operation['operationId']: operation
              for item in SPEC['paths'].values() for operation in item.values()}


class FictionalFeedbackIdentity:
    USERS = frozenset(('teacher-010c', 'student-010c', 'student-peer',
                       'other-teacher', 'outsider-010c'))

    def authenticate(self, headers):
        actor = headers.get('x-development-user')
        if actor not in self.USERS:
            raise Fault(401, 'UNAUTHENTICATED')
        return actor


def client(db, production=False):
    settings = Settings() if production else Settings(environment='development', dev_identity=True)
    app = create_app(settings)
    identity = ProductionIdentity() if production else FictionalFeedbackIdentity()
    app.include_router(create_router(Database(db.runtime.dsn), identity))
    return TestClient(app, raise_server_exceptions=False)


def _resolve(value):
    while '$ref' in value:
        target = SPEC
        for part in value['$ref'][2:].split('/'):
            target = target[part.replace('~1', '/').replace('~0', '~')]
        value = target
    return value


def checked(response, operation, status=200):
    assert response.status_code == status, response.text
    declaration = _resolve(OPERATIONS[operation]['responses'][str(status)])
    schema = dict(declaration['content']['application/json']['schema'])
    schema['components'] = SPEC['components']
    Draft202012Validator(schema, format_checker=FormatChecker()).validate(response.json())
    assert response.headers['cache-control'] == 'no-store'
    if status >= 400:
        assert response.json()['error']['request_id']
    return response.json()


def headers(user='student-010c', version=0, key=None):
    return {'X-Development-User': user, 'If-Match': f'"{version}"',
            'Idempotency-Key': key or str(uuid4()), 'X-CSRF-Token': 'development-placeholder'}


def valid_body(**changes):
    body = {'ppt_page_id': 'page-a', 'caption_id': 'cap', 'caption_text_version': 1,
            'term_id': 'term-a', 'term_version': 1, 'type': 'other',
            'text': 'Please explain this again.'}
    body.update(changes)
    return body


def create(cl, body=None, *, cid='room-a', user='student-010c', version=0, key=None):
    return cl.post(f'{BASE}/classrooms/{cid}/feedback',
                   headers=headers(user, version, key),
                   json=valid_body() if body is None else body)


def resolve(cl, feedback_id, *, user='teacher-010c', version=1, key=None,
            resolution='Recorded for the next lesson.'):
    return cl.patch(f'{BASE}/feedback/{feedback_id}', headers=headers(user, version, key),
                    json={'status': 'resolved', 'resolution': resolution})


def get_feedback(cl, feedback_id, user='teacher-010c'):
    return cl.get(f'{BASE}/feedback/{feedback_id}', headers={'X-Development-User': user})


def list_feedback(cl, cid='room-a', user='teacher-010c', query=''):
    return cl.get(f'{BASE}/classrooms/{cid}/feedback' + query,
                  headers={'X-Development-User': user})


def add_caption(conn, classroom_id, caption_id, version, page_id):
    if version == 1:
        conn.execute('INSERT INTO caption(classroom_id,id,current_text_version,version) VALUES (%s,%s,1,1)',
                     (classroom_id, caption_id))
    else:
        conn.execute('UPDATE caption SET current_text_version=%s,version=%s WHERE classroom_id=%s AND id=%s',
                     (version, version, classroom_id, caption_id))
    sign = {'status': 'pending', 'source_text_version': version,
            'resource_id': None, 'resource_version': None, 'error_code': None}
    conn.execute('''INSERT INTO caption_revision
        (classroom_id,caption_id,text_version,ppt_page_id,text,term_refs,initial_sign,
         entity_version,created_at,updated_at)
        VALUES (%s,%s,%s,%s,%s,'[]',%s,%s,now(),now())''',
        (classroom_id, caption_id, version, page_id, f'Text {version}', Jsonb(sign), version))


def room_state(db, cid='room-a'):
    with db.runtime.transaction(snapshot=True) as conn:
        return conn.execute('''SELECT c.version,c.last_seq,
            (SELECT count(*) FROM classroom_event e WHERE e.classroom_id=c.id) events,
            (SELECT count(*) FROM outbox o WHERE o.classroom_id=c.id) outbox
            FROM classroom c WHERE c.id=%s''', (cid,)).fetchone()


@pytest.fixture
def ctx(db):
    seed(db)
    with db.admin.transaction() as conn:
        for uid in ('student-peer', 'outsider-010c'):
            conn.execute("INSERT INTO user_mapping(id,provider,subject) VALUES (%s,'fictional',%s)",
                         (uid, uid))
        for course_id in ('course-a', 'course-b'):
            conn.execute("INSERT INTO course_member(course_id,user_id,role) VALUES (%s,'student-peer','student')",
                         (course_id,))
        conn.execute('''INSERT INTO ppt_page
            (id,lesson_id,deck_id,deck_version,page_number,text,source_file_id)
            VALUES ('page-a2','lesson-a','deck-a',1,2,'Second page','file-a')''')
        conn.execute("UPDATE classroom SET current_ppt_page_id='page-a2' WHERE id='room-a'")
        add_caption(conn, 'room-a', 'cap', 1, 'page-a')
        add_caption(conn, 'room-a', 'cap', 2, 'page-a2')
        add_caption(conn, 'room-c', 'cap-other', 1, 'page-a')
    with client(db) as http:
        yield db, http

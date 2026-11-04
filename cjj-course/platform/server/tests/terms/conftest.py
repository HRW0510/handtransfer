"""Task-local fixtures; the shared harness and seed are not modified."""
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker

from app.core.config import Settings
from app.core.errors import Fault
from app.core.permissions import HISTORY_TABLES
from app.main import create_app
from app.terms import create_router
from seed import seed


HISTORY = HISTORY_TABLES
API = json.loads((Path(__file__).resolve().parents[3] /
                  'spec/openapi-v1.json').read_text(encoding='utf-8-sig'))
OPERATIONS = {operation['operationId']: operation
              for item in API['paths'].values() for operation in item.values()}


class FictionalTermIdentity:
    USERS = frozenset(('teacher-010c', 'student-010c', 'other-teacher', 'outsider-010c'))

    def authenticate(self, headers):
        actor = headers.get('x-development-user')
        if actor not in self.USERS:
            raise Fault(401, 'UNAUTHENTICATED')
        return actor


def _resolve(value):
    while '$ref' in value:
        target = API
        for part in value['$ref'][2:].split('/'):
            target = target[part.replace('~1', '/').replace('~0', '~')]
        value = target
    return value


@pytest.fixture
def terms_app(db):
    seed(db)
    with db.admin.transaction() as conn:
        conn.execute("""INSERT INTO user_mapping(id,provider,subject)
            VALUES ('outsider-010c','fictional','outsider-010c')""")
    app = create_app(Settings(environment='development', dev_identity=True))
    app.include_router(create_router(db.runtime, FictionalTermIdentity()))
    return app


@pytest.fixture
def client(terms_app):
    with TestClient(terms_app, raise_server_exceptions=False) as instance:
        yield instance


@pytest.fixture
def term_identity():
    return FictionalTermIdentity()


@pytest.fixture
def check_response():
    def check(operation_id, response):
        operation = OPERATIONS[operation_id]
        declared = operation['responses'].get(str(response.status_code))
        if declared is not None:
            declaration = _resolve(declared)
            schema = dict(declaration['content']['application/json']['schema'])
        else:
            # Injected rollback faults deliberately exercise the app's 500 envelope.
            assert response.status_code == 500
            schema = {'$ref': '#/components/schemas/Error'}
        schema['components'] = API['components']
        Draft202012Validator(schema, format_checker=FormatChecker()).validate(response.json())
        if response.status_code != 500:
            assert response.headers['cache-control'] == 'no-store'
        if response.status_code >= 400:
            assert response.json()['error']['request_id']
        return response
    return check

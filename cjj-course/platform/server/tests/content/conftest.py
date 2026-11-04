"""Local fixtures only; shared harness and seed remain unchanged."""
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker

from app.content import create_router
from app.core.errors import Fault
from app.main import create_app
from app.core.config import Settings
from app.core.permissions import HISTORY_TABLES
from seed import seed

# The root test module imports this name from its top-level ``conftest`` module.
# Pytest loads this nested fixture under that same name during full-suite collection.
HISTORY = HISTORY_TABLES


API = json.loads((Path(__file__).resolve().parents[3] / 'spec/openapi-v1.json').read_text(encoding='utf-8-sig'))
OPERATIONS = {operation['operationId']: operation
              for item in API['paths'].values() for operation in item.values()}


class FictionalContentIdentity:
    """Explicit development-only identities; no production authentication claim."""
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
def content_app(db):
    seed(db)
    with db.admin.transaction() as conn:
        conn.execute("INSERT INTO user_mapping(id,provider,subject) VALUES ('outsider-010c','fictional','outsider-010c')")
    app = create_app(Settings(environment='development', dev_identity=True))
    app.include_router(create_router(db.runtime, FictionalContentIdentity()))
    return app


@pytest.fixture
def client(content_app):
    with TestClient(content_app) as instance:
        yield instance


@pytest.fixture
def check_response():
    def check(operation_id, response):
        operation = OPERATIONS[operation_id]
        declaration = _resolve(operation['responses'][str(response.status_code)])
        schema = dict(declaration['content']['application/json']['schema'])
        schema['components'] = API['components']
        Draft202012Validator(schema, format_checker=FormatChecker()).validate(response.json())
        assert response.headers['cache-control'] == 'no-store'
        if response.status_code >= 400:
            assert response.json()['error']['request_id']
        return response
    return check

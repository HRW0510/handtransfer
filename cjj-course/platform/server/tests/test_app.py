import pytest
from fastapi.testclient import TestClient
from app.main import create_app
from app.core.config import Settings
from app.core.errors import Fault
from app.identity.adapters import ProductionIdentity, FictionalDevelopmentIdentity


def test_health_readiness_and_unimplemented_routes():
    with TestClient(create_app(Settings())) as client:
        assert client.get('/health').json() == {'status': 'ok'}
        response = client.get('/readiness')
        assert response.status_code == 503
        assert response.json()['error']['code'] == 'TEMPORARILY_UNAVAILABLE'
        assert response.headers['cache-control'] == 'no-store'
        for path in ('/api/classroom/v1/courses', '/development/identity', '/docs'):
            response = client.get(path)
            assert response.status_code == 404
            assert set(response.json()['error']) == {'code', 'message', 'details', 'request_id'}


@pytest.mark.parametrize('environment', ['test', 'production'])
def test_development_identity_rejected_outside_development(environment):
    with pytest.raises(ValueError):
        Settings(environment=environment, dev_identity=True)


def test_development_identity_requires_both_switches():
    with pytest.raises(ValueError):
        FictionalDevelopmentIdentity(Settings(environment='development'))
    with pytest.raises(Fault):
        ProductionIdentity().authenticate({'x-development-user': 'teacher-010c'})
    with TestClient(create_app(Settings(environment='development', dev_identity=True))) as client:
        assert client.get('/development/identity').status_code == 401
        assert client.get('/development/identity', headers={'X-Development-User': 'arbitrary'}).status_code == 401
        response = client.get('/development/identity', headers={'X-Development-User': 'teacher-010c'})
        assert response.json() == {'actor_id': 'teacher-010c', 'production_auth': False}

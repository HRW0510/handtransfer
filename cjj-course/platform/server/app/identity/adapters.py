from typing import Protocol, Mapping
from app.core.errors import Fault


class IdentityAdapter(Protocol):
    def authenticate(self, headers: Mapping[str, str]) -> str: ...


class ProductionIdentity:
    """Fail-closed integration point; no Cookie/CSRF implementation claimed."""
    def authenticate(self, headers):
        raise Fault(401, 'UNAUTHENTICATED')


class FictionalDevelopmentIdentity:
    USERS = frozenset(('teacher-010c', 'student-010c'))

    def __init__(self, settings):
        if settings.environment != 'development' or not settings.dev_identity:
            raise ValueError('Development identity disabled')

    def authenticate(self, headers):
        actor = headers.get('x-development-user')
        if actor not in self.USERS:
            raise Fault(401, 'UNAUTHENTICATED')
        return actor

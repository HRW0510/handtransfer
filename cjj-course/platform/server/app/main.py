from uuid import uuid4
import re
import psycopg
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException
from app.core.config import Settings
from app.core.db import Database
from app.core.errors import Fault
from app.identity.adapters import FictionalDevelopmentIdentity, ProductionIdentity
from app.classroom import create_router as classroom_router
from app.classroom.caption_ingest import create_router as caption_ingest_router
from app.classroom.contracts import SPEC
from app.content import create_router as content_router
from app.terms import create_router as terms_router
from app.feedback import create_router as feedback_router
from app.pptx.router import create_router as pptx_router


def create_app(settings=None):
    settings = settings or Settings.from_env()
    app = FastAPI(title='Persistent classroom API', docs_url=None, redoc_url=None, openapi_url=None)
    app.state.db = Database(settings.database_url)
    identity = FictionalDevelopmentIdentity(settings) if settings.dev_identity else ProductionIdentity()
    app.state.identity = identity

    @app.middleware('http')
    async def headers(request, call_next):
        request.state.request_id = str(uuid4())
        try:
            response = await call_next(request)
        except Exception:
            response = error(request, 500, 'INTERNAL_ERROR')
        response.headers.setdefault('Cache-Control', 'no-store')
        response.headers['X-Request-ID'] = request.state.request_id
        return response

    def error(request, status, code, details=None):
        return JSONResponse(status_code=status, content={'error': {
            'code': code, 'message': code, 'request_id': request.state.request_id, 'details': details or {}}})

    @app.exception_handler(Fault)
    async def fault(request, exc):
        return error(request, exc.status, exc.code, exc.details)

    @app.exception_handler(psycopg.OperationalError)
    async def unavailable(request, exc):
        return error(request, 503, 'TEMPORARILY_UNAVAILABLE')

    @app.exception_handler(HTTPException)
    async def http_error(request, exc):
        return error(request, exc.status_code, 'NOT_FOUND' if exc.status_code == 404 else 'BAD_REQUEST')

    @app.exception_handler(RequestValidationError)
    async def validation(request, exc):
        return error(request, 422, 'VALIDATION_ERROR')

    @app.exception_handler(Exception)
    async def unexpected(request, exc):
        return error(request, 500, 'INTERNAL_ERROR')

    @app.get('/health')
    def health():
        return {'status': 'ok'}

    @app.get('/readiness')
    def readiness():
        try:
            ready = app.state.db.ready()
        except psycopg.Error:
            ready = False
        if not ready:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE')
        return {'status': 'ready'}

    if settings.environment == 'development' and settings.dev_identity:
        @app.get('/development/identity')
        def development_identity(request: Request):
            return {'actor_id': identity.authenticate(request.headers), 'production_auth': False}
    return app


def create_application(settings=None):
    """Official composition root. create_app remains the composable infrastructure factory."""
    settings = settings or Settings.from_env()
    app = create_app(settings)
    for factory in (classroom_router, content_router, terms_router, feedback_router):
        app.include_router(factory(app.state.db, app.state.identity))
    app.include_router(pptx_router(app.state.db, app.state.identity, settings))
    normalize = lambda path: re.sub(r'\{[^}]+\}', '{}', path)
    approved = {(method.upper(), normalize('/api/classroom/v1' + path)): operation['operationId']
                for path, methods in SPEC['paths'].items() for method, operation in methods.items()}
    for route in app.routes:
        if route.path.startswith('/api/classroom/v1'):
            route.operation_id = approved[(next(iter(route.methods)), normalize(route.path))]
    if settings.environment == 'development' and settings.dev_identity and settings.dev_caption_ingest:
        app.include_router(caption_ingest_router(app.state.db, app.state.identity))
    operations = [(method, route.path) for route in app.routes for method in route.methods]
    if len(operations) != len(set(operations)):
        raise RuntimeError('Duplicate application operation')
    return app

from tempfile import TemporaryFile

from anyio import CancelScope
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from starlette.concurrency import run_in_threadpool

from app.core.errors import Fault
from app.core.http import MAX_SAFE_INTEGER, integer_query, query, write_headers

from . import page_image_package, page_images, service
from .multipart import Multipart, request_headers


def create_router(db, identity, settings):
    router = APIRouter(prefix='/api/classroom/v1')

    @router.post('/lessons/{lesson_id}/ppt-imports')
    async def upload(lesson_id: str, request: Request):
        actor = identity.authenticate(request.headers)
        if not request.headers.get('x-csrf-token', '').strip():
            raise Fault(403, 'CSRF_FAILED')
        headers = write_headers(request)
        key = headers[2]
        if len(key) > 512 or any(not 33 <= ord(char) <= 126 for char in key):
            raise Fault(400, 'BAD_REQUEST')
        query(request, set())
        boundary, length = request_headers(request, settings)
        try:
            stage = await run_in_threadpool(service.prepare, db, actor, lesson_id, settings)
            try:
                metadata = await Multipart(request, boundary, length, settings).receive(stage)
                status, task, replayed = await run_in_threadpool(
                    service.accept, db, actor, lesson_id, request.url.path, headers, metadata, stage)
            finally:
                with CancelScope(shield=True):
                    await run_in_threadpool(stage.close)
        except OSError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE') from None
        return JSONResponse(task, status_code=status, headers={'Idempotency-Replayed': 'true'} if replayed else {})

    @router.get('/ppt-imports/{task_id}')
    def task(task_id: str, request: Request):
        actor = identity.authenticate(request.headers)
        with db.transaction(snapshot=True) as conn:
            return service.get_task(conn, actor, task_id)

    @router.post('/lessons/{id}/ppt-imports/{import_id}/page-images')
    async def publish_images(id: str, import_id: str, request: Request):
        actor = identity.authenticate(request.headers)
        if not request.headers.get('x-csrf-token', '').strip():
            raise Fault(403, 'CSRF_FAILED')
        query(request, set())
        if '\0' in id or '\0' in import_id:
            raise Fault(404, 'NOT_FOUND')
        expected = await run_in_threadpool(page_images.prepare, db, actor, id, import_id)
        try:
            with TemporaryFile() as archive:
                await page_image_package.receive(request, archive, settings)
                digest, images = await run_in_threadpool(page_image_package.unpack, archive, expected)
        except OSError:
            raise Fault(503, 'TEMPORARILY_UNAVAILABLE') from None
        return await run_in_threadpool(page_images.publish, db, actor, id, import_id, expected, digest, images)

    @router.get('/classrooms/{id}/ppt-pages/{page_id}/image')
    def image(id: str, page_id: str, request: Request):
        actor = identity.authenticate(request.headers)
        query(request, set())
        if '\0' in id or '\0' in page_id:
            raise Fault(404, 'NOT_FOUND')
        return Response(page_images.read(db, actor, id, page_id), media_type='image/png',
                        headers={'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff'})

    @router.get('/files/{file_id}')
    def file(file_id: str, request: Request):
        actor = identity.authenticate(request.headers)
        with db.transaction(snapshot=True) as conn:
            return service.get_file(conn, actor, file_id)

    @router.get('/lessons/{lesson_id}/ppt-pages')
    def pages(lesson_id: str, request: Request):
        actor = identity.authenticate(request.headers)
        values = query(request, {'deck_id', 'deck_version', 'limit', 'cursor'})
        deck_id = values.get('deck_id')
        if not deck_id or '\0' in deck_id or 'deck_version' not in values:
            raise Fault(422, 'VALIDATION_ERROR')
        version = integer_query(values, 'deck_version', maximum=MAX_SAFE_INTEGER)
        limit = integer_query(values, 'limit', 20, 100)
        with db.transaction(snapshot=True) as conn:
            return service.list_pages(conn, actor, lesson_id, deck_id, version, limit, values.get('cursor'))

    @router.get('/ppt-pages/{page_id}')
    def page(page_id: str, request: Request):
        actor = identity.authenticate(request.headers)
        with db.transaction(snapshot=True) as conn:
            return service.get_page(conn, actor, page_id)

    return router

"""Development-only HTTP transport for local confirmed captions."""
from uuid import UUID

from fastapi import APIRouter, Depends, Request
from fastapi.responses import JSONResponse
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, field_validator

from app.core import acl
from app.core.errors import Fault
from app.core.transactions import lock_idempotency_key, request_fingerprint
from .service import append_local_caption


PROVIDER = 'local-dev-caption-v1'


class LocalCaption(BaseModel):
    model_config = ConfigDict(extra='forbid')
    event_id: UUID
    text: str

    @field_validator('text')
    @classmethod
    def confirmed_text(cls, text):
        if not text.strip() or '\x00' in text:
            raise ValueError('Expected nonempty caption text')
        text.encode('utf-8')
        return text


def create_router(database, identity):
    router = APIRouter(prefix='/api/classroom/v1/internal', include_in_schema=False)

    def authorize_request(request: Request):
        actor = identity.authenticate(request.headers)
        if not request.headers.get('x-csrf-token'):
            raise Fault(403, 'CSRF_FAILED')
        if request.query_params:
            raise Fault(400, 'BAD_REQUEST')
        return actor

    @router.post('/classrooms/{id}/captions', status_code=201)
    def ingest(id: str, body: LocalCaption, actor: str = Depends(authorize_request)):
        event_id = str(body.event_id)
        fingerprint = request_fingerprint(id, actor, body.text)
        with database.transaction() as conn:
            acl.classroom_teacher(conn, actor, id)
            lock_idempotency_key(conn, PROVIDER, event_id)
            receipt = conn.execute('''SELECT classroom_id,fingerprint,result FROM adapter_receipt
                WHERE provider=%s AND provider_event_id=%s''', (PROVIDER,event_id)).fetchone()
            if receipt:
                if receipt['classroom_id'] != id or receipt['fingerprint'] != fingerprint:
                    raise Fault(409, 'IDEMPOTENCY_CONFLICT')
                caption = receipt['result']
            else:
                caption = append_local_caption(conn, id, body.text)
                conn.execute('''INSERT INTO adapter_receipt(provider,provider_event_id,classroom_id,
                    fingerprint,result) VALUES (%s,%s,%s,%s,%s)''',
                    (PROVIDER,event_id,id,fingerprint,Jsonb(caption)))
        headers = {'Idempotency-Replayed': 'true'} if receipt else {}
        return JSONResponse(caption, status_code=201, headers=headers)

    return router

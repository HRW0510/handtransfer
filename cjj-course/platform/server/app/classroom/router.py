"""Composable REST surface. ProductionIdentity remains fail-closed."""
import base64
import json
import re
import psycopg
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from app.core import acl
from app.core.errors import Fault
from app.core.transactions import execute_once
from . import service as s
from .contracts import validate, wire, MAX_INTEGER


def paginate(request, items, binding):
    q = request.query_params
    s.require(set(q) <= {'limit','cursor'} and all(len(q.getlist(k))==1 for k in q),400,'BAD_REQUEST')
    try:
        limit = int(q.get('limit','20'))
        s.require(1 <= limit <= 100,400,'BAD_REQUEST')
        after = None
        if 'cursor' in q:
            token = json.loads(base64.urlsafe_b64decode(q['cursor'].encode()).decode())
            s.require(isinstance(token,list) and len(token)==3 and token[0]==binding
                      and isinstance(token[1],str) and type(token[2]) is int,400,'BAD_REQUEST')
            after = tuple(token[1:])
        ordered = sorted(items,key=lambda x:(x['id'],x['version']))
        s.require(after is None or after in {(x['id'],x['version']) for x in ordered},400,'BAD_REQUEST')
        rest = [x for x in ordered if after is None or (x['id'],x['version'])>after]
        page = rest[:limit]
        cursor = None
        if len(rest)>limit:
            cursor = base64.urlsafe_b64encode(json.dumps([binding,page[-1]['id'],page[-1]['version']]).encode()).decode()
        return dict(items=page,next_cursor=cursor)
    except (ValueError,TypeError,UnicodeError):
        raise Fault(400,'BAD_REQUEST')


def create_router(database, identity):
    router = APIRouter(prefix='/api/classroom/v1')

    async def write(request, ident, action=None):
        actor = identity.authenticate(request.headers)
        key, original = request.headers.get('idempotency-key'), request.headers.get('if-match')
        s.require(key and original is not None and request.headers.get('x-csrf-token'),428,'PRECONDITION_REQUIRED')
        s.require(re.fullmatch(r'"(0|[1-9][0-9]*)"',original),400,'BAD_REQUEST')
        version = int(original[1:-1])
        s.require(version <= MAX_INTEGER,400,'BAD_REQUEST')
        s.require(not request.query_params,400,'BAD_REQUEST')
        try:
            body = await request.json()
        except (ValueError,UnicodeError):
            raise Fault(400,'BAD_REQUEST')
        schema = 'CreateClassroom' if action is None else {
            'start':'Empty','end':'Empty','page':'PageWrite',
            'quizzes/publish':'Publish','quizzes/close':'Close'}[action]
        validate(schema,body)
        def authorize(c):
            if action is not None:
                acl.classroom_teacher(c,actor,ident)
            else:
                lesson = c.execute('SELECT course_id FROM lesson WHERE id=%s',(ident,)).fetchone()
                s.require(lesson,404,'NOT_FOUND')
                acl.owner(c,actor,lesson['course_id'])
        try:
            with database.transaction() as c:
                status, result, replay = execute_once(c,actor=actor,
                    scope=ident if action else 'lesson:'+ident,key=key,method=request.method,
                    path=request.url.path,if_match=original,body=body,authorize=authorize,
                    operation=lambda conn: s.control(conn,ident,action,body,version) if action else s.create(conn,actor,ident,body,version))
            return JSONResponse(result,status_code=status,headers={'Idempotency-Replayed':'true'} if replay else {})
        except psycopg.OperationalError:
            raise Fault(503,'TEMPORARILY_UNAVAILABLE')

    @router.post('/lessons/{id}/classrooms')
    async def create(id: str, request: Request):
        return await write(request,id)

    def add_control(action):
        async def endpoint(id: str, request: Request):
            return await write(request,id,action)
        router.add_api_route('/classrooms/{id}/'+action,endpoint,methods=['POST'])
    for action in ('start','page','quizzes/publish','quizzes/close','end'):
        add_control(action)

    def read(request, cid, action, page_id=None, caption_id=None, text_version=None):
        actor = identity.authenticate(request.headers)
        try:
            with database.transaction(snapshot=True) as c:
                r = s.room(c,cid)
                membership = s.read_acl(c,actor,r,owner=action=='history')
                if action not in ('quizzes','captions','events'):
                    s.require(not request.query_params,400,'BAD_REQUEST')
                if action == 'snapshot':
                    return s.snapshot(c,r)
                if action == 'deck':
                    return validate('Deck',dict(deck_id=r['deck_id'],deck_version=r['deck_version'],items=s.pages(c,r),next_cursor=None))
                if action == 'term-pack':
                    return s.pack(c,r)
                if action == 'page':
                    page = next((p for p in s.pages(c,r) if p['id']==page_id),None)
                    s.require(page,404,'NOT_FOUND')
                    return page
                if action == 'history':
                    s.require(0 < text_version <= MAX_INTEGER,400,'BAD_REQUEST')
                    rows = s.captions(c,r,caption_id,text_version)
                    s.require(rows,404,'NOT_FOUND')
                    return rows[0]
                if action in ('captions','quizzes'):
                    items = s.captions(c,r) if action=='captions' else s.saved_quizzes(c,r)
                    return paginate(request,items,cid+':'+action)
                q = request.query_params
                s.require(set(q) <= {'after_seq'} and len(q.getlist('after_seq'))<=1,400,'BAD_REQUEST')
                try:
                    after = int(q.get('after_seq','0'))
                except ValueError:
                    raise Fault(400,'BAD_REQUEST')
                if after < 0 or after > r['last_seq']:
                    return dict(snapshot=s.snapshot(c,r),events=[])
                events = c.execute('''SELECT classroom_id,seq,version,event_id,type,payload,occurred_at
                    FROM classroom_event WHERE classroom_id=%s AND seq>%s AND seq<=%s ORDER BY seq''', (cid,after,r['last_seq'])).fetchall()
                # Detect expired prefixes AND internal gaps; never silently skip a sequence.
                if len(events) != r['last_seq']-after or any(e['seq']!=after+i+1 for i,e in enumerate(events)):
                    return dict(snapshot=s.snapshot(c,r),events=[])
                if not (membership['role']=='teacher' and membership['owner_teacher_id']==actor):
                    current = {x['id']:x['text_version'] for x in s.captions(c,r)}
                    # The replay log must not bypass the owner-only history endpoint.
                    # Use the existing recovery envelope rather than redact/skip seqs.
                    if any(e['type'] in ('caption_appended','caption_revised') and
                           e['payload']['caption']['text_version'] != current.get(e['payload']['caption']['id'])
                           for e in events):
                        return dict(snapshot=s.snapshot(c,r),events=[])
                return validate('EventBatch',dict(snapshot=None,events=wire(events)))
        except psycopg.OperationalError:
            raise Fault(503,'TEMPORARILY_UNAVAILABLE')

    def add_read(action):
        def endpoint(id: str, request: Request):
            return read(request,id,action)
        router.add_api_route('/classrooms/{id}/'+action,endpoint,methods=['GET'])
    for action in ('snapshot','deck','term-pack','quizzes','captions','events'):
        add_read(action)

    @router.get('/classrooms/{id}/ppt-pages/{page_id}')
    def page(id: str, page_id: str, request: Request):
        return read(request,id,'page',page_id=page_id)

    @router.get('/classrooms/{id}/captions/{caption_id}/versions/{text_version}')
    def history(id: str, caption_id: str, text_version: int, request: Request):
        return read(request,id,'history',caption_id=caption_id,text_version=text_version)

    return router

"""HTTP contract tests against harness-owned PostgreSQL and runtime-role DML."""
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4
import json
from pathlib import Path
import os
import socket
import subprocess
import sys
import time
import httpx
import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker
from psycopg.types.json import Jsonb
from app.main import create_app
from app.core.config import Settings
from app.core.db import Database
from app.identity.adapters import FictionalDevelopmentIdentity, ProductionIdentity
from app.classroom import create_router
from app.classroom import service
from seed import seed, caption

BASE = '/api/classroom/v1'
SPEC = json.loads((Path(__file__).resolve().parents[3]/'spec/openapi-v1.json').read_text(encoding='utf-8-sig'))


def checked(response, name, status=200):
    assert response.status_code == status, response.text
    Draft202012Validator({'$ref':'#/components/schemas/'+name,'components':SPEC['components']},
                         format_checker=FormatChecker()).validate(response.json())
    assert response.headers['cache-control']=='no-store'
    return response.json()


def client(db, production=False):
    settings = Settings() if production else Settings(environment='development',dev_identity=True)
    app = create_app(settings)
    identity = ProductionIdentity() if production else FictionalDevelopmentIdentity(settings)
    app.include_router(create_router(Database(db.runtime.dsn),identity))
    return TestClient(app,raise_server_exceptions=False)


@pytest.fixture
def ctx(db):
    seed(db)
    with db.admin.transaction() as c:
        c.execute("""INSERT INTO ppt_page(id,lesson_id,deck_id,deck_version,page_number,text,source_file_id)
            VALUES ('page-a2','lesson-a','deck-a',1,2,'Second page','file-a')""")
        for version, review in [(2,'confirmed'),(3,'pending')]:
            c.execute("""INSERT INTO term_version(term_id,course_id,version,name,english,code,aliases,explanation,
                explanation_review,inclusion,sign_resource,created_by,reviewed_by,reviewed_at)
                VALUES ('term-a','course-a',%s,'Name','','','[]','Approved',%s,'included',%s,
                'teacher-010c','teacher-010c',now())""", (version,review,Jsonb(dict(
                    status='missing',resource_id=None,resource_version=None,review='pending'))))
            c.execute("INSERT INTO term_source VALUES ('term-a',%s,'page-a','region',1,'Fictional page')",(version,))
        c.execute("UPDATE term SET current_version=3 WHERE id='term-a'")
    return db,client(db)


def headers(user='teacher-010c', version=0, key=None):
    return {'X-Development-User':user,'If-Match':f'"{version}"','Idempotency-Key':key or str(uuid4()),'X-CSRF-Token':'development-placeholder'}


def post(cl,cid,action,version,body=None,key=None,user='teacher-010c'):
    return cl.post(f'{BASE}/classrooms/{cid}/{action}',headers=headers(user,version,key),json=body or {})


def frozen(cl, refs=True, **changes):
    body = dict(teacher_id='teacher-010c',ppt_page_id='page-a',deck_id='deck-a',deck_version=1,
                term_refs=[dict(term_id='term-a',term_version=2)] if refs else [])
    body.update(changes)
    return cl.post(BASE+'/lessons/lesson-a/classrooms',headers=headers(version=1,key='create'),json=body)


def get(cl,cid,action,user='student-010c'):
    return cl.get(f'{BASE}/classrooms/{cid}/{action}',headers={'X-Development-User':user})


def test_create_freeze_and_mainline(ctx):
    db,cl=ctx
    created=checked(frozen(cl),'Classroom',201); cid=created['id']
    snap=checked(get(cl,cid,'snapshot'),'Snapshot')
    assert snap['version']==snap['last_seq']==0 and snap['term_usage']==[dict(term_id='term-a',state='unseen')]
    p=checked(get(cl,cid,'term-pack'),'TermPack'); assert p['entries'][0]['term_version']==2
    checked(get(cl,cid,'deck'),'Deck'); checked(get(cl,cid,'ppt-pages/page-a'),'Page')
    checked(get(cl,cid,'quizzes'),'QuizList'); checked(get(cl,cid,'captions'),'CaptionList')
    assert checked(post(cl,cid,'start',0),'ControlResult')['version']==1
    assert checked(get(cl,cid,'snapshot'),'Snapshot')['term_usage'][0]['state']=='current'
    assert checked(post(cl,cid,'page',1,{'ppt_page_id':'page-a'}),'ControlResult')['version']==1
    assert checked(post(cl,cid,'page',1,{'ppt_page_id':'page-a2'}),'ControlResult')['version']==2
    assert checked(get(cl,cid,'snapshot'),'Snapshot')['term_usage'][0]['state']=='seen'
    checked(post(cl,cid,'quizzes/publish',2,dict(quiz_id='quiz-a',quiz_version=1)),'ControlResult')
    b=checked(get(cl,cid,'snapshot'),'Snapshot'); assert b['active_quiz']['title']=='Old title'
    assert post(cl,cid,'quizzes/publish',3,dict(quiz_id='quiz-a',quiz_version=1)).json()['error']['code']=='QUIZ_ALREADY_ACTIVE'
    checked(post(cl,cid,'quizzes/close',3,dict(publication_id=b['active_publication_id'])),'ControlResult')
    assert checked(get(cl,cid,'snapshot'),'Snapshot')['active_quiz'] is None
    checked(post(cl,cid,'end',4),'ControlResult')
    assert post(cl,cid,'start',5).json()['error']['code']=='INVALID_STATE'
    events=checked(get(cl,cid,'events?after_seq=0'),'EventBatch')['events']
    assert [e['seq'] for e in events]==list(range(1,6))
    with db.runtime.transaction(snapshot=True) as c:
        assert c.execute('SELECT count(*) n FROM outbox WHERE classroom_id=%s',(cid,)).fetchone()['n']==5


@pytest.mark.parametrize('changes,code',[
    ({'ppt_page_id':'page-b'},'INVALID_REFERENCE'),
    ({'deck_id':'deck-b'},'FREEZE_NOT_READY'),
    ({'teacher_id':'other-teacher'},'FORBIDDEN'),
    ({'term_refs':[dict(term_id='term-a',term_version=3)]},'FREEZE_NOT_READY'),
    ({'term_refs':[dict(term_id='term-b',term_version=1)]},'INVALID_REFERENCE'),
    ({'term_refs':[dict(term_id='term-a',term_version=2)]*2},'INVALID_REFERENCE')])
def test_creation_rejects_atomically(ctx,changes,code):
    db,cl=ctx
    r=frozen(cl,**changes); assert r.json()['error']['code']==code
    with db.runtime.transaction(snapshot=True) as c:
        assert c.execute("SELECT version FROM lesson WHERE id='lesson-a'").fetchone()['version']==1
        assert c.execute("SELECT count(*) n FROM idempotency_record").fetchone()['n']==0


@pytest.mark.parametrize('status',['processing','failed'])
def test_deck_not_ready(ctx,status):
    db,cl=ctx
    with db.admin.transaction() as c:
        c.execute("UPDATE deck_version SET status=%s WHERE deck_id='deck-a'",(status,))
    assert frozen(cl).json()['error']['code']=='FREEZE_NOT_READY'


def test_empty_pack_is_legal(ctx):
    db,cl=ctx
    cid=checked(frozen(cl,False),'Classroom',201)['id']
    assert checked(get(cl,cid,'term-pack'),'TermPack')['entries']==[]
    checked(post(cl,cid,'start',0),'ControlResult')


def test_replay_fingerprint_and_old_cas(ctx):
    db,cl=ctx
    created=frozen(cl); cid=created.json()['id']
    assert frozen(cl).json()==created.json()
    first=post(cl,cid,'start',0,key='original')
    replay=post(cl,cid,'start',0,key='original')
    assert first.json()==replay.json() and replay.headers['idempotency-replayed']=='true'
    assert post(cl,cid,'start',1,key='original').json()['error']['code']=='IDEMPOTENCY_CONFLICT'
    assert post(cl,cid,'end',0,key='original').json()['error']['code']=='IDEMPOTENCY_CONFLICT'
    assert post(cl,cid,'page',0,dict(ppt_page_id='page-a')).json()['error']['code']=='VERSION_CONFLICT'
    checked(post(cl,cid,'page',1,dict(ppt_page_id='page-a'),key='page'),'ControlResult')
    assert post(cl,cid,'page',1,dict(ppt_page_id='page-a2'),key='page').json()['error']['code']=='IDEMPOTENCY_CONFLICT'


def test_read_acl_revocation_and_replay(ctx):
    db,cl=ctx
    assert get(cl,'room-a','snapshot',user='other-teacher').status_code==401
    assert post(cl,'room-a','start',0,user='student-010c').status_code==403
    checked(post(cl,'room-a','start',0,key='start'),'ControlResult')
    with db.admin.transaction() as c:
        c.execute("UPDATE course_member SET revoked_at=now() WHERE course_id='course-a' AND user_id='student-010c'")
    assert get(cl,'room-a','snapshot').status_code==404
    assert get(cl,'room-b','snapshot').status_code==200
    with db.admin.transaction() as c:
        c.execute("UPDATE course_member SET revoked_at=now() WHERE course_id='course-a' AND user_id='teacher-010c'")
    assert post(cl,'room-a','start',0,key='start').status_code==404


def test_caption_history_permission_and_no_feedback_leak(ctx):
    db,cl=ctx
    with db.admin.transaction() as c:
        caption(c); caption(c,2)
        c.execute("""INSERT INTO feedback(id,classroom_id,author_id,type,text,status)
            VALUES ('private','room-a','other-teacher','other','Private','open')""")
    rows=checked(get(cl,'room-a','captions'),'CaptionList')['items']
    assert len(rows)==1 and rows[0]['text']=='Text 2'
    assert 'Private' not in get(cl,'room-a','snapshot').text
    assert get(cl,'room-a','captions/cap/versions/1').status_code==403
    old=checked(get(cl,'room-a','captions/cap/versions/1','teacher-010c'),'Caption')
    assert old['text']=='Text 1'


@pytest.mark.parametrize('query',['after_seq=-1','after_seq=99','after_seq=9007199254740992'])
def test_cursor_snapshot(ctx,query):
    db,cl=ctx
    checked(post(cl,'room-a','start',0),'ControlResult')
    batch=checked(get(cl,'room-a','events?'+query),'EventBatch')
    assert batch['snapshot']['last_seq']==1 and batch['events']==[]


def test_expired_events_and_stable_pagination(ctx):
    db,cl=ctx
    checked(post(cl,'room-a','start',0),'ControlResult')
    # Simulate future retention by replacing the stored log under migration owner only.
    with db.admin.transaction() as c:
        c.execute('ALTER TABLE classroom_event DISABLE TRIGGER immutable_history')
        c.execute("DELETE FROM outbox WHERE classroom_id='room-a'")
        c.execute("DELETE FROM classroom_event WHERE classroom_id='room-a'")
        c.execute('ALTER TABLE classroom_event ENABLE TRIGGER immutable_history')
    assert checked(get(cl,'room-a','events?after_seq=0'),'EventBatch')['snapshot']['last_seq']==1
    with db.admin.transaction() as c:
        c.execute("""INSERT INTO quiz_version SELECT quiz_id,lesson_id,2,'New title',instruction,content,code,steps,now(),now()
            FROM quiz_version WHERE quiz_id='quiz-a' AND version=1""")
    batch=checked(get(cl,'room-a','quizzes?limit=1'),'QuizList')
    token=batch['next_cursor']; assert token
    second=checked(get(cl,'room-a','quizzes?cursor='+token),'QuizList')
    assert second['items'][0]['version']==2
    assert get(cl,'room-b','quizzes?cursor='+token).status_code==400
    assert get(cl,'room-a','quizzes?cursor=invalid').status_code==400


def test_concurrent_publish_only_one(ctx):
    db,cl=ctx
    checked(post(cl,'room-a','start',0),'ControlResult')
    def publish(_):
        with client(db) as other:
            return post(other,'room-a','quizzes/publish',1,dict(quiz_id='quiz-a',quiz_version=1))
    with ThreadPoolExecutor(max_workers=2) as pool:
        results=list(pool.map(publish,range(2)))
    assert sorted(r.status_code for r in results)==[200,409]
    assert next(r for r in results if r.status_code==409).json()['error']['code']=='VERSION_CONFLICT'


def test_end_double_event_rollback_then_atomic_commit(ctx,monkeypatch):
    db,cl=ctx
    checked(post(cl,'room-a','start',0),'ControlResult')
    checked(post(cl,'room-a','quizzes/publish',1,dict(quiz_id='quiz-a',quiz_version=1)),'ControlResult')
    original=service.append_event
    observed=[]
    def fail(c,cid,kind,payload):
        if kind=='classroom_ended':
            # Independent connection sees no intermediate close from this transaction.
            observed.append(get(client(db),cid,'snapshot').json())
            raise RuntimeError('injected second-event failure')
        return original(c,cid,kind,payload)
    monkeypatch.setattr(service,'append_event',fail)
    assert post(cl,'room-a','end',2,key='end').status_code==500
    assert observed[0]['last_seq']==2 and observed[0]['active_quiz']
    state=checked(get(cl,'room-a','snapshot'),'Snapshot')
    assert state['last_seq']==2 and state['active_quiz']
    with db.runtime.transaction(snapshot=True) as c:
        assert c.execute("SELECT count(*) n FROM outbox WHERE classroom_id='room-a'").fetchone()['n']==2
        assert not c.execute("SELECT 1 FROM idempotency_record WHERE key='end'").fetchone()
    monkeypatch.setattr(service,'append_event',original)
    assert checked(post(cl,'room-a','end',2,key='end'),'ControlResult')['version']==4
    events=checked(get(cl,'room-a','events?after_seq=2'),'EventBatch')['events']
    assert [e['type'] for e in events]==['quiz_closed','classroom_ended']
    assert checked(get(cl,'room-a','snapshot'),'Snapshot')['term_usage'][0]['state']=='seen'


def test_database_restart_and_new_app_persists(ctx):
    db,cl=ctx
    checked(post(cl,'room-a','start',0,key='persist'),'ControlResult')
    db.cluster.stop(); db.cluster.start()
    with client(db) as fresh:
        assert checked(get(fresh,'room-a','snapshot'),'Snapshot')['last_seq']==1
        assert post(fresh,'room-a','start',0,key='persist').headers['idempotency-replayed']=='true'


@pytest.mark.parametrize('missing',['If-Match','Idempotency-Key','X-CSRF-Token'])
def test_required_headers(ctx,missing):
    db,cl=ctx
    h=headers(); del h[missing]
    r=cl.post(BASE+'/classrooms/room-a/start',headers=h,json={})
    checked(r,'Error',428)


def test_default_identity_unknown_paths_and_validation(ctx):
    db,cl=ctx
    with client(db,True) as prod:
        assert get(prod,'room-a','snapshot','teacher-010c').status_code==401
        assert post(prod,'room-a','start',0).status_code==401
    assert post(cl,'room-a','simulate/caption',0,dict(text='No')).status_code==404
    assert post(cl,'room-a','freeze',0).status_code==404
    assert get(cl,'room-a','feedback').status_code==404
    assert get(cl,'room-a','ppt-pages/page-b').status_code==404
    assert post(cl,'room-a','page',0,dict(ppt_page_id='page-b')).json()['error']['code']=='INVALID_STATE'
    checked(post(cl,'room-a','start',0),'ControlResult')
    assert post(cl,'room-a','page',1,dict(ppt_page_id='page-b')).json()['error']['code']=='INVALID_REFERENCE'
    assert post(cl,'room-a','start',1,dict(role='teacher')).status_code==422
    assert cl.post(BASE+'/classrooms/room-a/end?x=1',headers=headers(version=1),json={}).status_code==400


@pytest.mark.parametrize('source_case',['quote','region_deck','cross_lesson','empty_sources'])
def test_freeze_source_integrity(ctx,source_case):
    db,cl=ctx
    with db.admin.transaction() as c:
        c.execute("""INSERT INTO term_version SELECT term_id,course_id,4,name,english,code,aliases,
            explanation,explanation_review,inclusion,merged_into_id,merged_into_version,sign_resource,
            created_by,reviewed_by,reviewed_at,now(),now() FROM term_version WHERE term_id='term-a' AND version=2""")
        if source_case!='empty_sources':
            page='page-b' if source_case=='cross_lesson' else 'page-a'
            c.execute("INSERT INTO term_source VALUES ('term-a',4,%s,'region',%s,%s)",
                (page,2 if source_case=='region_deck' else 1,'Invalid quote' if source_case=='quote' else 'Fictional page'))
    assert frozen(cl,term_refs=[dict(term_id='term-a',term_version=4)]).json()['error']['code']=='INVALID_REFERENCE'


def test_ready_empty_deck_rejected(ctx):
    db,cl=ctx
    with db.admin.transaction() as c:
        c.execute("INSERT INTO deck_version VALUES ('lesson-a','empty-deck',1,'file-a','ready',now())")
    assert frozen(cl,deck_id='empty-deck').json()['error']['code']=='FREEZE_NOT_READY'


def test_incompatible_quiz_cannot_publish(ctx):
    db,cl=ctx
    with db.admin.transaction() as c:
        c.execute("INSERT INTO deck_version VALUES ('lesson-a','other-deck',1,'file-a','ready',now())")
        c.execute("""INSERT INTO ppt_page(id,lesson_id,deck_id,deck_version,page_number,text,source_file_id)
            VALUES ('outside','lesson-a','other-deck',1,1,'Outside','file-a')""")
        c.execute("INSERT INTO quiz_page VALUES ('quiz-a',1,'outside')")
    checked(post(cl,'room-a','start',0),'ControlResult')
    assert post(cl,'room-a','quizzes/publish',1,dict(quiz_id='quiz-a',quiz_version=1)).json()['error']['code']=='INVALID_REFERENCE'
    assert checked(get(cl,'room-a','snapshot'),'Snapshot')['last_seq']==1


def test_real_tcp_process_restart(ctx):
    db,_=ctx
    # Launch only a test composition root; no production/main file is modified.
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0)); port=sock.getsockname()[1]
    code = '''import os,uvicorn
from app.main import create_app
from app.core.config import Settings
from app.core.db import Database
from app.classroom import create_router
from app.identity.adapters import FictionalDevelopmentIdentity
s=Settings(environment='development',dev_identity=True)
a=create_app(s)
a.include_router(create_router(Database(os.environ['OWNED_040A_DSN']),FictionalDevelopmentIdentity(s)))
uvicorn.run(a,host='127.0.0.1',port=int(os.environ['OWNED_040A_PORT']),log_level='critical')
'''
    env=dict(os.environ,OWNED_040A_DSN=db.runtime.dsn,OWNED_040A_PORT=str(port))
    url=f'http://127.0.0.1:{port}'
    for iteration in range(2):
        process=subprocess.Popen([sys.executable,'-c',code],env=env,stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            with httpx.Client(base_url=url,timeout=2) as cl:
                deadline=time.monotonic()+15
                while True:
                    try:
                        if cl.get('/health').status_code==200: break
                    except httpx.TransportError:
                        pass
                    assert process.poll() is None and time.monotonic()<deadline
                    time.sleep(.05)
                if iteration==0:
                    cid=checked(frozen(cl),'Classroom',201)['id']
                    checked(post(cl,cid,'start',0,key='tcp-start'),'ControlResult')
                    checked(post(cl,cid,'quizzes/publish',1,dict(quiz_id='quiz-a',quiz_version=1)),'ControlResult')
                else:
                    b=checked(get(cl,cid,'snapshot'),'Snapshot')
                    assert b['active_quiz']['id']=='quiz-a' and b['last_seq']==2
                    assert post(cl,cid,'start',0,key='tcp-start').headers['idempotency-replayed']=='true'
                    checked(post(cl,cid,'end',2),'ControlResult')
                    a=checked(get(cl,cid,'snapshot'),'Snapshot')
                    assert a['status']=='ended' and a['active_quiz'] is None and a['last_seq']==4
        finally:
            process.terminate(); process.wait(timeout=10)


def test_replay_cannot_bypass_historical_caption_acl(ctx):
    db,cl=ctx
    checked(post(cl,'room-a','start',0),'ControlResult')
    with db.admin.transaction() as c:
        for version in (1,2):
            caption(c,version)
            cap=service.captions(c,service.room(c,'room-a'))[0]
            service.append_event(c,'room-a','caption_appended' if version==1 else 'caption_revised',
                dict(caption=cap,term_usage=service.room(c,'room-a')['term_usage']))
    batch=checked(get(cl,'room-a','events?after_seq=0'),'EventBatch')
    assert batch['snapshot']['last_seq']==3 and batch['events']==[]
    assert 'Text 1' not in json.dumps(batch)
    teacher=checked(get(cl,'room-a','events?after_seq=0','teacher-010c'),'EventBatch')
    assert len(teacher['events'])==3 and teacher['events'][1]['payload']['caption']['text']=='Text 1'
    current=checked(get(cl,'room-a','events?after_seq=2'),'EventBatch')
    assert len(current['events'])==1 and current['snapshot'] is None

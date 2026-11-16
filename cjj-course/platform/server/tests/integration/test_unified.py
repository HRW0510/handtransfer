"""Unified official TCP entrypoint; no test router assembly or identity replacement."""
import json
from pathlib import Path
import socket
import time
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker
from app.main import create_application as create_app
from app.core.config import Settings
from scripts.development_demo import Demo, free_port

SPEC = json.loads((Path(__file__).resolve().parents[3] / 'spec/openapi-v1.json').read_text(encoding='utf-8-sig'))
BASE = '/api/classroom/v1'


def checked(response, schema, status=200):
    assert response.status_code == status, response.text
    Draft202012Validator({'$ref':'#/components/schemas/'+schema, 'components':SPEC['components']},
                         format_checker=FormatChecker()).validate(response.json())
    assert response.headers['cache-control'] == 'no-store'
    assert response.headers['x-request-id']
    if status >= 400:
        assert response.json()['error']['request_id'] == response.headers['x-request-id']
    return response.json()


def headers(version=None, user='teacher-010c', key=None):
    result = {'X-Development-User':user}
    if version is not None:
        result.update({'If-Match':f'"{version}"', 'Idempotency-Key':key or str(uuid4()), 'X-CSRF-Token':'development-placeholder'})
    return result


def test_registered_operations_and_fail_closed():
    import re
    normalize = lambda path: re.sub(r'\{[^}]+\}', '{}', path)
    app = create_app(Settings())
    operations = [(m, normalize(r.path)) for r in app.routes for m in r.methods if r.path.startswith(BASE)]
    assert len(operations) == len(set(operations)) == 41
    approved = {(m.upper(), normalize(BASE+p)) for p, methods in SPEC['paths'].items() for m in methods}
    assert set(operations) <= approved
    ids = [r.operation_id for r in app.routes if r.path.startswith(BASE)]
    assert len(ids) == len(set(ids)) == 41
    assert set(ids) <= {op['operationId'] for methods in SPEC['paths'].values() for op in methods.values()}
    with TestClient(app) as client:
        for endpoint in ('/courses', '/classrooms/x/snapshot', '/terms/x', '/feedback/x',
                         '/ppt-imports/x', '/files/x', '/lessons/x/ppt-pages', '/ppt-pages/x',
                         '/classrooms/x/ppt-pages/x/image'):
            checked(client.get(BASE+endpoint, headers={'X-Mock-User':'teacher-010c','role':'teacher', **headers()}), 'Error', 401)
        checked(client.post(BASE+'/lessons/x/ppt-imports', headers=headers(1)), 'Error', 401)
        checked(client.post(BASE+'/lessons/x/ppt-imports/x/page-images', headers=headers(1)), 'Error', 401)
        checked(client.get('/development/identity'), 'Error', 404)
        checked(client.get('/readiness'), 'Error', 503)
        assert client.get('/health').status_code == 200
    for env in ('production','test'):
        with pytest.raises(ValueError):
            Settings(environment=env, dev_identity=True)


def test_error_headers_and_all_module_database_failures():
    with TestClient(create_app(Settings(environment='development', dev_identity=True))) as client:
        for path in ('/courses', '/classrooms/missing/snapshot', '/terms/missing', '/feedback/missing',
                     '/ppt-imports/missing', '/files/missing', '/ppt-pages/missing',
                     '/lessons/missing/ppt-pages?deck_id=x&deck_version=1'):
            response = client.get(BASE+path, headers=headers())
            checked(response,'Error',503)
            assert response.json()['error']['code'] == 'TEMPORARILY_UNAVAILABLE'
            assert 'Database not configured' not in response.text
        checked(client.patch(BASE+'/courses/x',headers=headers(1),json={'title':'x'}),'Error',503)
        for path, method, body, status in [('/courses/x','PATCH',{'title':'x'},403),
                                         ('/terms/x','PATCH',{'name':'x'},403),
                                         ('/classrooms/x/start','POST',{},428),
                                         ('/classrooms/x/feedback','POST',{},428)]:
            checked(client.request(method,BASE+path,headers=headers(),json=body),'Error',status)


def test_unexpected_error_headers(monkeypatch):
    app = create_app(Settings())
    def broken():
        raise RuntimeError('private database detail')
    monkeypatch.setattr(app.state.db, 'ready', broken)
    with TestClient(app, raise_server_exceptions=False) as client:
        response = client.get('/readiness')
        checked(response, 'Error', 500)
        assert 'private database detail' not in response.text


def test_unified_tcp_workflow_restart_and_demo_cleanup():
    demo = Demo(port=free_port())
    path = demo.path
    with demo:
        ids = demo.ids
        with httpx.Client(base_url=f'http://127.0.0.1:{demo.port}', timeout=15) as cl:
            def get(path, schema, user='teacher-010c'):
                return checked(cl.get(BASE+path,headers=headers(user=user)),schema)
            def write(method,path,body,version,schema,status=200,user='teacher-010c',key=None):
                return checked(cl.request(method,BASE+path,json=body,headers=headers(version,user,key)),schema,status)
            course = get('/courses/'+ids['course'],'Course')
            demo_room = '/classrooms/'+ids['classroom']
            assert get(demo_room+'/snapshot','Snapshot')['status'] == 'not_started'
            deck = get(demo_room+'/deck','Deck')
            assert len(deck['items']) == 2 and all(p['regions'] for p in deck['items'])
            get(demo_room+'/term-pack','TermPack')
            # Opaque cursor is followed as returned, with the same filter/limit.
            first = cl.get(BASE+'/courses/'+ids['course']+'/lessons',params={'limit':1},headers=headers())
            assert first.status_code == 200
            lesson = write('POST','/courses/'+ids['course']+'/lessons',{'title':'Created through HTTP','planned_minutes':30},course['version'],'Lesson',201)
            assert lesson['course_id'] == ids['course']
            first = cl.get(BASE+'/courses/'+ids['course']+'/lessons',params={'limit':1},headers=headers()).json()
            second = cl.get(BASE+'/courses/'+ids['course']+'/lessons',params={'limit':1,'cursor':first['next_cursor']},headers=headers()).json()
            assert first['next_cursor'] and first['items'][0]['id'] != second['items'][0]['id'] and second['next_cursor'] is None
            # The imported ready deck belongs to the demo lesson; create a new quiz there.
            lesson = get('/lessons/'+ids['lesson'],'Lesson')
            quiz = write('POST','/lessons/'+ids['lesson']+'/quizzes',{'title':'HTTP quiz','instruction':'Read','content':'Original content','code':'','steps':[], 'ppt_page_ids':[ids['page1']]},lesson['version'],'Quiz',201)
            course = get('/courses/'+ids['course'],'Course')
            body = {'name':'HTTP term','english':'Term','code':'','aliases':[], 'explanation':'Original explanation',
                    'sources':[{'ppt_page_id':ids['page1'],'deck_version':1,'region_id':'region','quote':'Fictional source 1'}]}
            term = write('POST','/courses/'+ids['course']+'/terms',body,course['version'],'Term',201)
            assert term['inclusion'] == 'candidate'
            term = write('PATCH','/terms/'+term['id'],{'inclusion':'included'},term['version'],'Term')
            term = write('POST','/terms/'+term['id']+'/review',{'decision':'confirmed'},term['version'],'Term')
            lesson = get('/lessons/'+ids['lesson'],'Lesson')
            room_body = {'teacher_id':'teacher-010c','ppt_page_id':ids['page1'],'deck_id':ids['deck'],'deck_version':1,
                         'term_refs':[{'term_id':term['id'],'term_version':term['version']}]}
            room = write('POST','/lessons/'+ids['lesson']+'/classrooms',room_body,lesson['version'],'Classroom',201)
            cid = room['id']; room_path = '/classrooms/'+cid
            snap = get(room_path+'/snapshot','Snapshot','student-010c')
            assert snap['version'] == snap['last_seq'] == 0
            frozen_pack = get(room_path+'/term-pack','TermPack')
            # Lost response / real client timeout after response has committed.
            request_headers = headers(0,key='start-original')
            def lose_response(response):
                response.read()
                raise httpx.ReadTimeout('Injected lost response after server commit')
            with httpx.Client(base_url=str(cl.base_url), event_hooks={'response':[lose_response]}) as timeout_client:
                with pytest.raises(httpx.ReadTimeout):
                    timeout_client.post(BASE+room_path+'/start',json={},headers=request_headers)
            response = cl.post(BASE+room_path+'/start',json={},headers=request_headers)
            checked(response,'ControlResult'); assert response.headers['idempotency-replayed']=='true'
            write('POST',room_path+'/page',{'ppt_page_id':ids['page2']},1,'ControlResult')
            write('POST',room_path+'/quizzes/publish',{'quiz_id':quiz['id'],'quiz_version':quiz['version']},2,'ControlResult')
            snap = get(room_path+'/snapshot','Snapshot','student-010c')
            assert snap['active_quiz']['content'] == 'Original content'
            write('PATCH','/quizzes/'+quiz['id'],{'content':'Changed later'},quiz['version'],'Quiz')
            write('PATCH','/terms/'+term['id'],{'explanation':'Changed later'},term['version'],'Term')
            assert get(room_path+'/term-pack','TermPack') == frozen_pack
            assert get(room_path+'/snapshot','Snapshot','student-010c')['active_quiz']['content'] == 'Original content'
            write('POST',room_path+'/quizzes/close',{'publication_id':snap['active_publication_id']},3,'ControlResult')
            assert get(room_path+'/snapshot','Snapshot','student-010c')['active_quiz'] is None
            feedback_body = {'type':'explanation_unclear','text':'Fictional feedback', 'ppt_page_id':ids['page1'],
                             'term_id':term['id'],'term_version':term['version']}
            feedback = write('POST',room_path+'/feedback',feedback_body,4,'Feedback',201,'student-010c','feedback-original')
            resolved = write('PATCH','/feedback/'+feedback['id'],{'status':'resolved','resolution':'Reviewed'},1,'Feedback')
            assert get('/feedback/'+feedback['id'],'Feedback') == resolved
            saved = get(room_path+'/quizzes','QuizList')['items']
            assert any(q['id']==quiz['id'] and q['content']=='Original content' for q in saved)
            checked(cl.post(BASE+room_path+'/end',json={},headers=headers(4,'student-010c')),'Error',403)
            write('POST',room_path+'/end',{},4,'ControlResult')
            # 409 is returned once; caller must refresh rather than alter and auto-retry.
            checked(cl.post(BASE+room_path+'/start',json={},headers=headers(0)),'Error',409)
            with demo.runtime.transaction(snapshot=True) as c:
                assert c.execute('SELECT count(*) AS n FROM classroom_event WHERE classroom_id=%s',(cid,)).fetchone()['n']==5
            # Membership revocation beats both reads and successful-key replay.
            with demo.admin.transaction() as c:
                c.execute('UPDATE course_member SET revoked_at=now() WHERE course_id=%s AND user_id=%s',(ids['course'],'student-010c'))
            checked(cl.get(BASE+room_path+'/snapshot',headers=headers(user='student-010c')),'Error',404)
            checked(cl.post(BASE+room_path+'/feedback',json=feedback_body,headers=headers(4,'student-010c','feedback-original')),'Error',404)
            with demo.admin.transaction() as c:
                c.execute('UPDATE course_member SET revoked_at=NULL WHERE course_id=%s AND user_id=%s',(ids['course'],'student-010c'))
            demo.stop_api(); demo.start_api()
            assert get(room_path+'/snapshot','Snapshot','student-010c')['status']=='ended'
            assert get('/feedback/'+feedback['id'],'Feedback') == resolved
            replay = cl.post(BASE+room_path+'/feedback',json=feedback_body,headers=headers(4,'student-010c','feedback-original'))
            assert checked(replay,'Feedback',201)==feedback and replay.headers['idempotency-replayed']=='true'
            events = get(room_path+'/events?after_seq=0','EventBatch')['events']
            assert [e['seq'] for e in events] == [1,2,3,4,5]
            # Same live API, actual PostgreSQL outage; no simulated DSN exception.
            demo.run('pg_ctl','-D',str(demo.path/'data'),'-m','fast','-w','stop'); demo.pg_started=False
            for endpoint in ('/courses',room_path+'/snapshot','/terms/'+term['id'],'/feedback/'+feedback['id']):
                error = checked(cl.get(BASE+endpoint,headers=headers()),'Error',503)
                assert demo.password not in json.dumps(error) and str(demo.pg_port) not in json.dumps(error)
            checked(cl.get('/readiness'),'Error',503)
    assert not path.exists() and demo.api is None and not demo.pg_started


def test_standalone_demo_command():
    import subprocess
    import sys
    from scripts.development_demo import ROOT
    process = subprocess.Popen([sys.executable, '-m', 'scripts.development_demo', '--port', str(free_port()), '--duration', '3'],
                               cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                               encoding='utf-8', creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        line = process.stdout.readline()
        assert line, process.stderr.read()
        info = json.loads(line)
        with httpx.Client(base_url=info['root_url'], timeout=5) as client:
            assert client.get('/health').status_code == 200
            snapshot = checked(client.get(BASE+'/classrooms/'+info['classroom']+'/snapshot',headers=headers(user='student-010c')),'Snapshot')
            assert snapshot['status']=='not_started' and snapshot['last_seq']==0
        out, err = process.communicate(timeout=30)
        assert process.returncode == 0, err
        cleanup = json.loads(out.strip())
        assert cleanup['api_stopped'] and cleanup['pg_stopped'] and not cleanup['data_retained']
        assert not (ROOT / '.test-runs' / info['owned_cluster']).exists()
        print('STANDALONE ' + json.dumps(info), flush=True)
        print('STANDALONE CLEANUP ' + out.strip(), flush=True)
    finally:
        if process.poll() is None:
            subprocess.run(['taskkill','/PID',str(process.pid),'/T','/F'],check=True,
                           stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            process.wait(timeout=15)

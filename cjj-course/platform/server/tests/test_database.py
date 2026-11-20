from concurrent.futures import ThreadPoolExecutor
import os
import threading
import json
import socket
import subprocess
import sys
import time
import httpx
from pathlib import Path
import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb
import pytest
from fastapi.testclient import TestClient
from jsonschema import Draft202012Validator, FormatChecker, ValidationError
from datetime import datetime, timezone
from app.main import create_app
from app.core.config import Settings
from app.core.errors import Fault
from app.core import acl
from app.core.transactions import execute_once, lock_classroom, append_event, current_caption
from seed import seed, publication, caption
from conftest import HISTORY


def test_migration_source_matches_spec():
    root = Path(__file__).resolve().parents[1]
    source = (root.parent / 'spec/schema-v1.sql').read_text(encoding='utf-8-sig')
    expected = '\n'.join(line for line in source.splitlines() if line not in ('BEGIN;', 'COMMIT;')).strip()
    assert (root / 'migrations/sql/010c_001.sql').read_text(encoding='utf-8-sig').strip() == expected


def test_migration_failure_is_atomic(db,monkeypatch):
    os.environ['CLASSROOM_DISPOSABLE_ROLLBACK'] = db.name
    try: db.migrate('downgrade')
    finally: os.environ.pop('CLASSROOM_DISPOSABLE_ROLLBACK')
    original = Path.read_text
    def broken(path,*args,**kwargs):
        result = original(path,*args,**kwargs)
        return result + '\nSELECT missing_010c_function();' if path.name == '010c_001.sql' else result
    with monkeypatch.context() as context:
        context.setattr(Path,'read_text',broken)
        with pytest.raises(psycopg.errors.UndefinedFunction): db.migrate()
    with db.admin.transaction() as c:
        assert c.execute("SELECT to_regnamespace('classroom_v1') AS n").fetchone()['n'] is None
    db.migrate()
    assert db.admin.ready()


def test_migration_cycle_and_runtime_privileges(db):
    with db.admin.transaction() as c:
        count = c.execute("SELECT count(*) AS n FROM information_schema.tables WHERE table_schema='classroom_v1'").fetchone()['n']
        assert count == 34
    db.migrate()  # already at head: no operation
    os.environ['CLASSROOM_DISPOSABLE_ROLLBACK'] = db.name
    try:
        db.migrate('downgrade')
    finally:
        os.environ.pop('CLASSROOM_DISPOSABLE_ROLLBACK')
    with db.admin.transaction() as c:
        assert c.execute("SELECT to_regnamespace('classroom_v1') AS n").fetchone()['n'] is None
    db.migrate()
    with db.admin.transaction() as c:
        c.execute('GRANT USAGE ON SCHEMA classroom_v1 TO c010c_runtime')
    for query in ('CREATE TABLE public.evil(id int)', 'CREATE TABLE classroom_v1.evil(id int)',
                  'DROP TABLE classroom_v1.course', 'ALTER TABLE classroom_v1.course ADD COLUMN evil int',
                  'CREATE SCHEMA evil'):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            with db.runtime.transaction() as c:
                c.execute(query)


def test_unmarked_rollback_refused(db):
    with pytest.raises(RuntimeError, match='Rollback permitted'):
        db.migrate('downgrade')
    assert db.admin.ready()


def test_cyclic_foreign_keys_and_initial_state(db):
    fixture = seed(db)
    with db.runtime.transaction(snapshot=True) as c:
        room = c.execute("SELECT c.*,p.id AS pack FROM classroom c JOIN term_pack p ON c.term_pack_id=p.id WHERE c.id='room-a'").fetchone()
        assert (room['version'],room['last_seq'],room['status'],room['pack']) == (0,0,'not_started','pack-a')
        assert c.execute('SELECT count(*) AS n FROM classroom_event').fetchone()['n'] == 0
        assert room['term_usage'] == [{'term_id':'term-a','state':'unseen'}]
        api = json.loads((Path(__file__).resolve().parents[2] / 'spec/openapi-v1.json').read_text(encoding='utf-8-sig'))
        snapshot = {k:room[k] for k in fixture['scenes'][0]['snapshot'] if k in room}
        snapshot.update(classroom_id='room-a',server_time=datetime.now(timezone.utc).isoformat(),active_quiz=None,captions=[])
        Draft202012Validator({'$ref':'#/components/schemas/Snapshot','components':api['components']},format_checker=FormatChecker()).validate(snapshot)
        assert c.execute("SELECT count(*) AS n FROM term_pack_entry WHERE term_pack_id='pack-a'").fetchone()['n'] == 1
    # Deferred check fails at COMMIT, rather than accepting an incomplete cycle.
    with pytest.raises(psycopg.errors.ForeignKeyViolation):
        with db.runtime.transaction() as c:
            c.execute("INSERT INTO term VALUES ('incomplete','course-a',1)")


@pytest.mark.parametrize('query,exception', [
    ("UPDATE classroom SET status='invented' WHERE id='room-a'", psycopg.errors.CheckViolation),
    ("UPDATE classroom SET current_ppt_page_id='page-b' WHERE id='room-a'", psycopg.errors.ForeignKeyViolation),
    ("UPDATE classroom SET teacher_id='missing' WHERE id='room-a'", psycopg.errors.ForeignKeyViolation),
    ("UPDATE classroom SET version=1 WHERE id='room-a'", psycopg.errors.CheckViolation),
    ("INSERT INTO term_pack_entry VALUES ('room-a','pack-a','course-a','term-b',1,'{}')", psycopg.errors.ForeignKeyViolation),
    ("INSERT INTO quiz_publication(id,classroom_id,lesson_id,quiz_id,quiz_version,content_snapshot,status,published_at) VALUES ('wrong','room-a','lesson-a','quiz-b',1,'{}','active',now())", psycopg.errors.ForeignKeyViolation),
    ("INSERT INTO feedback(id,classroom_id,author_id,caption_id,caption_text_version,type,text,status) VALUES ('wrong','room-c','student-010c','cap',1,'other','x','open')", psycopg.errors.ForeignKeyViolation),
    ("UPDATE classroom SET status='live',started_at=now(),active_quiz_id='quiz-a',active_quiz_version=1,active_publication_id='pub-c' WHERE id='room-a'", psycopg.errors.ForeignKeyViolation),
])
def test_sql_rejections(db, query, exception):
    seed(db)
    with db.admin.transaction() as c:
        caption(c)
        publication(c,'pub-c','room-c')
    with pytest.raises(exception):
        with db.runtime.transaction() as c:
            c.execute(query)


def test_acl_and_service_reference_boundaries(db):
    seed(db)
    with db.runtime.transaction() as c:
        acl.member(c,'student-010c','course-a')
        acl.owner(c,'teacher-010c','course-a')
        acl.classroom_teacher(c,'teacher-010c','room-a')
        acl.frozen_page(c,'room-a','page-a')
        for action in [lambda:acl.owner(c,'student-010c','course-a'),
                       lambda:acl.owner(c,'other-teacher','course-a'),
                       lambda:acl.classroom_teacher(c,'other-teacher','room-a'),
                       lambda:acl.frozen_page(c,'room-a','page-b')]:
            with pytest.raises(Fault): action()
    with db.admin.transaction() as c:
        c.execute("UPDATE course_member SET revoked_at=now() WHERE user_id='student-010c'")
    with db.runtime.transaction() as c:
        with pytest.raises(Fault): acl.member(c,'student-010c','course-a')
    with db.admin.transaction() as c:
        c.execute("UPDATE user_mapping SET disabled_at=now() WHERE id='teacher-010c'")
    with db.runtime.transaction() as c:
        with pytest.raises(Fault): acl.owner(c,'teacher-010c','course-a')


def test_media_course_acl(db):
    seed(db)
    with db.admin.transaction() as c:
        c.execute("INSERT INTO media_resource VALUES ('own',1,'course-a','fictional/own','video/mp4',1,%s,now()),('foreign',1,'course-b','fictional/foreign','video/mp4',1,%s,now())", ('0'*64,'0'*64))
    with db.runtime.transaction() as c:
        acl.media_course(c,'room-a','own',1)
        for resource,version in [('own',2),('foreign',1)]:
            with pytest.raises(Fault) as exc: acl.media_course(c,'room-a',resource,version)
            assert exc.value.code == 'INVALID_REFERENCE'


def test_event_schema_rejects_invalid_payload_without_side_effects(db):
    seed(db)
    with db.runtime.transaction() as c:
        with pytest.raises(ValidationError): append_event(c,'room-a','page_changed',{'ppt_page_id':'page-a'})
        assert c.execute("SELECT last_seq FROM classroom WHERE id='room-a'").fetchone()['last_seq'] == 0
        assert c.execute('SELECT count(*) AS n FROM outbox').fetchone()['n'] == 0


def history_rows(c):
    caption(c)
    c.execute("INSERT INTO ppt_image_publication VALUES ('lesson-a','deck-a',1,%s)", ('0' * 64,))
    c.execute("INSERT INTO ppt_page_image VALUES ('lesson-a','deck-a',1,'page-a',%s)", (b'fixture',))
    c.execute("INSERT INTO media_resource VALUES ('media',1,'course-a','fictional/media','video/mp4',1,%s,now())", ('0'*64,))
    c.execute("INSERT INTO sign_result(id,classroom_id,caption_id,text_version,source_text_version,status,provider,provider_event_id) VALUES ('sign','room-a','cap',1,1,'text_only','fictional','e1')")
    c.execute("INSERT INTO feedback(id,classroom_id,author_id,caption_id,caption_text_version,type,text,status) VALUES ('feedback','room-a','student-010c','cap',1,'other','Fictional','open')")
    c.execute("INSERT INTO feedback_audit VALUES ('audit','feedback','teacher-010c',1,2,'open','resolved','Test',now())")
    append_event(c,'room-a','page_changed',{'ppt_page_id':'page-a','term_usage':[]})


@pytest.mark.parametrize('table', HISTORY)
def test_history_update_and_delete_triggers(db, table):
    seed(db)
    with db.admin.transaction() as c: history_rows(c)
    with db.admin.transaction() as c:
        column = c.execute("SELECT column_name FROM information_schema.columns WHERE table_schema='classroom_v1' AND table_name=%s ORDER BY ordinal_position LIMIT 1", (table,)).fetchone()['column_name']
    for query in (sql.SQL('UPDATE {} SET {}={}').format(sql.Identifier(table),sql.Identifier(column),sql.Identifier(column)),
                  sql.SQL('DELETE FROM {}').format(sql.Identifier(table))):
        # Migration owner bypasses table grants but still must hit real triggers.
        with pytest.raises(psycopg.errors.RaiseException, match='immutable history'):
            with db.admin.transaction() as c: c.execute(query)
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        with db.runtime.transaction() as c:
            c.execute(sql.SQL('DELETE FROM {}').format(sql.Identifier(table)))


def test_publication_close_and_version_snapshots(db):
    seed(db)
    with db.runtime.transaction() as c: publication(c)
    with pytest.raises(psycopg.errors.RaiseException, match='immutable publication'):
        with db.runtime.transaction() as c:
            c.execute("UPDATE quiz_publication SET content_snapshot='{}' WHERE id='pub-a'")
    with db.runtime.transaction() as c:
        c.execute("UPDATE quiz_publication SET status='closed',closed_at=now(),version=version+1 WHERE id='pub-a'")
        c.execute("INSERT INTO quiz_version(quiz_id,lesson_id,version,title,instruction,content,code,steps) SELECT quiz_id,lesson_id,2,'New title',instruction,content,code,steps FROM quiz_version WHERE quiz_id='quiz-a'")
        c.execute("UPDATE quiz SET current_version=2 WHERE id='quiz-a'")
        c.execute("INSERT INTO term_version(term_id,course_id,version,name,english,code,aliases,explanation,explanation_review,inclusion,sign_resource,created_by) SELECT term_id,course_id,2,name,english,code,aliases,'New explanation','pending',inclusion,sign_resource,created_by FROM term_version WHERE term_id='term-a'")
        c.execute("UPDATE term SET current_version=2 WHERE id='term-a'")
    with db.runtime.transaction(snapshot=True) as c:
        assert c.execute("SELECT content_snapshot FROM quiz_publication WHERE id='pub-a'").fetchone()['content_snapshot']['title'] == 'Old title'
        assert c.execute("SELECT term_version FROM term_pack_entry WHERE classroom_id='room-a'").fetchone()['term_version'] == 1


def start_operation(c, fail=False):
    row = lock_classroom(c,'room-a',0)
    assert row['status'] == 'not_started'
    c.execute("UPDATE classroom SET status='live',started_at=now() WHERE id='room-a'")
    append_event(c,'room-a','classroom_started',{'status':'live','started_at':'2026-11-04T00:00:00Z','term_usage':[]})
    if fail: raise RuntimeError('injected failure after state/event/outbox')
    return 200, {'classroom_id':'room-a','version':1}


def once(c, operation=start_operation, key='key', body=None):
    return execute_once(c,actor='teacher-010c',scope='room-a',key=key,method='POST',
        path='/api/classroom/v1/classrooms/room-a/start',if_match='"0"',body=body or {},
        authorize=lambda c:acl.classroom_teacher(c,'teacher-010c','room-a'),operation=operation)


def test_fault_rollback_and_idempotency(db):
    seed(db)
    with pytest.raises(RuntimeError, match='injected failure'):
        with db.runtime.transaction() as c: once(c,lambda c:start_operation(c,True))
    with pytest.raises(RuntimeError, match='after idempotency'):
        with db.runtime.transaction() as c:
            once(c)
            raise RuntimeError('after idempotency insert')
    with db.runtime.transaction(snapshot=True) as c:
        assert c.execute("SELECT version,status FROM classroom WHERE id='room-a'").fetchone() == {'version':0,'status':'not_started'}
        for table in ('classroom_event','outbox','idempotency_record'):
            assert c.execute(sql.SQL('SELECT count(*) AS n FROM {}').format(sql.Identifier(table))).fetchone()['n'] == 0
    with db.runtime.transaction() as c: first = once(c)
    with db.runtime.transaction() as c:
        assert once(c,lambda c:pytest.fail('side effect repeated')) == (first[0],first[1],True)
        with pytest.raises(Fault, match='') as exc: once(c,body={'changed':True})
        assert exc.value.code == 'IDEMPOTENCY_CONFLICT'
    with db.admin.transaction() as c:
        c.execute("UPDATE course_member SET revoked_at=now() WHERE user_id='teacher-010c'")
    with db.runtime.transaction() as c:
        with pytest.raises(Fault): once(c)


def test_concurrent_idempotency_connections(db):
    seed(db)
    barrier = threading.Barrier(2)
    def worker():
        with db.runtime.transaction() as c:
            pid = c.execute('SELECT pg_backend_pid() AS pid').fetchone()['pid']
            barrier.wait(timeout=10)
            return pid, once(c)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _:worker(),range(2)))
    assert results[0][0] != results[1][0]
    assert sorted(x[1][2] for x in results) == [False,True]
    with db.runtime.transaction(snapshot=True) as c:
        for table in ('classroom_event','outbox','idempotency_record'):
            assert c.execute(sql.SQL('SELECT count(*) AS n FROM {}').format(sql.Identifier(table))).fetchone()['n'] == 1


def test_concurrent_active_publication_unique(db):
    seed(db)
    barrier = threading.Barrier(2)
    def worker(i):
        try:
            with db.runtime.transaction() as c:
                pid = c.execute('SELECT pg_backend_pid() AS p').fetchone()['p']
                barrier.wait(timeout=10)
                publication(c,'pub-'+str(i))
            return pid,'committed'
        except psycopg.errors.UniqueViolation:
            return pid,'rejected'
    with ThreadPoolExecutor(max_workers=2) as pool: results = list(pool.map(worker,range(2)))
    assert results[0][0] != results[1][0]
    assert sorted(x[1] for x in results) == ['committed','rejected']


def test_concurrent_publication_classroom_lock_and_cas(db):
    seed(db)
    with db.runtime.transaction() as c: once(c)
    barrier = threading.Barrier(2)
    def worker(i):
        try:
            with db.runtime.transaction() as c:
                barrier.wait(timeout=10)
                lock_classroom(c,'room-a',1)
                publication(c,'pub-'+str(i))
                c.execute("UPDATE classroom SET active_quiz_id='quiz-a',active_quiz_version=1,active_publication_id=%s WHERE id='room-a'", ('pub-'+str(i),))
                snapshot = c.execute('SELECT content_snapshot FROM quiz_publication WHERE id=%s', ('pub-'+str(i),)).fetchone()['content_snapshot']
                append_event(c,'room-a','quiz_published',{'publication_id':'pub-'+str(i),'quiz':snapshot,'term_usage':[]})
            return 'committed'
        except Fault as exc: return exc.code
    with ThreadPoolExecutor(max_workers=2) as pool: results = list(pool.map(worker,range(2)))
    assert sorted(results) == ['VERSION_CONFLICT','committed']


def test_end_two_events_atomic_visibility(db):
    seed(db)
    with db.runtime.transaction() as c:
        once(c)
        publication(c)
        c.execute("UPDATE classroom SET active_quiz_id='quiz-a',active_quiz_version=1,active_publication_id='pub-a' WHERE id='room-a'")
    with db.runtime.transaction() as writer:
        lock_classroom(writer,'room-a',1)
        writer.execute("UPDATE quiz_publication SET status='closed',closed_at=now() WHERE id='pub-a'")
        append_event(writer,'room-a','quiz_closed',{'publication_id':'pub-a','quiz_id':'quiz-a','reason':'classroom_ended','term_usage':[]})
        # Independent reader sees no halfway-close state or single event.
        with db.runtime.transaction(snapshot=True) as reader:
            assert reader.execute("SELECT status FROM quiz_publication WHERE id='pub-a'").fetchone()['status'] == 'active'
            assert reader.execute("SELECT last_seq FROM classroom WHERE id='room-a'").fetchone()['last_seq'] == 1
            assert reader.execute('SELECT count(*) AS n FROM classroom_event').fetchone()['n'] == 1
        writer.execute("UPDATE classroom SET status='ended',ended_at=now(),active_quiz_id=NULL,active_quiz_version=NULL,active_publication_id=NULL WHERE id='room-a'")
        append_event(writer,'room-a','classroom_ended',{'status':'ended','ended_at':'2026-11-04T00:00:00Z','term_usage':[]})
        execute_once(writer,actor='teacher-010c',scope='room-a',key='end',method='POST',path='/end',if_match='"1"',body={},authorize=lambda c:acl.classroom_teacher(c,'teacher-010c','room-a'),operation=lambda c:(200,{'version':3}))
    with db.runtime.transaction(snapshot=True) as c:
        assert c.execute("SELECT status,last_seq FROM classroom WHERE id='room-a'").fetchone() == {'status':'ended','last_seq':3}
        assert c.execute('SELECT count(*) AS n FROM outbox').fetchone()['n'] == 3
        assert c.execute("SELECT response_body FROM idempotency_record WHERE key='end'").fetchone()['response_body'] == {'version':3}


def test_caption_job_atomic_stale_sign_and_feedback(db):
    seed(db)
    with db.runtime.transaction() as c:
        once(c)
        caption(c)
        c.execute("INSERT INTO feedback(id,classroom_id,author_id,caption_id,caption_text_version,type,text,status) VALUES ('f','room-a','student-010c','cap',1,'sign_unclear','Fictional old reference','open')")
    with pytest.raises(RuntimeError):
        with db.runtime.transaction() as c:
            caption(c,2)
            raise RuntimeError('injected caption failure')
    with db.runtime.transaction() as c:
        assert current_caption(c,'room-a','cap',1)['current_text_version'] == 1
        assert c.execute('SELECT count(*) AS n FROM sign_job').fetchone()['n'] == 1
        caption(c,2)
    with db.runtime.transaction() as c:
        with pytest.raises(Fault) as exc: current_caption(c,'room-a','cap',1)
        assert exc.value.code == 'STALE_TEXT'
        current_caption(c,'room-a','cap',2)
        assert c.execute("SELECT r.text FROM feedback f JOIN caption_revision r ON (f.classroom_id,f.caption_id,f.caption_text_version)=(r.classroom_id,r.caption_id,r.text_version) WHERE f.id='f'").fetchone()['text'] == 'Text 1'
        assert c.execute("SELECT status FROM sign_job WHERE text_version=1").fetchone()['status'] == 'obsolete'
        assert c.execute("SELECT status FROM sign_job WHERE text_version=2").fetchone()['status'] == 'queued'
        assert c.execute('SELECT count(*) AS n FROM sign_result').fetchone()['n'] == 0


def test_database_and_backend_restart_persistence(db,cluster):
    seed(db)
    with db.runtime.transaction() as c: once(c)
    def app(): return create_app(Settings(environment='test',database_url=cluster.dsn(db.name,True)))
    with TestClient(app()) as client: assert client.get('/readiness').status_code == 200
    cluster.stop()
    with TestClient(app()) as client:
        assert client.get('/health').status_code == 200
        assert client.get('/readiness').status_code == 503
    cluster.start()
    # Recreate application lifespan and storage connections; actual DB process restarted.
    with TestClient(app()) as client: assert client.get('/readiness').status_code == 200
    with db.runtime.transaction() as c:
        assert c.execute("SELECT last_seq FROM classroom WHERE id='room-a'").fetchone()['last_seq'] == 1
        assert c.execute('SELECT count(*) AS n FROM outbox WHERE delivered_at IS NULL').fetchone()['n'] == 1
        assert once(c,lambda c:pytest.fail('restart repeated write'))[2] is True


def test_backend_process_restart(db,cluster):
    seed(db)
    with db.runtime.transaction() as c: once(c)
    root = Path(__file__).resolve().parents[1]
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port = sock.getsockname()[1]
    env = dict(os.environ, CLASSROOM_ENV='test', CLASSROOM_DEV_IDENTITY='false',
               CLASSROOM_DATABASE_URL=cluster.dsn(db.name,True), CLASSROOM_PORT=str(port))
    for cycle in range(2):
        with (cluster.path / 'backend.log').open('a',encoding='utf-8') as log:
            process = subprocess.Popen([sys.executable,'-m','app'],cwd=str(root),env=env,
                stdout=log,stderr=log,creationflags=subprocess.CREATE_NO_WINDOW)
            try:
                deadline = time.monotonic()+20
                while True:
                    assert process.poll() is None, 'Backend exited during startup'
                    try:
                        response = httpx.get(f'http://127.0.0.1:{port}/readiness',timeout=1,trust_env=False)
                        if response.status_code == 200: break
                    except httpx.TransportError: pass
                    assert time.monotonic() < deadline, 'Backend readiness timed out'
                    time.sleep(0.1)
                print(f'OWNED backend cycle={cycle} pid={process.pid} port={port}')
                with db.runtime.transaction() as c:
                    assert once(c,lambda c:pytest.fail('process restart repeated write'))[2]
                    assert c.execute('SELECT count(*) AS n FROM outbox').fetchone()['n'] == 1
            finally:
                process.terminate()
                process.wait(timeout=10)

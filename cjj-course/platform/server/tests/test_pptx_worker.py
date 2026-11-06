"""050E end-to-end and fault-injection acceptance on owned development data."""
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from dataclasses import replace
from io import BytesIO
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Event
import time
from zipfile import ZipFile, ZIP_DEFLATED
from xml.etree import ElementTree as ET
import zlib

import httpx
import psycopg
import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_application
from app.pptx import queue, worker
from app.pptx.parser import A, P, Rejected, chunks, parse
from app.pptx.worker import Worker, WorkerConfig
from scripts.development_demo import Demo, free_port
from tests.integration.test_unified import BASE, checked, headers
from tests.seed import seed
from tests.test_pptx import (SOURCE, SHA, PAGES, error, facts, local,
                             multipart, send, upload_headers)


def task_get(client, task):
    return checked(client.get(BASE + '/ppt-imports/' + task['id'], headers=headers()), 'ImportTask')


def scope(task):
    return {key: task[key] for key in ('deck_id', 'deck_version')}


def page_list(client, task, path=PAGES):
    return checked(client.get(path, params=scope(task), headers=headers()), 'PageList')


def freeze(client, task, version, page_id, terms=(), lesson='lesson-a', key='freeze'):
    return client.post(f'{BASE}/lessons/{lesson}/classrooms', headers=headers(version, key=key),
                       json=dict(scope(task), teacher_id='teacher-010c', ppt_page_id=page_id,
                                 term_refs=list(terms)))


def with_zip(edit=lambda name, data: data, extra=()):
    with ZipFile(BytesIO(SOURCE)) as original:
        output = BytesIO()
        with ZipFile(output, 'w', ZIP_DEFLATED) as result:
            for name in original.namelist():
                result.writestr(name, edit(name, original.read(name)))
            for name, data in extra:
                result.writestr(name, data)
    return output.getvalue()


def edit_xml(name, callback):
    def edit(part, data):
        if part != name:
            return data
        root = ET.fromstring(data)
        callback(root)
        return ET.tostring(root, encoding='utf-8')
    return with_zip(edit)


def assert_pages(client, task, pages):
    assert task['ppt_page_ids'] == [page['id'] for page in pages]
    assert [p['page_number'] for p in pages] == [1, 2]
    expected = [
        [('第一课：动作方向', [.1, .1, .4, .2]), ('手掌向前', [.2, .5, .5, .2])],
        [('第二课：动作节奏', [.05, .2, .6, .2]), ('缓慢重复', [.3, .6, .5, .2])],
    ]
    for page, regions in zip(pages, expected):
        assert checked(client.get(BASE + '/ppt-pages/' + page['id'], headers=headers()), 'Page') == page
        assert page['source_file_id'] == task['file_id'] and page['version'] == 1
        assert page['text'] == '\n'.join(quote for quote, _ in regions)
        assert [(r['text'], r['bbox']) for r in page['regions']] == regions
    file = checked(client.get(BASE + '/files/' + task['file_id'], headers=headers()), 'File')
    assert (file['sha256'], file['filename'], file['size_bytes']) == (SHA, 'fixture.pptx', 21994)


def test_upgrade_with_existing_queued_and_ready(db, monkeypatch):
    monkeypatch.setenv('CLASSROOM_DISPOSABLE_ROLLBACK', db.name)
    db.migrate('downgrade', '010c_001')
    seed(db)
    with TemporaryDirectory(prefix='pptx-050e-upgrade-', dir=db.cluster.path) as private:
        root = Path(private).resolve()
        settings = Settings(environment='development', dev_identity=True, database_url=db.runtime.dsn,
                            pptx_storage_root=str(root))
        with TestClient(create_application(settings)) as client:
            assert client.get('/readiness').status_code == 503
            task = checked(send(client), 'ImportTask', 202)
            old_page = client.get(BASE + '/ppt-pages/page-a', headers=headers()).json()
            historical = BASE + '/classrooms/room-a/deck'
            old_deck = checked(client.get(historical, headers=headers()), 'Deck')
            check_upgrade(db, task)
            assert client.get('/readiness').status_code == 200
            assert task_get(client, task) == task
            assert checked(client.get(BASE + '/ppt-pages/page-a', headers=headers()), 'Page') == old_page
            assert checked(client.get(historical, headers=headers()), 'Deck') == old_deck
            assert Worker(db.runtime, root, WorkerConfig(), Event()).run_once()
            ready = task_get(client, task)
            assert ready['status'] == 'ready'
            assert_pages(client, ready, page_list(client, task)['items'])


def check_upgrade(db, task):
    ident = (task['id'],)
    with db.admin.transaction() as c:
        before = c.execute('SELECT * FROM ppt_import WHERE id=%s', ident).fetchone()
        c.execute("INSERT INTO ppt_import SELECT 'duplicate',lesson_id,file_id,status,deck_id,deck_version,"
                  "error_code,attempt,lease_until,version,created_at,updated_at FROM ppt_import WHERE id=%s",
                  ident)
    assert not db.runtime.ready()
    with pytest.raises(RuntimeError, match='duplicate deck reservations'):
        db.migrate()
    with db.admin.transaction() as c:
        assert c.execute("SELECT version_num FROM public.alembic_version").fetchone()['version_num'] == '010c_001'
        c.execute("DELETE FROM ppt_import WHERE id='duplicate'")
        c.execute('UPDATE ppt_import SET attempt=-1 WHERE id=%s', ident)
    with pytest.raises(RuntimeError, match='negative attempts'):
        db.migrate()
    with db.admin.transaction() as c:
        c.execute('UPDATE ppt_import SET attempt=0 WHERE id=%s', ident)
    db.migrate()
    assert db.runtime.ready()
    with db.runtime.transaction() as c:
        after = c.execute('SELECT * FROM ppt_import WHERE id=%s', ident).fetchone()
        assert c.execute('SELECT clock_timestamp() AS now').fetchone()['now'] >= after.pop('available_at')
        assert after == before
        assert c.execute("SELECT text FROM ppt_page WHERE id='page-a'").fetchone()['text'] == 'Fictional page'
        assert c.execute("SELECT current_ppt_page_id,last_seq FROM classroom WHERE id='room-a'").fetchone() == {
            'current_ppt_page_id': 'page-a', 'last_seq': 0}
    for query, exc in [
        ('UPDATE ppt_import SET attempt=-1 WHERE id=%s', psycopg.errors.CheckViolation),
        ("INSERT INTO ppt_import(id,lesson_id,file_id,status,deck_id,deck_version) "
         "SELECT 'duplicate',lesson_id,file_id,status,deck_id,deck_version FROM ppt_import WHERE id=%s",
         psycopg.errors.UniqueViolation),
    ]:
        with pytest.raises(exc), db.runtime.transaction() as c:
            c.execute(query, ident)


def test_real_http_publish_and_freeze_versions(monkeypatch):
    demo = Demo(port=free_port())
    root = demo.path / 'pptx-050e'
    monkeypatch.setenv('CLASSROOM_PPTX_STORAGE_ROOT', str(root))
    with demo:
        root.mkdir()
        lesson, course = demo.ids['lesson'], demo.ids['course']
        prefix = f'{BASE}/lessons/{lesson}'
        env = dict(os.environ, CLASSROOM_ENV='development', CLASSROOM_DEV_IDENTITY='true',
                   CLASSROOM_DATABASE_URL=demo.runtime.dsn)
        # Only the explicit worker entry point may consume the task.
        def run_worker(*args):
            return subprocess.run([sys.executable, '-B', '-m', 'app.pptx.worker', *args],
                                  cwd=Path(__file__).resolve().parents[1],
                                  env=env,
                                  capture_output=True, timeout=20, creationflags=subprocess.CREATE_NO_WINDOW)

        with httpx.Client(base_url=f'http://127.0.0.1:{demo.port}', timeout=15, trust_env=False) as client:
            def upload(key):
                version = facts(demo.runtime, lesson)[0]
                response = client.post(prefix + '/ppt-imports', headers=upload_headers(version=version, key=key),
                                       content=multipart())
                task = checked(response, 'ImportTask', 202)
                assert task_get(client, task) == task and task['status'] == 'queued'
                assert page_list(client, task, prefix + '/ppt-pages')['items'] == []
                assert run_worker('--once').returncode == 2
                result = run_worker('--enable', '--once')
                assert result.returncode == 0 and b'ready pages=2' in result.stderr, result.stderr
                ready = task_get(client, task)
                assert ready['status'] == 'ready' and (task['version'], ready['version']) == (1, 3)
                pages = page_list(client, task, prefix + '/ppt-pages')['items']
                assert_pages(client, ready, pages)
                return ready, pages

            v1, pages1 = upload('v1')
            source = pages1[0]['regions'][1]
            with demo.admin.transaction() as c:
                c.execute("INSERT INTO term VALUES ('fixture-050e',%s,1)", (course,))
                c.execute("""INSERT INTO term_version(term_id,course_id,version,name,english,code,aliases,
                    explanation,explanation_review,inclusion,sign_resource,created_by,reviewed_by,reviewed_at)
                    VALUES ('fixture-050e',%s,1,'手掌向前','','','[]','虚构说明','confirmed','included',
                            '{"status":"missing","resource_id":null,"resource_version":null,
                             "review":"pending"}','teacher-010c','teacher-010c',now())""",
                          (course,))
                c.execute("INSERT INTO term_source VALUES ('fixture-050e',1,%s,%s,1,%s)",
                          (pages1[0]['id'], source['id'], source['text']))
            first = checked(freeze(client, v1, facts(demo.runtime, lesson)[0], pages1[0]['id'],
                                   [{'term_id': 'fixture-050e', 'term_version': 1}], lesson=lesson),
                            'Classroom', 201)
            room_path = BASE + '/classrooms/' + first['id']

            def frozen():
                values = [checked(client.get(room_path + '/' + path, headers=headers()), schema)
                          for path, schema in [('snapshot', 'Snapshot'), ('deck', 'Deck'),
                                               ('term-pack', 'TermPack')]]
                values[0].pop('server_time')
                return values

            saved = frozen()
            assert saved[0]['last_seq'] == 0 and saved[0]['current_ppt_page_id'] == pages1[0]['id']
            assert saved[1]['items'] == pages1
            assert saved[2]['entries'][0]['sources'][0]['quote'] == '手掌向前'
            v2, pages2 = upload('v2')
            assert v1['deck_id'] == v2['deck_id'] and (v1['deck_version'], v2['deck_version']) == (1, 2)
            assert not set(v1['ppt_page_ids']) & set(v2['ppt_page_ids'])
            version = facts(demo.runtime, lesson)[0]
            error(freeze(client, v2, version, pages1[0]['id'], lesson=lesson, key='mix'),
                  422, 'INVALID_REFERENCE')
            error(freeze(client, v1, version, pages2[0]['id'], lesson=lesson, key='mix-back'),
                  422, 'INVALID_REFERENCE')
            second = checked(freeze(client, v2, version, pages2[0]['id'], lesson=lesson, key='v2-room'),
                             'Classroom', 201)
            assert second['deck_version'] == 2
            assert frozen() == saved
            with pytest.raises(psycopg.errors.RaiseException), demo.admin.transaction() as c:
                c.execute("UPDATE ppt_page SET text='changed' WHERE id=%s", (pages1[0]['id'],))
            with pytest.raises(psycopg.errors.RaiseException), demo.admin.transaction() as c:
                c.execute("DELETE FROM page_region WHERE ppt_page_id=%s", (pages1[0]['id'],))
            print('050E HTTP queued v1→ready v3; 2 pages, 4 regions; deck v1/v2; old snapshot seq=0 and pack verified')
    assert not demo.path.exists() and demo.api is None and not demo.pg_started


def due(db, task, column):
    assert column in ('lease_until', 'available_at')
    with db.admin.transaction() as c:
        c.execute(f"UPDATE ppt_import SET {column}=clock_timestamp()-interval '1 second' WHERE id=%s", (task['id'],))


def internal(db, task):
    with db.runtime.transaction(snapshot=True) as c:
        return c.execute('''SELECT t.*, d.status AS deck_status,
            (SELECT count(*) FROM ppt_page p WHERE (p.deck_id,p.deck_version)=(t.deck_id,t.deck_version)) AS pages,
            (SELECT count(*) FROM page_region r JOIN ppt_page p ON p.id=r.ppt_page_id
                WHERE (p.deck_id,p.deck_version)=(t.deck_id,t.deck_version)) AS regions
            FROM ppt_import t JOIN deck_version d USING (lesson_id,deck_id,deck_version) WHERE t.id=%s''',
            (task['id'],)).fetchone()

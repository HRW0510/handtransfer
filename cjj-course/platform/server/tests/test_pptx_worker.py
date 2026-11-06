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


def test_two_workers_and_atomic_publication(db, local, monkeypatch):
    _, client, _, _ = local
    task = checked(send(client), 'ImportTask', 202)
    config = WorkerConfig()
    parsed = parse(SOURCE, config.limits)
    first = queue.claim(db.runtime, config)
    assert first['attempt'] == 1 and queue.renew(db.runtime, first, config)
    due(db, task, 'lease_until')
    with db.admin.transaction() as c:
        c.execute('SELECT id FROM ppt_import WHERE id=%s FOR UPDATE', (task['id'],))
        assert queue.claim(db.runtime, config) is None
    second = queue.claim(db.runtime, config)
    assert second['attempt'] == 2
    assert not queue.renew(db.runtime, first, config)
    assert not queue.retry_or_fail(db.runtime, first, 'OLD', config)
    assert not queue.retry_or_fail(db.runtime, first, 'OLD', config, retry=True)
    assert not queue.publish(db.runtime, first, parsed, config.limits)

    original = queue.insert_page

    def interrupt(conn, page):
        original(conn, page)
        assert task_get(client, task)['status'] == 'processing'
        assert page_list(client, task)['items'] == []
        error(freeze(client, task, 2, page['id']), 422, 'FREEZE_NOT_READY')
        error(client.get(BASE + '/ppt-pages/' + page['id'], headers=headers()), 404, 'NOT_FOUND')
        assert (internal(db, task)['pages'], internal(db, task)['regions']) == (0, 0)
        raise RuntimeError('fault after first page and regions')

    with monkeypatch.context() as m:
        m.setattr(queue, 'insert_page', interrupt)
        with pytest.raises(RuntimeError, match='fault after first'):
            queue.publish(db.runtime, second, parsed, config.limits)
    assert (internal(db, task)['pages'], internal(db, task)['regions']) == (0, 0)
    for invalid in ('page_number', 'bbox'):
        bad = deepcopy(parsed)
        if invalid == 'page_number':
            bad[1]['page_number'] = 3
        else:
            bad[0]['regions'][0]['bbox'] = [10**8, 0, 1, 1]
        with pytest.raises(Rejected, match='INVALID_PARSE_RESULT'):
            queue.publish(db.runtime, second, bad, config.limits)
    wrong_source = dict(second, file_id='file-a')
    with pytest.raises(Rejected, match='INVALID_RESERVATION'):
        queue.publish(db.runtime, wrong_source, parsed, config.limits)

    # Expire under the publisher's own transaction lock, exercising the
    # final clock guard after inserts, separately from the injected exception.
    def expire_during_insert(conn, page):
        original(conn, page)
        conn.execute("UPDATE ppt_import SET lease_until=clock_timestamp() WHERE id=%s", (task['id'],))

    with monkeypatch.context() as m:
        m.setattr(queue, 'insert_page', expire_during_insert)
        assert not queue.publish(db.runtime, second, parsed, config.limits)
    assert (internal(db, task)['pages'], internal(db, task)['regions']) == (0, 0)

    class LostCommitReply:
        @contextmanager
        def transaction(self):
            with db.runtime.transaction() as conn:
                yield conn
            raise psycopg.OperationalError('injected loss after COMMIT')

    with pytest.raises(psycopg.OperationalError, match='injected loss'):
        queue.publish(LostCommitReply(), second, parsed, config.limits)
    ready = task_get(client, task)
    assert ready['status'] == 'ready' and ready['version'] == 4
    assert_pages(client, ready, page_list(client, task)['items'])
    assert not queue.publish(db.runtime, second, parsed, config.limits)
    assert queue.claim(db.runtime, config) is None
    assert (internal(db, task)['pages'], internal(db, task)['regions']) == (2, 4)
    print('050E fault injection: attempts 1→2, stale writes rejected; rollback 0/0; lost COMMIT ready 2/4')


def test_worker_exit_backoff_and_final_crash(db, local, monkeypatch):
    _, client, root, _ = local
    task = checked(send(client), 'ImportTask', 202)
    config = WorkerConfig()
    stop = Event()
    old_worker = Worker(db.runtime, root, config, stop)

    def interrupted(*_args):
        stop.set()
        raise InterruptedError

    with monkeypatch.context() as m:
        m.setattr(worker, 'isolated_parse', interrupted)
        assert old_worker.run_once() and not old_worker.run_once()
    waiting = internal(db, task)
    assert (waiting['status'], waiting['attempt'], waiting['version'], waiting['lease_until']) == (
        'queued', 1, 3, None)
    assert (waiting['available_at'] - waiting['updated_at']).total_seconds() == pytest.approx(5, abs=.1)
    new_worker = Worker(db.runtime, root, config, Event())
    assert not new_worker.run_once()
    due(db, task, 'available_at')
    second = queue.claim(db.runtime, config)
    assert second['attempt'] == 2
    assert queue.retry_or_fail(db.runtime, second, 'RETRY_EXHAUSTED', config, retry=True)
    waiting = internal(db, task)
    assert (waiting['available_at'] - waiting['updated_at']).total_seconds() == pytest.approx(15, abs=.1)
    due(db, task, 'available_at')

    # This deliberately instrumented claimant is a real process. A marker
    # acknowledges a committed final claim before we forcibly stop the process.
    code = '''from pathlib import Path
import os
from threading import Event
from app.core.db import Database
from app.pptx.queue import claim
from app.pptx.worker import WorkerConfig
task = claim(Database(os.environ["CLASSROOM_DATABASE_URL"]), WorkerConfig())
marker = Path(os.environ["CLAIM_MARKER"])
scratch = marker.with_suffix(".tmp")
scratch.write_text(str(task["attempt"]))
scratch.replace(marker)
Event().wait(30)
'''
    marker = root / 'claim-marker'
    pythonpath = str(Path(sys.executable).parents[1] / 'Lib/site-packages')
    child = subprocess.Popen([sys._base_executable, '-B', '-c', code],
                             cwd=Path(__file__).resolve().parents[1],
                             env=dict(os.environ, CLASSROOM_DATABASE_URL=db.runtime.dsn,
                                      CLAIM_MARKER=str(marker), PYTHONPATH=pythonpath),
                             creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        deadline = time.monotonic() + 10
        while not marker.exists():
            assert child.poll() is None and time.monotonic() < deadline
            time.sleep(.025)
        assert marker.read_text() == '3'
    finally:
        child.kill()
        child.wait(timeout=10)
        marker.unlink(missing_ok=True)
    assert internal(db, task)['status'] == 'processing'
    due(db, task, 'lease_until')
    assert new_worker.run_once()
    failed = task_get(client, task)
    row = internal(db, task)
    assert (failed['status'], failed['error_code'], failed['version'], row['attempt'],
            row['lease_until'], row['deck_status']) == ('failed', 'RETRY_EXHAUSTED', 7, 3, None, 'failed')
    assert not new_worker.run_once()
    assert page_list(client, task)['items'] == []
    error(freeze(client, task, 2, 'placeholder'), 422, 'FREEZE_NOT_READY')
    # A replacement worker can consume fresh work after both failure paths.
    next_task = checked(send(client, version=2, key='after-crash'), 'ImportTask', 202)
    assert new_worker.run_once()
    assert task_get(client, next_task)['status'] == 'ready'
    print('050E backoff 5/15 s, hard stop after committed attempt 3, task v7 failed, replacement task ready')


def test_two_worker_instances_recover_lost_commit(db, local, monkeypatch):
    _, client, root, _ = local
    task = checked(send(client), 'ImportTask', 202)
    config = WorkerConfig()
    waiting, release = Event(), Event()
    old = Worker(db.runtime, root, config, Event())
    new = Worker(db.runtime, root, config, Event())
    real_publish = queue.publish

    def delayed_publish(database, claimed, parsed, limits):
        if claimed['attempt'] == 1:
            waiting.set()
            assert release.wait(15)
            assert not real_publish(database, claimed, parsed, limits)
            return False
        assert real_publish(database, claimed, parsed, limits)
        raise psycopg.OperationalError('injected lost COMMIT response')

    monkeypatch.setattr(queue, 'publish', delayed_publish)
    with ThreadPoolExecutor(2) as pool:
        stale = pool.submit(old.run_once)
        try:
            assert waiting.wait(15)
            due(db, task, 'lease_until')
            assert pool.submit(new.run_once).result(timeout=15)
        finally:
            release.set()
        assert stale.result(timeout=15)
    assert not new.run_once()
    ready = task_get(client, task)
    assert (ready['status'], ready['version']) == ('ready', 4)
    assert_pages(client, ready, page_list(client, task)['items'])
    assert (internal(db, task)['pages'], internal(db, task)['regions']) == (2, 4)


@pytest.mark.parametrize('case,code', [
    ('badzip', 'INVALID_ZIP'), ('path', 'UNSAFE_PACKAGE_PATH'),
    ('relationship_path', 'UNSAFE_PACKAGE_PATH'), ('external', 'EXTERNAL_RELATIONSHIP'),
    ('macro', 'ACTIVE_CONTENT'), ('expanded', 'ZIP_EXPANSION_LIMIT'),
    ('xmlbytes', 'XML_BYTES_LIMIT'), ('pages', 'PAGE_LIMIT'), ('digest', 'SOURCE_INTEGRITY_FAILED'),
    ('timeout', 'PARSE_TIMEOUT'), ('zero', 'NO_SLIDES'), ('dtd', 'XML_DTD_FORBIDDEN'),
    ('broken_xml', 'INVALID_XML'), ('output', 'OUTPUT_LIMIT'), ('text', 'TEXT_LIMIT'),
    ('entries', 'ZIP_ENTRY_LIMIT'), ('ratio', 'ZIP_RATIO_LIMIT'), ('depth', 'XML_DEPTH_LIMIT'),
    ('nodes', 'XML_NODE_LIMIT'), ('input', 'INPUT_LIMIT'), ('regions', 'REGION_LIMIT'),
    ('missing_target', 'MISSING_PACKAGE_PART'), ('crc', 'INVALID_ZIP'), ('hardlink', 'SOURCE_INTEGRITY_FAILED'),
    ('encrypted', 'UNSUPPORTED_ZIP_ENTRY'), ('multidisk', 'INVALID_ZIP'),
])
def test_failure_visible_and_unfreezable(db, local, monkeypatch, case, code):
    _, client, root, _ = local
    data = SOURCE
    config = WorkerConfig()
    bounded = dict(expanded=('expanded_bytes', 1), xmlbytes=('xml_bytes', 64), pages=('pages', 1),
                   output=('output_bytes', 100), text=('text_bytes', 2), entries=('entries', 1),
                   ratio=('ratio', 1), depth=('xml_depth', 2), nodes=('xml_nodes', 2),
                   input=('input_bytes', 1), regions=('regions_per_page', 1))
    if case in bounded:
        field, value = bounded[case]
        config = replace(config, limits=replace(config.limits, **{field: value}))
    elif case == 'badzip':
        data = data[:-25]
    elif case == 'path':
        data = with_zip(extra=[('../outside.xml', b'<unsafe/>')])
    elif case == 'macro':
        data = with_zip(extra=[('ppt/vbaProject.bin', b'fictional')])
    elif case in ('crc', 'encrypted', 'multidisk'):
        damaged = bytearray(data)
        central = data.index(b'PK\x01\x02')
        if case == 'crc':
            damaged[14] ^= 1
            damaged[central + 16] ^= 1
        elif case == 'encrypted':
            damaged[6] |= 1
            damaged[central + 8] |= 1
        else:
            damaged[data.rindex(b'PK\x05\x06') + 4] = 1
        data = bytes(damaged)
    elif case in ('relationship_path', 'external', 'missing_target'):
        def rel(root):
            entry = root[0]
            entry.set('Target', {'relationship_path': '../../../escaped.xml',
                                 'external': 'https://example.invalid/fictional',
                                 'missing_target': 'missing.xml'}[case])
            if case == 'external':
                entry.set('TargetMode', 'External')
        data = edit_xml('ppt/_rels/presentation.xml.rels', rel)
    elif case == 'zero':
        data = edit_xml('ppt/presentation.xml', lambda root: root.find(f'{{{P}}}sldIdLst').clear())
    elif case in ('dtd', 'broken_xml'):
        data = with_zip(lambda name, content: {
            'dtd': '<?xml version="1.0" encoding="utf-16"?><!DOCTYPE slide><slide/>'.encode('utf-16'),
            'broken_xml': b'<slide',
        }[case] if name == 'ppt/slides/slide2.xml' else content)
    elif case == 'timeout':
        config = replace(config, timeout_seconds=.001)
    task = checked(send(client, body=multipart(data=data)), 'ImportTask', 202)
    if case in ('digest', 'hardlink'):
        path, = root.glob('*.pptx')
        if case == 'digest':
            path.write_bytes(b'X' + data[1:])
        else:
            os.link(path, root / 'private-test-link')
    children = []
    if case == 'timeout':
        launch = subprocess.Popen

        def remember(*args, **kwargs):
            child = launch(*args, **kwargs)
            children.append(child)
            return child

        monkeypatch.setattr(subprocess, 'Popen', remember)
    assert Worker(db.runtime, root, config, Event()).run_once()
    failed = task_get(client, task)
    assert (failed['status'], failed['error_code'], failed['ppt_page_ids']) == ('failed', code, [])
    row = internal(db, task)
    assert (row['deck_status'], row['lease_until'], row['pages'], row['regions']) == ('failed', None, 0, 0)
    assert page_list(client, task)['items'] == []
    error(freeze(client, task, 2, 'placeholder'), 422, 'FREEZE_NOT_READY')
    if case == 'timeout':
        assert len(children) == 1 and children[0].poll() is not None
        assert len(list(root.iterdir())) == 1


def test_blank_hidden_and_unlocated_text(db, local):
    _, client, root, _ = local

    def change(part, content):
        if part not in ('ppt/presentation.xml', 'ppt/slides/slide1.xml', 'ppt/slides/slide2.xml'):
            return content
        element = ET.fromstring(content)
        if part == 'ppt/presentation.xml':
            ids = element.find(f'{{{P}}}sldIdLst')
            ids[:] = list(reversed(ids))
        else:
            tree = element.find(f'{{{P}}}cSld/{{{P}}}spTree')
            for shape in tree.findall(f'{{{P}}}sp'):
                if part.endswith('slide2.xml'):
                    tree.remove(shape)
                else:
                    prop = shape.find(f'{{{P}}}spPr')
                    prop.remove(prop.find(f'{{{A}}}xfrm'))
            if part.endswith('slide2.xml'):
                element.set('show', '0')
        return ET.tostring(element, encoding='utf-8')

    task = checked(send(client, body=multipart(data=with_zip(change))), 'ImportTask', 202)
    assert Worker(db.runtime, root, WorkerConfig(), Event()).run_once()
    ready = task_get(client, task)
    assert ready['status'] == 'ready'
    pages = page_list(client, task)['items']
    assert [page['id'] for page in pages] == ready['ppt_page_ids']
    assert [(p['page_number'], p['text'], p['regions']) for p in pages] == [
        (1, '', []), (2, '第一课：动作方向\n手掌向前', [])]
    checked(freeze(client, task, 2, pages[0]['id']), 'Classroom', 201)


def test_deflate_drains_buffered_output_at_chunk_boundary():
    data = b'a' * (64 * 1024 + 1)
    encoder = zlib.compressobj(wbits=-zlib.MAX_WBITS)
    payload = encoder.compress(data) + encoder.flush()
    blocks = list(chunks(memoryview(payload), ZIP_DEFLATED))
    assert all(len(block) <= 64 * 1024 for block in blocks)
    assert b''.join(blocks) == data

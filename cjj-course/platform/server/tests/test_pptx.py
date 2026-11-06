"""050D acceptance through the official API with harness-owned PostgreSQL."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
import hashlib
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
import time
from uuid import uuid4

from fastapi.testclient import TestClient
import httpx
import psycopg
import pytest

from app.core.config import Settings
from app.main import create_application
from app.pptx import service, storage
from app.pptx.multipart import PPTX
from scripts.development_demo import Demo, free_port
from tests.integration.test_unified import BASE, checked, headers
from tests.seed import seed


SOURCE = (Path(__file__).resolve().parents[1] / 'spikes/pptx_import_050c/fixture.pptx').read_bytes()
SHA = '81a1e8a50cc3216f79ac02e3fee8b3c0d7a19a1dcbd124ac18ff20cfea09add5'
UPLOAD = BASE + '/lessons/lesson-a/ppt-imports'
PAGES = BASE + '/lessons/lesson-a/ppt-pages'


def multipart(boundary='050d', *, data=SOURCE, name='file', filename='fixture.pptx',
              media=PPTX, ending=None):
    opening = (f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
               + (f'Content-Type: {media}\r\n' if media else '') + '\r\n').encode()
    close = f'\r\n--{boundary}--\r\n'.encode() if ending is None else ending
    return opening + data + close


def upload_headers(boundary='050d', version=1, key='upload', user='teacher-010c'):
    return dict(headers(version, user, key), **{'Content-Type': f'multipart/form-data; boundary="{boundary}"'})


def send(client, *, boundary='050d', version=1, key='upload', user='teacher-010c', body=None):
    return client.post(UPLOAD, headers=upload_headers(boundary, version, key, user),
                       content=multipart(boundary) if body is None else body)


def error(response, status, code):
    assert checked(response, 'Error', status)['error']['code'] == code


def facts(db, lesson='lesson-a'):
    with db.transaction(snapshot=True) as conn:
        row = conn.execute('''SELECT version,
            (SELECT count(*) FROM file_metadata WHERE lesson_id=l.id) AS files,
            (SELECT count(*) FROM deck_version WHERE lesson_id=l.id) AS decks,
            (SELECT count(*) FROM ppt_import WHERE lesson_id=l.id) AS tasks,
            (SELECT count(*) FROM idempotency_record WHERE scope='lesson:' || l.id AND method='POST'
             AND path LIKE '%%/ppt-imports') AS receipts
            FROM lesson l WHERE id=%s''', (lesson,)).fetchone()
        return tuple(row.values())


@pytest.fixture
def local(db):
    seed(db)
    with TemporaryDirectory(prefix='pptx-050d-', dir=db.cluster.path) as path:
        root = Path(path).resolve()
        settings = Settings(environment='development', dev_identity=True,
                            database_url=db.runtime.dsn, pptx_storage_root=str(root))
        app = create_application(settings)
        with TestClient(app, raise_server_exceptions=False) as client:
            yield app, client, root, settings
    assert not root.exists()


def assert_object(db, root, task, file):
    with db.transaction(snapshot=True) as conn:
        row = conn.execute('SELECT object_key FROM file_metadata WHERE id=%s', (file['id'],)).fetchone()
        deck = conn.execute('SELECT source_file_id,status FROM deck_version WHERE deck_id=%s AND deck_version=%s',
                            (task['deck_id'], task['deck_version'])).fetchone()
        assert deck == {'source_file_id': file['id'], 'status': 'processing'}
    path = root / row['object_key']
    assert list(root.iterdir()) == [path]
    assert file['size_bytes'] == path.stat().st_size == len(SOURCE) == 21994
    assert file['sha256'] == hashlib.sha256(path.read_bytes()).hexdigest() == SHA
    return path


def test_tcp_parallel_upload_and_restart(monkeypatch):
    demo = Demo(port=free_port())
    root = demo.path / 'pptx-050d'
    monkeypatch.setenv('CLASSROOM_PPTX_STORAGE_ROOT', str(root))
    with demo:
        root.mkdir()
        lesson = demo.ids['lesson']
        path = BASE + '/lessons/' + lesson + '/ppt-imports'
        before = facts(demo.runtime, lesson)
        with httpx.Client(base_url=f'http://127.0.0.1:{demo.port}', timeout=15) as client:
            barrier = Barrier(2, timeout=10)

            def upload(boundary):
                barrier.wait()
                return client.post(path, headers=upload_headers(boundary, before[0]),
                                   content=multipart(boundary))

            with ThreadPoolExecutor(2) as pool:
                first, second = pool.map(upload, ('tcp-A', 'tcp-B'))
            task = checked(first, 'ImportTask', 202)
            assert checked(second, 'ImportTask', 202) == task
            assert {first.headers.get('idempotency-replayed'), second.headers.get('idempotency-replayed')} == {None, 'true'}
            assert task['status'] == 'queued' and task['version'] == 1 and task['deck_version'] == 1
            assert task['ppt_page_ids'] == [] and task['error_code'] is None
            task_url = BASE + '/ppt-imports/' + task['id']
            file_url = BASE + '/files/' + task['file_id']
            assert checked(client.get(task_url, headers=headers()), 'ImportTask') == task
            file = checked(client.get(file_url, headers=headers()), 'File')
            assert file['filename'] == 'fixture.pptx' and file['media_type'] == PPTX and file['lesson_id'] == lesson
            assert_object(demo.runtime, root, task, file)
            assert facts(demo.runtime, lesson) == tuple(value + 1 for value in before)
            demo.stop_api()
            demo.start_api()
            assert checked(client.get(task_url, headers=headers()), 'ImportTask') == task
            replay = upload_headers('restart', before[0])
            response = client.post(path, headers=replay, content=multipart('restart'))
            assert checked(response, 'ImportTask', 202) == task
            assert response.headers['idempotency-replayed'] == 'true'
            assert facts(demo.runtime, lesson) == tuple(value + 1 for value in before)
            assert_object(demo.runtime, root, task, file)
            print(f'050D HTTP POST=202 replay=202 GET task/file=200 status=queued '
                  f'lesson={before[0]}->{before[0] + 1} task={task["version"]} '
                  f'deck={task["deck_version"]} bytes={file["size_bytes"]} sha256={file["sha256"]}')
    assert not demo.path.exists() and demo.api is None and not demo.pg_started


def test_fingerprint_cas_and_next_deck(db, local):
    _, client, root, _ = local
    raw = multipart(filename=' Cafe\u0301.PPTX ', media='APPLICATION/OCTET-STREAM')
    original = checked(send(client, body=raw), 'ImportTask', 202)
    replay = send(client, boundary='new--', body=multipart('new--', filename='Café.PPTX', media=None))
    assert checked(replay, 'ImportTask', 202) == original
    assert replay.headers['idempotency-replayed'] == 'true'
    for response in (
        send(client, body=multipart(data=SOURCE + b'changed', filename='Café.PPTX', media=None)),
        send(client, body=multipart(filename='other.pptx', media=None)),
        send(client, body=multipart(filename='Café.PPTX')),
        client.post(UPLOAD, headers=upload_headers() | {'If-Match': '"01"'}, content=raw),
        send(client, version=2, body=raw),
    ):
        error(response, 409, 'IDEMPOTENCY_CONFLICT')
    error(send(client, key='stale'), 409, 'VERSION_CONFLICT')
    assert facts(db.runtime) == (2, 2, 2, 1, 1) and len(list(root.iterdir())) == 1

    barrier = Barrier(2, timeout=10)

    def upload(key):
        barrier.wait()
        return send(client, version=2, key=key)

    with ThreadPoolExecutor(2) as pool:
        responses = sorted(pool.map(upload, ('race1', 'race2')), key=lambda response: response.status_code)
    new = checked(responses[0], 'ImportTask', 202)
    error(responses[1], 409, 'VERSION_CONFLICT')
    assert (new['deck_id'], new['deck_version']) == (original['deck_id'], 2)
    assert facts(db.runtime) == (3, 3, 3, 2, 2)
    assert len(list(root.iterdir())) == 2 and not list(root.glob('*.part'))


def test_preflight_and_revocation(db, local, monkeypatch):
    app, client, root, settings = local

    async def never_read(path, request_headers):
        async def body():
            pytest.fail('preflight read the request body')
            yield b''

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as cl:
            return await cl.post(path, headers=request_headers, content=body())

    valid = upload_headers()
    cases = [
        (UPLOAD, {k: v for k, v in valid.items() if k != 'X-Development-User'}, 401, 'UNAUTHENTICATED'),
        (UPLOAD, {k: v for k, v in valid.items() if k != 'X-CSRF-Token'}, 403, 'CSRF_FAILED'),
        (UPLOAD, {k: v for k, v in valid.items() if k != 'If-Match'}, 428, 'PRECONDITION_REQUIRED'),
        (UPLOAD, {k: v for k, v in valid.items() if k != 'Idempotency-Key'}, 428, 'PRECONDITION_REQUIRED'),
        (UPLOAD, valid | {'If-Match': '1'}, 400, 'BAD_REQUEST'),
        (UPLOAD, valid | {'Idempotency-Key': ' '}, 400, 'BAD_REQUEST'),
        (UPLOAD, [*valid.items(), ('If-Match', '"1"')], 400, 'BAD_REQUEST'),
        (UPLOAD, valid | {'Content-Length': '+123'}, 400, 'BAD_REQUEST'),
        (UPLOAD, valid | {'Content-Type': 'multipart/form-data; boundary=x; boundary=y'}, 400, 'BAD_REQUEST'),
        (UPLOAD, valid | {'Content-Encoding': 'gzip'}, 415, 'UNSUPPORTED_MEDIA'),
        (UPLOAD, valid | {'Content-Length': str(settings.pptx_max_body_bytes + 1)}, 413, 'FILE_TOO_LARGE'),
        (UPLOAD + '?unexpected=1', valid, 400, 'BAD_REQUEST'),
        (UPLOAD, upload_headers(user='student-010c'), 403, 'FORBIDDEN'),
        (UPLOAD.replace('lesson-a', 'missing'), valid, 404, 'NOT_FOUND'),
    ]
    for path, request_headers, status, code in cases:
        error(asyncio.run(never_read(path, request_headers)), status, code)
    assert facts(db.runtime) == (1, 1, 1, 0, 0) and not list(root.iterdir())

    task = checked(send(client), 'ImportTask', 202)
    accept = service.accept

    def revoke_then_accept(*args):
        with db.admin.transaction() as conn:
            conn.execute("UPDATE course_member SET revoked_at=now() WHERE course_id='course-a' AND user_id='teacher-010c'")
        return accept(*args)

    monkeypatch.setattr(service, 'accept', revoke_then_accept)
    error(send(client), 404, 'NOT_FOUND')
    error(client.get(BASE + '/ppt-imports/' + task['id'], headers=headers()), 404, 'NOT_FOUND')
    error(client.get(BASE + '/files/' + task['file_id'], headers=headers()), 404, 'NOT_FOUND')
    assert facts(db.runtime) == (2, 2, 2, 1, 1) and len(list(root.iterdir())) == 1
    assert not list(root.glob('*.part'))


def test_stream_framing_and_limits(db, local):
    _, client, root, settings = local
    for body, status, code in (
        (multipart(data=b''), 422, 'VALIDATION_ERROR'),
        (multipart(name='other'), 422, 'VALIDATION_ERROR'),
        (multipart(filename='../evil.pptx'), 422, 'VALIDATION_ERROR'),
        (multipart(filename='fixture.zip'), 415, 'UNSUPPORTED_MEDIA'),
        (multipart(media='text/plain'), 415, 'UNSUPPORTED_MEDIA'),
        (multipart(data=b'invalid zip'), 415, 'UNSUPPORTED_MEDIA'),
        (b'--050d--\r\n', 422, 'VALIDATION_ERROR'),
        (multipart(ending=b'\r\n--050d\r\n') + multipart()[8:], 422, 'VALIDATION_ERROR'),
        (multipart(ending=b''), 400, 'BAD_REQUEST'),
        (multipart() + b'extra', 400, 'BAD_REQUEST'),
        (multipart().replace(b'Content-Type:', b'Content-Type: text/plain\r\nContent-Type:'), 400, 'BAD_REQUEST'),
    ):
        error(send(client, body=body), status, code)

    for config, code in (
        ({'pptx_max_file_bytes': len(SOURCE) - 1}, 'FILE_TOO_LARGE'),
        ({'pptx_max_body_bytes': len(multipart()) - 1}, 'FILE_TOO_LARGE'),
        ({'pptx_max_part_header_bytes': 64}, 'FILE_TOO_LARGE'),
        ({'pptx_max_parts': 0}, 'VALIDATION_ERROR'),
    ):
        app = create_application(replace(settings, **config))

        async def chunked():
            async def stream():
                for offset in range(0, len(multipart()), 113):
                    yield multipart()[offset:offset + 113]
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as cl:
                return await cl.post(UPLOAD, headers=upload_headers(), content=stream())

        error(asyncio.run(chunked()), 422 if code == 'VALIDATION_ERROR' else 413, code)
    assert facts(db.runtime) == (1, 1, 1, 0, 0) and not list(root.iterdir())

    async def fragmented():
        payload = SOURCE + b'\r\n--050d---embedded'
        body = multipart(data=payload)[:-2]

        async def stream():
            for offset in range(0, len(body), 17):
                yield body[offset:offset + 17]

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=create_application(settings)),
                                     base_url='http://test') as cl:
            task = checked(await cl.post(UPLOAD, headers=upload_headers(), content=stream()), 'ImportTask', 202)
            file = checked(await cl.get(BASE + '/files/' + task['file_id'], headers=headers()), 'File')
            assert file['sha256'] == hashlib.sha256(payload).hexdigest()

    asyncio.run(fragmented())
    assert facts(db.runtime) == (2, 2, 2, 1, 1) and not list(root.glob('*.part'))


def test_disconnect_and_receive_timeout(db, local):
    _, _, root, settings = local

    async def interrupted(disconnect):
        app = create_application(replace(settings, pptx_receive_seconds=1))
        transport = httpx.ASGITransport(app=app)

        if disconnect:
            async def disconnected(scope, receive, send):
                consumed = False

                async def next_message():
                    nonlocal consumed
                    if not consumed:
                        consumed = True
                        return {'type': 'http.request', 'body': multipart()[:1000], 'more_body': True}
                    return {'type': 'http.disconnect'}

                await app(scope, next_message, send)
            transport = httpx.ASGITransport(app=disconnected)

        async def stalled():
            yield multipart()[:1000]
            await asyncio.sleep(30)

        async with httpx.AsyncClient(transport=transport, base_url='http://test') as cl:
            return await cl.post(UPLOAD, headers=upload_headers(), content=stalled())

    for disconnect in (True, False):
        error(asyncio.run(interrupted(disconnect)), 400, 'BAD_REQUEST')
        assert facts(db.runtime) == (1, 1, 1, 0, 0) and not list(root.iterdir())


def test_storage_unavailable_and_rollback(db, local, monkeypatch):
    _, client, root, settings = local
    for path in ('', str(root / 'missing'), 'relative'):
        with TestClient(create_application(replace(settings, pptx_storage_root=path))) as unavailable:
            error(send(unavailable), 503, 'TEMPORARILY_UNAVAILABLE')

    def disk_full(*args):
        raise OSError('private disk error')

    with monkeypatch.context() as patch:
        patch.setattr(storage.Stage, 'write', disk_full)
        error(send(client), 503, 'TEMPORARILY_UNAVAILABLE')
        assert not list(root.iterdir())

    reserve = service.reserve

    def rollback(*args):
        reserve(*args)
        assert len(list(root.glob('*.pptx'))) == 1
        raise psycopg.OperationalError('forced rollback after promotion and DB writes')

    with monkeypatch.context() as patch:
        patch.setattr(service, 'reserve', rollback)
        error(send(client), 503, 'TEMPORARILY_UNAVAILABLE')
        assert facts(db.runtime) == (1, 1, 1, 0, 0) and not list(root.iterdir())
    checked(send(client), 'ImportTask', 202)


@pytest.mark.parametrize('committed', [False, True])
def test_unknown_commit_and_collector(db, local, monkeypatch, committed):
    app, client, root, settings = local
    original = app.state.db.transaction

    @contextmanager
    def lose_commit(*, snapshot=False):
        with original(snapshot=snapshot) as conn:
            yield conn
            if not snapshot and not committed:
                raise psycopg.OperationalError('connection lost before commit')
        if not snapshot:
            raise psycopg.OperationalError('connection lost after commit')

    with monkeypatch.context() as patch:
        patch.setattr(app.state.db, 'transaction', lose_commit)
        error(send(client), 503, 'TEMPORARILY_UNAVAILABLE')
    [candidate] = list(root.iterdir())
    assert candidate.suffix == '.pptx' and hashlib.sha256(candidate.read_bytes()).hexdigest() == SHA
    assert facts(db.runtime) == ((2, 2, 2, 1, 1) if committed else (1, 1, 1, 0, 0))
    with db.runtime.transaction() as conn:
        scope = storage.storage_scope(conn)
    other = root / ('050d-' + '0' * 32 + '-' + uuid4().hex + '.pptx')
    other.touch()
    foreign = root / 'keep.pptx'
    foreign.touch()
    fresh = root / (scope + uuid4().hex + '.pptx')
    fresh.touch()
    stale = root / (scope + uuid4().hex + '.part')
    stale.touch()
    with db.runtime.transaction() as conn:
        active = storage.Stage(root, scope, len(SOURCE), conn)
    active.write(SOURCE)
    locked = root / (scope + uuid4().hex + '.pptx')
    locked.touch()
    old = time.time() - 120
    for path in (candidate, other, foreign, stale, active.path, locked):
        os.utime(path, (old, old))
    try:
        with pytest.raises(ValueError):
            storage.collect_orphans(db.runtime, settings, root=root.parent, grace_seconds=60)
        with pytest.raises(ValueError):
            storage.collect_orphans(db.runtime, settings, root=root, grace_seconds=0)
        with db.runtime.transaction() as conn:
            storage.key_lock(conn, locked.stem)
            removed = storage.collect_orphans(db.runtime, settings, root=root, grace_seconds=60)
            assert removed == {'part': 1, 'pptx': int(not committed)}
            assert locked.exists()
        assert active.path.exists() and other.exists() and foreign.exists() and fresh.exists()
        assert not stale.exists() and candidate.exists() == committed
        assert storage.collect_orphans(db.runtime, settings, root=root, grace_seconds=60) == {'part': 0, 'pptx': 1}
    finally:
        active.close()
    result = send(client)
    task = checked(result, 'ImportTask', 202)
    assert result.headers.get('idempotency-replayed') == ('true' if committed else None)
    assert checked(client.get(BASE + '/ppt-imports/' + task['id'], headers=headers()), 'ImportTask') == task
    assert not list(root.glob('*.part')) and facts(db.runtime) == (2, 2, 2, 1, 1)


def test_ready_pagination_scope_and_frozen_history(db, local):
    _, client, _, _ = local
    frozen_url = BASE + '/classrooms/room-a/deck'
    frozen = checked(client.get(frozen_url, headers=headers(user='student-010c')), 'Deck')
    assert frozen['items'][0]['id'] == 'page-a'
    task = checked(send(client), 'ImportTask', 202)
    queued = {'deck_id': task['deck_id'], 'deck_version': task['deck_version']}
    with db.admin.transaction() as conn:
        conn.execute("""INSERT INTO ppt_page(id,lesson_id,deck_id,deck_version,page_number,text,source_file_id)
            VALUES ('unpublished','lesson-a',%s,%s,1,'unpublished',%s)""",
            (task['deck_id'], task['deck_version'], task['file_id']))
        conn.execute("""INSERT INTO deck_version(lesson_id,deck_id,deck_version,source_file_id,status)
            VALUES ('lesson-a','deck-a',2,'file-a','ready')""")
        conn.execute("""INSERT INTO ppt_page(id,lesson_id,deck_id,deck_version,page_number,text,source_file_id)
            VALUES ('a-last','lesson-a','deck-a',2,3,'last','file-a'),
                   ('z-first','lesson-a','deck-a',2,1,'first','file-a'),
                   ('middle','lesson-a','deck-a',2,2,'middle','file-a')""")
        conn.execute("UPDATE course_member SET revoked_at=now() WHERE course_id='course-b' AND user_id='teacher-010c'")
    def get(path, **params):
        return client.get(path, params=params, headers=headers())

    for missing in ({}, {'deck_id': 'deck-a'}, {'deck_version': 2}):
        error(get(PAGES, **missing), 422, 'VALIDATION_ERROR')
    error(get(PAGES, deck_id='deck-b', deck_version=1), 404, 'NOT_FOUND')
    error(get(BASE + '/files/file-b'), 404, 'NOT_FOUND')
    error(get(BASE + '/ppt-pages/page-b'), 404, 'NOT_FOUND')
    error(get(BASE + '/ppt-pages/unpublished'), 404, 'NOT_FOUND')
    error(client.get(BASE + '/ppt-pages/page-a', headers=headers(user='student-010c')), 403, 'FORBIDDEN')
    assert checked(get(PAGES, **queued), 'PageList') == {'items': [], 'next_cursor': None}
    task_url = BASE + '/ppt-imports/' + task['id']
    assert checked(get(task_url), 'ImportTask')['ppt_page_ids'] == []
    ready = {'deck_id': 'deck-a', 'deck_version': 2}
    first = checked(get(PAGES, **ready, limit=1), 'PageList')
    assert [page['id'] for page in first['items']] == ['z-first']
    cursor = first['next_cursor']
    second = checked(get(PAGES, **ready, limit=2, cursor=cursor), 'PageList')
    assert [page['id'] for page in second['items']] == ['middle', 'a-last']
    assert second['next_cursor'] is None
    error(get(PAGES, deck_id='deck-a', deck_version=1, cursor=cursor), 400, 'BAD_REQUEST')
    error(get(PAGES, **queued, cursor=cursor), 400, 'BAD_REQUEST')
    error(get(PAGES, **ready, cursor='not-a-cursor'), 400, 'BAD_REQUEST')
    page = checked(get(BASE + '/ppt-pages/page-a'), 'Page')
    assert page['source_file_id'] == 'file-a' and page['regions'][0]['bbox'] == [0, 0, 1, 1]
    assert checked(client.get(frozen_url, headers=headers(user='student-010c')), 'Deck') == frozen

    # Seed the future worker's terminal state to verify poll projection.
    with db.admin.transaction() as conn:
        conn.execute("UPDATE deck_version SET status='ready' WHERE deck_id=%s", (task['deck_id'],))
        conn.execute("UPDATE ppt_import SET status='ready',version=2 WHERE id=%s", (task['id'],))
    assert checked(get(task_url), 'ImportTask')['ppt_page_ids'] == ['unpublished']
    assert checked(send(client), 'ImportTask', 202) == task

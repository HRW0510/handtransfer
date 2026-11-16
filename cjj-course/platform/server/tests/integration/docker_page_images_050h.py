"""Run 050H HTTP acceptance against a fresh, dedicated 090A Compose project."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import subprocess
import time
from uuid import UUID, uuid4
from zipfile import ZipFile

import httpx

from scripts.prepare_page_images import prepare
from tests.integration.test_unified import BASE, checked, headers

ROOT = Path(__file__).resolve().parents[4]
TEACHER, STUDENT = 'teacher-010c', 'student-010c'
PUBLISH = {'Content-Type': 'application/zip', 'X-CSRF-Token': 'development-placeholder'}


def altered(bundle, change):
    with ZipFile(BytesIO(bundle)) as package:
        files = {name: package.read(name) for name in package.namelist()}
    manifest = json.loads(files['manifest.json'])
    change(manifest, files)
    files['manifest.json'] = json.dumps(manifest)
    output = BytesIO()
    with ZipFile(output, 'w') as package:
        for name, content in files.items():
            package.writestr(name, content)
    return output.getvalue()


def run(args):
    env = dict(os.environ, DEMO_WEB_PORT=str(args.port), DEMO_SECRET_DIR=f'.demo090a/{args.project}')

    def docker(*command, stdin=None):
        return subprocess.run(['docker', 'compose', '-p', args.project, *command], cwd=ROOT, env=env,
                              input=stdin, text=True, encoding='utf-8', stdout=subprocess.PIPE,
                              check=True, timeout=120).stdout.strip()

    def sql(command):
        return docker('exec', '-T', 'db', 'sh', '-c',
                      'PGPASSWORD="$(cat /run/secrets/admin_password)" psql -XAt -v ON_ERROR_STOP=1 '
                      '-U classroom_admin -d classroom_demo', stdin=command + '\n')

    assert docker('port', 'web', '8080') == f'127.0.0.1:{args.port}'
    seed = json.loads(docker('logs', '--no-log-prefix', 'init').splitlines()[-1])
    assert seed['migration'] == '050h_001'
    evidence = {'project': args.project, 'port': args.port, 'migration': seed['migration'], 'requests': []}
    with httpx.Client(base_url=f'http://127.0.0.1:{args.port}', timeout=25, trust_env=False) as client:
        def request(label, method, path, status, schema, *, actor=TEACHER, code=None, **kwargs):
            sent = headers(user=actor) if actor else {}
            sent.update(kwargs.pop('headers', {}))
            response = client.request(method, BASE + path, headers=sent, **kwargs)
            assert response.status_code == status, (label, response.status_code, response.text[:500])
            row = dict(case=label, method=method, path=BASE + path, actor=actor, status=status,
                       request_id=response.headers['x-request-id'], cache_control=response.headers['cache-control'],
                       content_type=response.headers['content-type'])
            if schema == 'PNG':
                assert row['cache_control'] == 'private, no-store'
                assert row['content_type'] == 'image/png'
                assert response.headers['x-content-type-options'] == 'nosniff'
                row.update(bytes=len(response.content), sha256=sha256(response.content).hexdigest())
                value = row['sha256']
            else:
                value = checked(response, schema, status)
                if code:
                    assert value['error']['code'] == code
                    row['error'] = code
            evidence['requests'].append(row)
            return value

        def write(path, version, data, schema, label):
            return request(label, 'POST', path, 201, schema, headers=headers(version), json=data)

        def upload(lesson, directory):
            source = directory / 'fixture.pptx'
            version = request('lesson version', 'GET', f'/lessons/{lesson}', 200, 'Lesson')['version']
            prefix = f'/lessons/{lesson}/ppt-imports'
            queued = request('PPTX upload', 'POST', prefix, 202, 'ImportTask', headers=headers(version),
                             files={'file': ('fixture.pptx', source.read_bytes(), 'application/octet-stream')})
            for _ in range(100):
                reply = client.get(f'{BASE}/ppt-imports/{queued["id"]}', headers=headers())
                task = checked(reply, 'ImportTask')
                if task['status'] == 'ready':
                    break
                assert task['status'] in ('queued', 'processing'), task
                time.sleep(.2)
            else:
                raise AssertionError('Import worker did not publish the deck')
            evidence['requests'].append(dict(case='worker ready', method='GET', path=reply.request.url.path,
                                             status=reply.status_code, request_id=reply.headers['x-request-id'],
                                             task=task))
            file = request('source metadata', 'GET', f'/files/{task["file_id"]}', 200, 'File')
            record = json.loads((directory / 'export.json').read_text(encoding='utf-8-sig'))
            bundle = prepare(source, record, directory / 'frames', task, file)
            scope = {key: task[key] for key in ('deck_id', 'deck_version')}
            version = request('lesson version', 'GET', f'/lessons/{lesson}', 200, 'Lesson')['version']
            room = write(f'/lessons/{lesson}/classrooms', version,
                         dict(scope, teacher_id=TEACHER, ppt_page_id=task['ppt_page_ids'][0], term_refs=[]),
                         'Classroom', 'freeze ready deck')['id']
            return task, room, bundle, [page['sha256'] for page in record['pages']]

        def publish(label, task, data, status=200, code=None, *, actor=TEACHER, lesson=None, extra=PUBLISH):
            lesson = lesson or task['lesson_id']
            path = f'/lessons/{lesson}/ppt-imports/{task["id"]}/page-images'
            return request(label, 'POST', path, status, 'PageImagePublication' if status == 200 else 'Error',
                           code=code, content=data, actor=actor, headers=extra)

        def image(label, room, page, status=200, actor=TEACHER):
            code = {401: 'UNAUTHENTICATED', 404: 'NOT_FOUND'}.get(status)
            return request(label, 'GET', f'/classrooms/{room}/ppt-pages/{page}/image',
                           status, 'PNG' if status == 200 else 'Error', actor=actor, code=code)

        first, old_room, bundle, hashes = upload('demo045-lesson', args.v1)
        p1, p2 = first['ppt_page_ids']
        second, new_room, v2, hashes2 = upload('demo045-lesson', args.v2)
        q1, q2 = second['ppt_page_ids']
        assert first['deck_id'] == second['deck_id'] and first['deck_version'] + 1 == second['deck_version']
        assert hashes[0] != hashes2[0]
        course_id = str(uuid4())
        sql(f"""INSERT INTO classroom_v1.course (id,owner_teacher_id,title)
            VALUES ('{course_id}','teacher-010c','050H course without student');
            INSERT INTO classroom_v1.course_member (course_id,user_id,role)
            VALUES ('{course_id}','teacher-010c','teacher');""")
        course = request('separate course', 'GET', f'/courses/{course_id}', 200, 'Course')
        lesson = write(f'/courses/{course_id}/lessons', course['version'],
                       {'title': '050H separate lesson', 'planned_minutes': 30}, 'Lesson', 'separate lesson')['id']
        other, other_room, other_bundle, _ = upload(lesson, args.v1)
        o1 = other['ppt_page_ids'][0]

        text = request('existing seed text', 'GET',
                       f'/classrooms/{seed["classroom"]}/ppt-pages/demo045-page1', 200, 'Page', actor=STUDENT)
        image('seed deck with no images', seed['classroom'], 'demo045-page1', 404, STUDENT)
        image('old frozen deck before backfill', old_room, p1, 404)
        publish('cross lesson publish', first, bundle, 404, 'NOT_FOUND', lesson=lesson)
        publish('non-owner publish', first, bundle, 403, 'FORBIDDEN', actor=STUDENT)
        publish('anonymous publish', first, bundle, 401, 'UNAUTHENTICATED', actor=None)
        publish('missing CSRF', first, bundle, 403, 'CSRF_FAILED', extra={'Content-Type': 'application/zip'})
        publish('cross-version bundle', second, bundle, 422, 'INVALID_REFERENCE')
        publish('wrong source', first, altered(bundle, lambda m, _: m.update(source_sha256='0' * 64)),
                422, 'INVALID_REFERENCE')
        publish('reordered pages', first, altered(bundle, lambda m, _: m['pages'].reverse()),
                422, 'INVALID_REFERENCE')
        publish('missing image', first, altered(bundle, lambda _, f: f.pop('2.png')), 422, 'VALIDATION_ERROR')

        bad_page = str(UUID(p2))
        sql("""CREATE FUNCTION public.fail_050h_image() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN PERFORM pg_sleep(3); RAISE EXCEPTION '050H simulated write failure'; END; $$;
            CREATE TRIGGER fail_050h_image BEFORE INSERT ON classroom_v1.ppt_page_image
            FOR EACH ROW WHEN (NEW.page_id = '%s') EXECUTE FUNCTION public.fail_050h_image();""" % bad_page)
        try:
            with ThreadPoolExecutor() as pool:
                pending = pool.submit(publish, 'DB write failure on second page', first, bundle, 500, 'INTERNAL_ERROR')
                for _ in range(15):
                    if sql("SELECT count(*) FROM pg_stat_activity WHERE wait_event='PgSleep' "
                           "AND usename='classroom_runtime';") == '1':
                        break
                    time.sleep(.05)
                else:
                    raise AssertionError('Did not observe the publication transaction in progress')
                image('first page while second insert is in progress', old_room, p1, 404)
                image('second page while second insert is in progress', old_room, p2, 404)
                pending.result()
        finally:
            sql('DROP TRIGGER fail_050h_image ON classroom_v1.ppt_page_image; DROP FUNCTION public.fail_050h_image();')
        counts = sql('SELECT (SELECT count(*) FROM classroom_v1.ppt_image_publication), '
                     '(SELECT count(*) FROM classroom_v1.ppt_page_image);')
        assert counts == '0|0'
        evidence['after_rollback'] = {'publications': 0, 'images': 0}
        image('first page after rollback', old_room, p1, 404)
        image('second page after rollback', old_room, p2, 404)

        with ThreadPoolExecutor() as pool:
            one = pool.submit(publish, 'publish attempt A', first, bundle)
            two = pool.submit(publish, 'publish attempt B', first, altered(bundle, lambda *_: None))
            result = one.result()
            assert result == two.result()
        evidence['publication_v1'] = result
        assert result == publish('same content retry', first, bundle)
        def overwrite(manifest, files):
            files['1.png'] = files['2.png']
            manifest['pages'][0]['sha256'] = manifest['pages'][1]['sha256']
        publish('reject overwrite', first, altered(bundle, overwrite), 409, 'INVALID_STATE')
        for i, page in enumerate((p1, p2)):
            assert image(f'v1 teacher page {i + 1}', old_room, page) == hashes[i]
            assert image(f'v1 student page {i + 1}', old_room, page, actor=STUDENT) == hashes[i]
        image('anonymous read', old_room, p1, 401, None)
        evidence['publication_v2'] = publish('publish v2', second, v2)
        assert image('v2 teacher page 1', new_room, q1) == hashes2[0]
        assert image('v2 student page 2', new_room, q2, actor=STUDENT) == hashes2[1]
        image('v2 page via v1 classroom', old_room, q1, 404)
        image('v1 page via v2 classroom', new_room, p1, 404, STUDENT)
        publish('publish another lesson', other, other_bundle)
        assert image('other lesson teacher', other_room, o1) == hashes[0]
        image('student outside course', other_room, o1, 404, STUDENT)
        image('cross lesson image', old_room, o1, 404)
        image('seed classroom cross deck', seed['classroom'], p1, 404, STUDENT)
        assert image('old classroom keeps v1', old_room, p1) == hashes[0]
        assert text == request('existing seed text after publishing', 'GET',
                               f'/classrooms/{seed["classroom"]}/ppt-pages/demo045-page1', 200, 'Page', actor=STUDENT)
        sql("UPDATE classroom_v1.course_member SET revoked_at=now() WHERE "
            "course_id='demo045-course' AND user_id='student-010c';")
        image('revoked student v1', old_room, p1, 404, STUDENT)
        image('revoked student v2', new_room, q1, 404, STUDENT)
        assert image('teacher after student revocation', old_room, p1) == hashes[0]

        services = ('db', 'api', 'worker', 'web')
        before = {name: docker('ps', '-q', name) for name in services}
        docker('up', '-d', '--force-recreate', '--wait', '--wait-timeout', '90')
        after = {name: docker('ps', '-q', name) for name in services}
        assert all(before[name] and after[name] and before[name] != after[name] for name in services)
        evidence['recreated'] = {name: {'before': before[name], 'after': after[name]} for name in services}
        for room_id, pages, expected in ((old_room, (p1, p2), hashes), (new_room, (q1, q2), hashes2)):
            for page, digest in zip(pages, expected):
                assert image('PNG after container recreation', room_id, page) == digest
        image('revocation after container recreation', old_room, p1, 404, STUDENT)
        assert result == publish('retry after container recreation', first, bundle)
    return evidence


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', required=True)
    parser.add_argument('--port', required=True, type=int)
    for name in ('v1', 'v2', 'out'):
        parser.add_argument('--' + name, type=Path, required=True)
    args = parser.parse_args()
    if not re.fullmatch(r'cjj-050h-[a-z0-9-]+', args.project) or not 1024 <= args.port <= 65535 or args.port == 8080:
        parser.error('Use a dedicated cjj-050h-* Compose project and a nondefault port')
    if args.out.exists():
        parser.error('The evidence file already exists')
    evidence = run(args)
    with args.out.open('x', encoding='utf-8') as handle:
        json.dump(evidence, handle, indent=2, ensure_ascii=False)
        handle.write('\n')


if __name__ == '__main__':
    main()

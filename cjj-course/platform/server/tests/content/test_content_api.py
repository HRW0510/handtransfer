from concurrent.futures import ThreadPoolExecutor
import copy
import threading

from fastapi.testclient import TestClient
from seed import publication


PREFIX = '/api/classroom/v1'
TEACHER = {'X-Development-User': 'teacher-010c'}
STUDENT = {'X-Development-User': 'student-010c'}
OTHER = {'X-Development-User': 'other-teacher'}
OUTSIDER = {'X-Development-User': 'outsider-010c'}


def write_headers(version=1, key='write-key', actor=TEACHER):
    return actor | {
        'If-Match': f'"{version}"',
        'Idempotency-Key': key,
        'X-CSRF-Token': 'fictional-csrf',
    }


def quiz_body(title='Quiz', **changes):
    body = {
        'title': title,
        'instruction': 'Read',
        'content': 'Example',
        'code': '',
        'steps': [{'id': 'step-1', 'text': 'Do it'}],
        'ppt_page_ids': ['page-a'],
    }
    body.update(changes)
    return body


def add_lesson(db, lesson_id='lesson-a2', course_id='course-a'):
    with db.admin.transaction() as conn:
        conn.execute("INSERT INTO lesson(id,course_id,title,planned_minutes) VALUES (%s,%s,'Extra',20)",
                     (lesson_id, course_id))


def add_quiz(db, quiz_id, lesson_id='lesson-a'):
    with db.admin.transaction() as conn:
        conn.execute('INSERT INTO quiz(id,lesson_id,current_version) VALUES (%s,%s,1)', (quiz_id, lesson_id))
        conn.execute("""INSERT INTO quiz_version
            (quiz_id,lesson_id,version,title,instruction,content,code,steps)
            VALUES (%s,%s,1,%s,'Read','Example','','[]')""", (quiz_id, lesson_id, quiz_id))


def test_member_owner_and_unauthenticated_reads(client, check_response):
    response = client.get(PREFIX + '/courses', headers=TEACHER)
    check_response('listCourses', response)
    assert [item['id'] for item in response.json()['items']] == ['course-a', 'course-b']

    for headers in (TEACHER, STUDENT, OTHER):
        response = client.get(PREFIX + '/courses/course-a', headers=headers)
        check_response('getCourse', response)
        assert response.status_code == 200
        response = client.get(PREFIX + '/lessons/lesson-a', headers=headers)
        check_response('getLesson', response)
        assert response.status_code == 200
        response = client.get(PREFIX + '/courses/course-a/lessons', headers=headers)
        check_response('listLessons', response)
        assert response.status_code == 200

    response = client.get(PREFIX + '/courses', headers=OUTSIDER)
    check_response('listCourses', response)
    assert response.json() == {'items': [], 'next_cursor': None}
    response = client.get(PREFIX + '/courses/course-a', headers=OUTSIDER)
    check_response('getCourse', response)
    assert response.status_code == 404
    response = client.get(PREFIX + '/lessons/lesson-a', headers=OUTSIDER)
    check_response('getLesson', response)
    assert response.status_code == 404
    response = client.get(PREFIX + '/courses/course-a/lessons', headers=OUTSIDER)
    check_response('listLessons', response)
    assert response.status_code == 404

    for headers, expected in ((TEACHER, 200), (STUDENT, 403), (OTHER, 403), (OUTSIDER, 404)):
        response = client.get(PREFIX + '/quizzes/quiz-a', headers=headers)
        check_response('getQuizVersion', response)
        assert response.status_code == expected
        response = client.get(PREFIX + '/lessons/lesson-a/quizzes', headers=headers)
        check_response('listQuizzes', response)
        assert response.status_code == expected

    for path, operation in (('/courses', 'listCourses'), ('/courses/course-a', 'getCourse'),
                            ('/lessons/lesson-a', 'getLesson'), ('/quizzes/quiz-a', 'getQuizVersion')):
        response = client.get(PREFIX + path)
        check_response(operation, response)
        assert response.status_code == 401


def test_stable_pagination_and_cursor_filter_binding(client, db, check_response):
    add_lesson(db)
    add_quiz(db, 'quiz-aa')
    add_quiz(db, 'quiz-zz')

    first = client.get(PREFIX + '/courses?limit=1', headers=TEACHER)
    check_response('listCourses', first)
    assert first.json()['items'][0]['id'] == 'course-a' and first.json()['next_cursor']
    second = client.get(PREFIX + '/courses?limit=1&cursor=' + first.json()['next_cursor'], headers=TEACHER)
    check_response('listCourses', second)
    assert second.json()['items'][0]['id'] == 'course-b' and second.json()['next_cursor'] is None
    cross_actor = client.get(PREFIX + '/courses?cursor=' + first.json()['next_cursor'], headers=STUDENT)
    check_response('listCourses', cross_actor)
    assert cross_actor.status_code == 400

    first = client.get(PREFIX + '/courses/course-a/lessons?limit=1', headers=TEACHER)
    check_response('listLessons', first)
    assert first.json()['next_cursor']
    second = client.get(PREFIX + '/courses/course-a/lessons?limit=1&cursor=' + first.json()['next_cursor'], headers=TEACHER)
    check_response('listLessons', second)
    assert [row['id'] for row in first.json()['items'] + second.json()['items']] == ['lesson-a', 'lesson-a2']
    cross_course = client.get(PREFIX + '/courses/course-b/lessons?cursor=' + first.json()['next_cursor'], headers=TEACHER)
    check_response('listLessons', cross_course)
    assert cross_course.status_code == 400

    seen = []
    cursor = None
    for expected_count in (1, 2):
        query = '?limit=' + str(expected_count) + ('&cursor=' + cursor if cursor else '')
        response = client.get(PREFIX + '/lessons/lesson-a/quizzes' + query, headers=TEACHER)
        check_response('listQuizzes', response)
        assert len(response.json()['items']) == expected_count
        seen.extend(item['id'] for item in response.json()['items'])
        cursor = response.json()['next_cursor']
    assert seen == ['quiz-a', 'quiz-aa', 'quiz-zz'] and cursor is None

    first = client.get(PREFIX + '/lessons/lesson-a/quizzes?limit=1', headers=TEACHER)
    cross_lesson = client.get(PREFIX + '/lessons/lesson-b/quizzes?cursor=' + first.json()['next_cursor'], headers=TEACHER)
    check_response('listQuizzes', cross_lesson)
    assert cross_lesson.status_code == 400

    invalid_urls = (
        '/courses?limit=0', '/courses?limit=101', '/courses?limit=1.5',
        '/courses?limit=1&limit=2', '/courses?unknown=x', '/courses?cursor=not-a-cursor',
        '/courses/course-a/lessons?cursor=', '/quizzes/quiz-a?version=0',
        '/quizzes/quiz-a?version=x', '/quizzes/quiz-a?version=1&version=2',
    )
    for url in invalid_urls:
        operation = ('listCourses' if url.startswith('/courses?') else
                     'listLessons' if url.startswith('/courses/') else 'getQuizVersion')
        response = client.get(PREFIX + url, headers=TEACHER)
        check_response(operation, response)
        assert response.status_code == 400, url


def test_write_header_json_and_schema_validation(client, check_response):
    url = PREFIX + '/courses/course-a'
    body = {'title': 'Changed'}
    cases = []
    headers = write_headers()
    del headers['If-Match']
    cases.append((client.patch(url, json=body, headers=headers), 428))
    headers = write_headers()
    del headers['Idempotency-Key']
    cases.append((client.patch(url, json=body, headers=headers), 428))
    headers = write_headers()
    del headers['X-CSRF-Token']
    cases.append((client.patch(url, json=body, headers=headers), 403))
    cases.append((client.patch(url, json=body, headers=write_headers() | {'If-Match': '1'}), 400))
    cases.append((client.patch(url + '?unexpected=1', json=body, headers=write_headers()), 400))
    cases.append((client.patch(url, content='{', headers=write_headers() | {'Content-Type': 'application/json'}), 400))
    cases.append((client.patch(url, content=b'', headers=write_headers() | {'Content-Type': 'application/json'}), 400))
    cases.append((client.patch(url, content='{"title":"a","title":"b"}',
                               headers=write_headers() | {'Content-Type': 'application/json'}), 400))
    cases.append((client.patch(url, content='{}', headers=write_headers() | {'Content-Type': 'text/plain'}), 415))
    for invalid in ({}, {'title': ''}, {'title': None}, {'title': 'x', 'unknown': 1}):
        cases.append((client.patch(url, json=invalid, headers=write_headers()), 422))
    cases.append((client.patch(url, content='{', headers=write_headers() | {'Content-Type': 'application/json',
                                                                            'X-Development-User': 'arbitrary'}), 401))
    for response, expected in cases:
        check_response('editCourse', response)
        assert response.status_code == expected

    for invalid in ({'title': 'x', 'planned_minutes': True},
                    {'title': 'x', 'planned_minutes': 0},
                    {'title': 'x', 'planned_minutes': 1.0}):
        response = client.post(PREFIX + '/courses/course-a/lessons', json=invalid, headers=write_headers())
        check_response('createLesson', response)
        assert response.status_code == 422


def test_course_patch_replay_conflict_and_stale_version(client, db, check_response):
    url = PREFIX + '/courses/course-a'
    for headers, expected in ((STUDENT, 403), (OTHER, 403), (OUTSIDER, 404)):
        response = client.patch(url, json={'title': 'No'}, headers=write_headers(actor=headers))
        check_response('editCourse', response)
        assert response.status_code == expected

    request = {'json': {'title': 'Course v2'}, 'headers': write_headers(key='course-edit')}
    first = client.patch(url, **request)
    check_response('editCourse', first)
    assert first.status_code == 200 and first.json()['version'] == 2
    assert 'idempotency-replayed' not in first.headers

    replay = client.patch(url, **request)
    check_response('editCourse', replay)
    assert replay.json() == first.json() and replay.headers['idempotency-replayed'] == 'true'

    conflict = client.patch(url, json={'title': 'Different'},
                            headers=write_headers(key='course-edit'))
    check_response('editCourse', conflict)
    assert conflict.status_code == 409 and conflict.json()['error']['code'] == 'IDEMPOTENCY_CONFLICT'

    second = client.patch(url, json={'title': 'Course v3'}, headers=write_headers(version=2, key='course-edit-2'))
    check_response('editCourse', second)
    assert second.json()['version'] == 3

    replay_after_edit = client.patch(url, **request)
    check_response('editCourse', replay_after_edit)
    assert replay_after_edit.json() == first.json()

    stale = client.patch(url, json={'title': 'Stale'}, headers=write_headers(version=1, key='stale-edit'))
    check_response('editCourse', stale)
    assert stale.status_code == 409 and stale.json()['error']['code'] == 'VERSION_CONFLICT'
    assert stale.json()['error']['details']['current_version'] == 3
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT title,version FROM course WHERE id='course-a'").fetchone() == {
            'title': 'Course v3', 'version': 3}
        assert conn.execute("SELECT count(*) AS n FROM idempotency_record WHERE scope='course:course-a'").fetchone()['n'] == 2


def test_lesson_create_parent_version_replay_and_acl(client, db, check_response):
    url = PREFIX + '/courses/course-a/lessons'
    body = {'title': 'New lesson', 'planned_minutes': 45}
    request = {'json': body, 'headers': write_headers(key='create-lesson')}
    first = client.post(url, **request)
    check_response('createLesson', first)
    assert first.status_code == 201 and first.json()['version'] == 1

    parent = client.get(PREFIX + '/courses/course-a', headers=TEACHER)
    check_response('getCourse', parent)
    assert parent.json()['version'] == 2
    replay = client.post(url, **request)
    check_response('createLesson', replay)
    assert replay.json() == first.json() and replay.headers['idempotency-replayed'] == 'true'

    conflict = client.post(url, json=body | {'planned_minutes': 50}, headers=write_headers(key='create-lesson'))
    check_response('createLesson', conflict)
    assert conflict.status_code == 409 and conflict.json()['error']['code'] == 'IDEMPOTENCY_CONFLICT'
    stale = client.post(url, json=body, headers=write_headers(key='stale-create'))
    check_response('createLesson', stale)
    assert stale.status_code == 409 and stale.json()['error']['code'] == 'VERSION_CONFLICT'

    for headers, expected in ((STUDENT, 403), (OTHER, 403), (OUTSIDER, 404)):
        response = client.post(url, json=body, headers=write_headers(version=2, actor=headers))
        check_response('createLesson', response)
        assert response.status_code == expected
    read = client.get(PREFIX + '/lessons/' + first.json()['id'], headers=STUDENT)
    check_response('getLesson', read)
    assert read.status_code == 200
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT version FROM course WHERE id='course-a'").fetchone()['version'] == 2
        assert conn.execute("SELECT count(*) AS n FROM lesson WHERE course_id='course-a'").fetchone()['n'] == 2


def test_lesson_patch_and_concurrent_edit(content_app, db, check_response):
    url = PREFIX + '/lessons/lesson-a'
    with TestClient(content_app) as client:
        first = client.patch(url, json={'title': 'Lesson v2'}, headers=write_headers(key='lesson-first'))
        check_response('editLesson', first)
        assert first.json()['version'] == 2 and first.json()['planned_minutes'] == 30

        empty = client.patch(url, json={}, headers=write_headers(version=2, key='empty-lesson'))
        check_response('editLesson', empty)
        assert empty.status_code == 422
        null = client.patch(url, json={'planned_minutes': None},
                            headers=write_headers(version=2, key='null-lesson'))
        check_response('editLesson', null)
        assert null.status_code == 422

        barrier = threading.Barrier(2)

        def edit(title, key):
            headers = write_headers(version=2, key=key)
            barrier.wait()
            return client.patch(url, json={'title': title, 'planned_minutes': 35}, headers=headers)

        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda args: edit(*args), [('Winner A', 'race-a'), ('Winner B', 'race-b')]))
        for response in responses:
            check_response('editLesson', response)
        assert sorted(response.status_code for response in responses) == [200, 409]
        loser = next(response for response in responses if response.status_code == 409)
        assert loser.json()['error']['code'] == 'VERSION_CONFLICT'

    with db.runtime.transaction(snapshot=True) as conn:
        row = conn.execute("SELECT version,planned_minutes FROM lesson WHERE id='lesson-a'").fetchone()
        assert row == {'version': 3, 'planned_minutes': 35}
        assert conn.execute("SELECT count(*) AS n FROM idempotency_record WHERE scope='lesson:lesson-a'").fetchone()['n'] == 2


def test_quiz_create_parent_version_and_business_rollback(client, db, check_response):
    url = PREFIX + '/lessons/lesson-a/quizzes'
    request = {'json': quiz_body('Created quiz'), 'headers': write_headers(key='create-quiz')}
    first = client.post(url, **request)
    check_response('createQuiz', first)
    assert first.status_code == 201 and first.json()['version'] == 1
    assert first.json()['ppt_page_ids'] == ['page-a']
    assert not {'answers', 'score', 'accuracy'} & set(first.json())

    lesson = client.get(PREFIX + '/lessons/lesson-a', headers=TEACHER)
    check_response('getLesson', lesson)
    assert lesson.json()['version'] == 2
    replay = client.post(url, **request)
    check_response('createQuiz', replay)
    assert replay.json() == first.json() and replay.headers['idempotency-replayed'] == 'true'
    conflict = client.post(url, json=quiz_body('Different fingerprint'),
                           headers=write_headers(key='create-quiz'))
    check_response('createQuiz', conflict)
    assert conflict.status_code == 409 and conflict.json()['error']['code'] == 'IDEMPOTENCY_CONFLICT'

    cross_page = client.post(url, json=quiz_body('Bad page', ppt_page_ids=['page-b']),
                             headers=write_headers(version=2, key='bad-page'))
    check_response('createQuiz', cross_page)
    assert cross_page.status_code == 422 and cross_page.json()['error']['code'] == 'INVALID_REFERENCE'
    duplicate = client.post(url, json=quiz_body('Bad steps', steps=[
        {'id': 'same', 'text': 'one'}, {'id': 'same', 'text': 'two'}]),
        headers=write_headers(version=2, key='bad-steps'))
    check_response('createQuiz', duplicate)
    assert duplicate.status_code == 422 and duplicate.json()['error']['code'] == 'VALIDATION_ERROR'
    unknown = client.post(url, json=quiz_body(steps=[{'id': 's', 'text': 'x', 'answer': 'secret'}]),
                          headers=write_headers(version=2, key='unknown-step'))
    check_response('createQuiz', unknown)
    assert unknown.status_code == 422
    empty_page = client.post(url, json=quiz_body(ppt_page_ids=['']),
                             headers=write_headers(version=2, key='empty-page'))
    check_response('createQuiz', empty_page)
    assert empty_page.status_code == 422

    forbidden = client.post(url, json=quiz_body(), headers=write_headers(version=2, actor=STUDENT))
    check_response('createQuiz', forbidden)
    assert forbidden.status_code == 403
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT version FROM lesson WHERE id='lesson-a'").fetchone()['version'] == 2
        assert conn.execute("SELECT count(*) AS n FROM quiz WHERE lesson_id='lesson-a'").fetchone()['n'] == 2
        assert conn.execute("""SELECT count(*) AS n FROM idempotency_record
            WHERE key IN ('bad-page','bad-steps','unknown-step','empty-page')""").fetchone()['n'] == 0


def test_quiz_patch_history_exact_version_and_publication_freeze(client, db, check_response):
    with db.admin.transaction() as conn:
        publication(conn)
        before_snapshot = copy.deepcopy(conn.execute(
            "SELECT content_snapshot FROM quiz_publication WHERE id='pub-a'").fetchone()['content_snapshot'])

    url = PREFIX + '/quizzes/quiz-a'
    original = client.get(url + '?version=1', headers=TEACHER)
    check_response('getQuizVersion', original)
    assert original.json()['title'] == 'Old title'

    patch = {'title': 'New title', 'steps': [{'id': 'new-step', 'text': 'New'}], 'ppt_page_ids': []}
    request = {'json': patch, 'headers': write_headers(key='quiz-edit')}
    changed = client.patch(url, **request)
    check_response('editQuiz', changed)
    assert changed.status_code == 200 and changed.json()['version'] == 2
    assert changed.json()['title'] == 'New title' and changed.json()['ppt_page_ids'] == []

    current = client.get(url, headers=TEACHER)
    history = client.get(url + '?version=1', headers=TEACHER)
    version_two = client.get(url + '?version=2', headers=TEACHER)
    for response in (current, history, version_two):
        check_response('getQuizVersion', response)
    assert current.json() == changed.json() == version_two.json()
    assert history.json() == original.json()

    replay = client.patch(url, **request)
    check_response('editQuiz', replay)
    assert replay.json() == changed.json() and replay.headers['idempotency-replayed'] == 'true'
    conflict = client.patch(url, json={'title': 'Other'}, headers=write_headers(key='quiz-edit'))
    check_response('editQuiz', conflict)
    assert conflict.status_code == 409 and conflict.json()['error']['code'] == 'IDEMPOTENCY_CONFLICT'
    stale = client.patch(url, json={'title': 'Stale'}, headers=write_headers(key='quiz-stale'))
    check_response('editQuiz', stale)
    assert stale.status_code == 409 and stale.json()['error']['code'] == 'VERSION_CONFLICT'

    for query, expected in (('?version=99', 404), ('?version=0', 400), ('?extra=1', 400)):
        response = client.get(url + query, headers=TEACHER)
        check_response('getQuizVersion', response)
        assert response.status_code == expected

    with db.runtime.transaction(snapshot=True) as conn:
        versions = conn.execute('SELECT version,title FROM quiz_version WHERE quiz_id=%s ORDER BY version',
                                ('quiz-a',)).fetchall()
        assert versions == [{'version': 1, 'title': 'Old title'}, {'version': 2, 'title': 'New title'}]
        assert conn.execute("SELECT content_snapshot FROM quiz_publication WHERE id='pub-a'").fetchone()[
            'content_snapshot'] == before_snapshot
        assert before_snapshot['title'] == 'Old title'
        assert conn.execute("SELECT count(*) AS n FROM quiz_page WHERE quiz_id='quiz-a' AND quiz_version=1").fetchone()['n'] == 1
        assert conn.execute("SELECT count(*) AS n FROM quiz_page WHERE quiz_id='quiz-a' AND quiz_version=2").fetchone()['n'] == 0


def test_quiz_patch_concurrent_edit_and_failed_write_rollback(content_app, db, check_response):
    url = PREFIX + '/quizzes/quiz-a'
    with TestClient(content_app) as client:
        barrier = threading.Barrier(2)

        def edit(title, key):
            headers = write_headers(key=key)
            barrier.wait()
            return client.patch(url, json={'title': title}, headers=headers)

        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda args: edit(*args), [('Race A', 'quiz-race-a'), ('Race B', 'quiz-race-b')]))
        for response in responses:
            check_response('editQuiz', response)
        assert sorted(response.status_code for response in responses) == [200, 409]

        bad_page = client.patch(url, json={'ppt_page_ids': ['page-b']},
                                headers=write_headers(version=2, key='patch-bad-page'))
        check_response('editQuiz', bad_page)
        assert bad_page.status_code == 422 and bad_page.json()['error']['code'] == 'INVALID_REFERENCE'
        bad_steps = client.patch(url, json={'steps': [{'id': 'x', 'text': '1'}, {'id': 'x', 'text': '2'}]},
                                 headers=write_headers(version=2, key='patch-bad-steps'))
        check_response('editQuiz', bad_steps)
        assert bad_steps.status_code == 422
        empty = client.patch(url, json={}, headers=write_headers(version=2, key='patch-empty'))
        check_response('editQuiz', empty)
        assert empty.status_code == 422
        null = client.patch(url, json={'instruction': None},
                            headers=write_headers(version=2, key='patch-null'))
        check_response('editQuiz', null)
        assert null.status_code == 422

    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT current_version FROM quiz WHERE id='quiz-a'").fetchone()['current_version'] == 2
        assert conn.execute("SELECT count(*) AS n FROM quiz_version WHERE quiz_id='quiz-a'").fetchone()['n'] == 2
        assert conn.execute("""SELECT count(*) AS n FROM idempotency_record
            WHERE key IN ('patch-bad-page','patch-bad-steps','patch-empty','patch-null')""").fetchone()['n'] == 0


def test_revocation_and_disable_block_reads_and_sensitive_replay(client, db, check_response):
    url = PREFIX + '/courses/course-a'
    request = {'json': {'title': 'Sensitive'}, 'headers': write_headers(key='sensitive-edit')}
    created = client.patch(url, **request)
    check_response('editCourse', created)
    assert created.status_code == 200

    with db.admin.transaction() as conn:
        conn.execute("UPDATE course_member SET revoked_at=now() WHERE course_id='course-a' AND user_id='teacher-010c'")
    replay = client.patch(url, **request)
    check_response('editCourse', replay)
    assert replay.status_code == 404 and replay.json()['error']['code'] == 'NOT_FOUND'
    read = client.get(url, headers=TEACHER)
    check_response('getCourse', read)
    assert read.status_code == 404
    quiz = client.get(PREFIX + '/quizzes/quiz-a', headers=TEACHER)
    check_response('getQuizVersion', quiz)
    assert quiz.status_code == 404
    courses = client.get(PREFIX + '/courses', headers=TEACHER)
    check_response('listCourses', courses)
    assert [item['id'] for item in courses.json()['items']] == ['course-b']

    with db.admin.transaction() as conn:
        conn.execute("UPDATE course_member SET revoked_at=NULL WHERE course_id='course-a' AND user_id='teacher-010c'")
        conn.execute("UPDATE user_mapping SET disabled_at=now() WHERE id='teacher-010c'")
    disabled = client.patch(url, **request)
    check_response('editCourse', disabled)
    assert disabled.status_code == 404
    disabled_read = client.get(url, headers=TEACHER)
    check_response('getCourse', disabled_read)
    assert disabled_read.status_code == 404


def test_only_assigned_content_routes_are_registered(content_app):
    routes = {(route.path, method) for route in content_app.routes
              for method in getattr(route, 'methods', set()) if route.path.startswith(PREFIX)}
    expected = {
        (PREFIX + '/courses', 'GET'),
        (PREFIX + '/courses/{course_id}', 'GET'), (PREFIX + '/courses/{course_id}', 'PATCH'),
        (PREFIX + '/courses/{course_id}/lessons', 'GET'), (PREFIX + '/courses/{course_id}/lessons', 'POST'),
        (PREFIX + '/lessons/{lesson_id}', 'GET'), (PREFIX + '/lessons/{lesson_id}', 'PATCH'),
        (PREFIX + '/lessons/{lesson_id}/quizzes', 'GET'), (PREFIX + '/lessons/{lesson_id}/quizzes', 'POST'),
        (PREFIX + '/quizzes/{quiz_id}', 'GET'), (PREFIX + '/quizzes/{quiz_id}', 'PATCH'),
    }
    assert routes == expected

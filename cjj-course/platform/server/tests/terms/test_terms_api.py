from concurrent.futures import ThreadPoolExecutor
import copy
import threading

from fastapi.testclient import TestClient

from app.classroom import create_router as create_classroom_router
from app.core.config import Settings
from app.identity.adapters import ProductionIdentity
from app.main import create_app
import app.terms.router as terms_router
from app.terms import create_router


PREFIX = '/api/classroom/v1'
TEACHER = {'X-Development-User': 'teacher-010c'}
STUDENT = {'X-Development-User': 'student-010c'}
OTHER = {'X-Development-User': 'other-teacher'}
OUTSIDER = {'X-Development-User': 'outsider-010c'}
DEFAULT_SIGN = {
    'status': 'missing', 'resource_id': None, 'resource_version': None, 'review': 'pending'}


def write_headers(version=1, key='write-key', actor=TEACHER):
    return actor | {
        'If-Match': f'"{version}"',
        'Idempotency-Key': key,
        'X-CSRF-Token': 'fictional-csrf',
    }


def source(**changes):
    value = {'ppt_page_id': 'page-a', 'deck_version': 1,
             'region_id': 'region', 'quote': 'Fictional page'}
    value.update(changes)
    return value


def term_body(name='New term', **changes):
    body = {
        'name': name,
        'english': 'New term',
        'code': 'NEW',
        'aliases': ['alias'],
        'explanation': 'Professional explanation',
        'sources': [source()],
    }
    body.update(changes)
    return body


def add_term(db, term_id, course_id='course-a', *, name=None, explanation='Explanation',
             review='pending', inclusion='candidate', with_source=True):
    reviewed = ",'teacher-010c',now()" if review != 'pending' else ',NULL,NULL'
    with db.admin.transaction() as conn:
        conn.execute('INSERT INTO term(id,course_id,current_version) VALUES (%s,%s,1)',
                     (term_id, course_id))
        conn.execute("""INSERT INTO term_version
            (term_id,course_id,version,name,english,code,aliases,explanation,
             explanation_review,inclusion,sign_resource,created_by,reviewed_by,reviewed_at)
            VALUES (%s,%s,1,%s,'English','CODE','[]',%s,%s,%s,'{}','teacher-010c'""" +
            reviewed + ')', (term_id, course_id, name or term_id, explanation, review, inclusion))
        if with_source:
            page = 'page-a' if course_id == 'course-a' else 'page-b'
            conn.execute('INSERT INTO term_source VALUES (%s,1,%s,\'region\',1,\'Fictional page\')',
                         (term_id, page))


def classroom_body(term_id, term_version):
    return {'teacher_id': 'teacher-010c', 'ppt_page_id': 'page-a',
            'deck_id': 'deck-a', 'deck_version': 1,
            'term_refs': [{'term_id': term_id, 'term_version': term_version}]}


def test_owner_reads_exact_history_and_stable_pagination(client, db, check_response):
    add_term(db, 'term-0')
    add_term(db, 'term-zz')
    for headers, expected in ((TEACHER, 200), (STUDENT, 403),
                              (OTHER, 403), (OUTSIDER, 404)):
        listing = client.get(PREFIX + '/courses/course-a/terms', headers=headers)
        check_response('listTerms', listing)
        assert listing.status_code == expected
        current = client.get(PREFIX + '/terms/term-a', headers=headers)
        check_response('getTerm', current)
        assert current.status_code == expected
        history = client.get(PREFIX + '/terms/term-a?version=1', headers=headers)
        check_response('getTerm', history)
        assert history.status_code == expected

    first = client.get(PREFIX + '/courses/course-a/terms?limit=1', headers=TEACHER)
    check_response('listTerms', first)
    assert first.json()['items'][0]['id'] == 'term-0' and first.json()['next_cursor']
    second = client.get(PREFIX + '/courses/course-a/terms?limit=1&cursor=' +
                        first.json()['next_cursor'], headers=TEACHER)
    check_response('listTerms', second)
    assert second.json()['items'][0]['id'] == 'term-a' and second.json()['next_cursor']
    third = client.get(PREFIX + '/courses/course-a/terms?limit=1&cursor=' +
                       second.json()['next_cursor'], headers=TEACHER)
    check_response('listTerms', third)
    assert third.json()['items'][0]['id'] == 'term-zz' and third.json()['next_cursor'] is None
    cross_course = client.get(PREFIX + '/courses/course-b/terms?cursor=' +
                              first.json()['next_cursor'], headers=TEACHER)
    check_response('listTerms', cross_course)
    assert cross_course.status_code == 400

    current = client.get(PREFIX + '/terms/term-a', headers=TEACHER)
    check_response('getTerm', current)
    assert current.json()['version'] == 1
    assert current.json()['sign_resource'] == DEFAULT_SIGN
    assert current.json()['sources'] == [source()]
    for query in ('?version=99', '?version=0', '?version=x', '?version=1&version=2', '?extra=1'):
        response = client.get(PREFIX + '/terms/term-a' + query, headers=TEACHER)
        check_response('getTerm', response)
        assert response.status_code == (404 if query == '?version=99' else 400)
    for query in ('?limit=0', '?limit=101', '?limit=1.5', '?limit=1&limit=2',
                  '?unknown=x', '?cursor=', '?cursor=not-a-cursor'):
        response = client.get(PREFIX + '/courses/course-a/terms' + query, headers=TEACHER)
        check_response('listTerms', response)
        assert response.status_code == 400
    unauthenticated = client.get(PREFIX + '/terms/term-a')
    check_response('getTerm', unauthenticated)
    assert unauthenticated.status_code == 401


def test_strict_headers_json_fields_and_exact_route_surface(terms_app, client, check_response):
    create_url = PREFIX + '/courses/course-a/terms'
    cases = []
    headers = write_headers()
    del headers['If-Match']
    cases.append((client.post(create_url, json=term_body(), headers=headers), 428, 'createTerm'))
    headers = write_headers()
    del headers['Idempotency-Key']
    cases.append((client.post(create_url, json=term_body(), headers=headers), 428, 'createTerm'))
    headers = write_headers()
    del headers['X-CSRF-Token']
    cases.append((client.post(create_url, json=term_body(), headers=headers), 403, 'createTerm'))
    cases.append((client.post(create_url, json=term_body(),
                              headers=write_headers() | {'If-Match': '1'}), 400, 'createTerm'))
    cases.append((client.post(create_url + '?unexpected=1', json=term_body(),
                              headers=write_headers()), 400, 'createTerm'))
    cases.append((client.post(create_url, content='{', headers=write_headers() |
                              {'Content-Type': 'application/json'}), 400, 'createTerm'))
    cases.append((client.post(create_url, content='{"name":"a","name":"b"}',
                              headers=write_headers() | {'Content-Type': 'application/json'}),
                  400, 'createTerm'))
    cases.append((client.post(create_url, content='{}', headers=write_headers() |
                              {'Content-Type': 'text/plain'}), 415, 'createTerm'))
    for invalid in ({}, term_body(name=''), term_body(sign_resource=DEFAULT_SIGN),
                    term_body(explanation_review='confirmed'), term_body(inclusion='included'),
                    term_body(sources=[source(deck_version=True)])):
        cases.append((client.post(create_url, json=invalid, headers=write_headers()),
                      422, 'createTerm'))
    for response, expected, operation in cases:
        check_response(operation, response)
        assert response.status_code == expected

    patch_url = PREFIX + '/terms/term-a'
    for invalid in ({}, {'name': None}, {'inclusion': 'merged'},
                    {'explanation_review': 'confirmed'}, {'reviewed_by': 'someone'},
                    {'reviewed_at': '2026-11-04T00:00:00Z'}, {'sign_resource': DEFAULT_SIGN}):
        response = client.patch(patch_url, json=invalid, headers=write_headers())
        check_response('editTerm', response)
        assert response.status_code == 422
    review_url = PREFIX + '/terms/term-a/review'
    for invalid in ({}, {'decision': 'pending'}, {'decision': 'confirmed', 'explanation': 'inject'},
                    {'decision': 'confirmed', 'sign_resource': DEFAULT_SIGN}):
        response = client.post(review_url, json=invalid, headers=write_headers())
        check_response('reviewTerm', response)
        assert response.status_code == 422

    routes = {(route.path, method) for route in terms_app.routes
              for method in getattr(route, 'methods', set()) if route.path.startswith(PREFIX)}
    assert routes == {
        (PREFIX + '/courses/{course_id}/terms', 'GET'),
        (PREFIX + '/courses/{course_id}/terms', 'POST'),
        (PREFIX + '/terms/{term_id}', 'GET'),
        (PREFIX + '/terms/{term_id}', 'PATCH'),
        (PREFIX + '/terms/{term_id}/review', 'POST'),
    }


def test_create_parent_version_replay_conflict_and_failed_write_rollback(client, db, check_response):
    url = PREFIX + '/courses/course-a/terms'
    request = {'json': term_body(), 'headers': write_headers(key='create-term')}
    first = client.post(url, **request)
    check_response('createTerm', first)
    assert first.status_code == 201
    created = first.json()
    assert created['version'] == 1 and created['inclusion'] == 'candidate'
    assert created['explanation_review'] == 'pending' and created['reviewed_by'] is None
    assert created['reviewed_at'] is None and created['sign_resource'] == DEFAULT_SIGN
    assert created['created_by'] == 'teacher-010c' and created['sources'] == [source()]
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT version FROM course WHERE id='course-a'").fetchone()['version'] == 2

    replay = client.post(url, **request)
    check_response('createTerm', replay)
    assert replay.json() == created and replay.headers['idempotency-replayed'] == 'true'
    for override in ({'json': term_body('Different')}, {'headers': write_headers(version=2, key='create-term')}):
        kwargs = dict(request)
        kwargs.update(override)
        conflict = client.post(url, **kwargs)
        check_response('createTerm', conflict)
        assert conflict.status_code == 409
        assert conflict.json()['error']['code'] == 'IDEMPOTENCY_CONFLICT'
    stale = client.post(url, json=term_body('Stale'), headers=write_headers(key='stale-create'))
    check_response('createTerm', stale)
    assert stale.status_code == 409 and stale.json()['error']['code'] == 'VERSION_CONFLICT'

    second = client.post(url, json=term_body('Second'), headers=write_headers(version=2, key='create-second'))
    check_response('createTerm', second)
    assert second.status_code == 201
    replay_after_parent_change = client.post(url, **request)
    check_response('createTerm', replay_after_parent_change)
    assert replay_after_parent_change.json() == created
    assert replay_after_parent_change.headers['idempotency-replayed'] == 'true'
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT version FROM course WHERE id='course-a'").fetchone()['version'] == 3
        assert conn.execute("SELECT count(*) AS n FROM term WHERE course_id='course-a'").fetchone()['n'] == 3
        assert conn.execute("""SELECT count(*) AS n FROM idempotency_record
            WHERE scope='course:course-a'""").fetchone()['n'] == 2


def test_source_reference_quote_duplicate_and_transaction_validation(client, db, check_response):
    url = PREFIX + '/courses/course-a/terms'
    invalid_sources = [
        [source(ppt_page_id='page-b')],
        [source(ppt_page_id='missing')],
        [source(region_id='missing')],
        [source(deck_version=2)],
        [source(quote='')],
        [source(quote='not present')],
        [source(quote='Fictional'), source(quote='page')],
    ]
    for index, sources in enumerate(invalid_sources):
        response = client.post(url, json=term_body(sources=sources),
                               headers=write_headers(key='bad-source-' + str(index)))
        check_response('createTerm', response)
        assert response.status_code == 422
        expected = 'INVALID_REFERENCE' if index < 4 else 'VALIDATION_ERROR'
        assert response.json()['error']['code'] == expected
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT version FROM course WHERE id='course-a'").fetchone()['version'] == 1
        assert conn.execute("SELECT count(*) AS n FROM term WHERE course_id='course-a'").fetchone()['n'] == 1
        assert conn.execute("SELECT count(*) AS n FROM idempotency_record").fetchone()['n'] == 0

    created = client.post(url, json=term_body(), headers=write_headers(key='valid-source'))
    check_response('createTerm', created)
    term_id = created.json()['id']
    bad_patch = client.patch(PREFIX + '/terms/' + term_id, json={'sources': [source(ppt_page_id='page-b')]},
                             headers=write_headers(key='bad-patch-source'))
    check_response('editTerm', bad_patch)
    assert bad_patch.status_code == 422
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute('SELECT current_version FROM term WHERE id=%s', (term_id,)).fetchone()[
            'current_version'] == 1
        assert conn.execute('SELECT count(*) AS n FROM term_version WHERE term_id=%s',
                            (term_id,)).fetchone()['n'] == 1
        assert not conn.execute("SELECT 1 FROM idempotency_record WHERE key='bad-patch-source'").fetchone()


def test_patch_appends_history_resets_review_and_preserves_frozen_pack(client, db, check_response):
    with db.runtime.transaction(snapshot=True) as conn:
        before_pack = copy.deepcopy(conn.execute("""SELECT entry_snapshot FROM term_pack_entry
            WHERE classroom_id='room-a' AND term_id='term-a'""").fetchone()['entry_snapshot'])
        before_rooms = conn.execute("""SELECT count(*) AS versions,
            COALESCE(sum(last_seq),0) AS seq FROM classroom""").fetchone()
        before_events = conn.execute('SELECT count(*) AS n FROM classroom_event').fetchone()['n']
        before_outbox = conn.execute('SELECT count(*) AS n FROM outbox').fetchone()['n']

    url = PREFIX + '/terms/term-a'
    original = client.get(url + '?version=1', headers=TEACHER)
    check_response('getTerm', original)
    request = {'json': {'name': 'Edited', 'inclusion': 'ignored'},
               'headers': write_headers(key='term-edit')}
    changed = client.patch(url, **request)
    check_response('editTerm', changed)
    assert changed.status_code == 200 and changed.json()['version'] == 2
    assert changed.json()['explanation_review'] == 'pending'
    assert changed.json()['reviewed_by'] is None and changed.json()['reviewed_at'] is None
    assert changed.json()['inclusion'] == 'ignored' and changed.json()['sign_resource'] == DEFAULT_SIGN
    assert changed.json()['sources'] == original.json()['sources']
    assert changed.json()['created_by'] == 'teacher-010c'
    replay = client.patch(url, **request)
    check_response('editTerm', replay)
    assert replay.json() == changed.json() and replay.headers['idempotency-replayed'] == 'true'

    second = client.patch(url, json={'aliases': ['new-alias'], 'english': 'Edited English'},
                          headers=write_headers(version=2, key='term-edit-2'))
    check_response('editTerm', second)
    assert second.json()['version'] == 3 and second.json()['aliases'] == ['new-alias']
    history = client.get(url + '?version=1', headers=TEACHER)
    version_two = client.get(url + '?version=2', headers=TEACHER)
    check_response('getTerm', history)
    check_response('getTerm', version_two)
    assert history.json() == original.json() and version_two.json() == changed.json()
    stale = client.patch(url, json={'name': 'Stale'}, headers=write_headers(key='stale-term'))
    check_response('editTerm', stale)
    assert stale.status_code == 409 and stale.json()['error']['details']['current_version'] == 3
    cross_operation = client.post(url + '/review', json={'decision': 'confirmed'},
                                  headers=write_headers(version=2, key='term-edit'))
    check_response('reviewTerm', cross_operation)
    assert cross_operation.status_code == 409
    assert cross_operation.json()['error']['code'] == 'IDEMPOTENCY_CONFLICT'

    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT current_version FROM term WHERE id='term-a'").fetchone()[
            'current_version'] == 3
        assert conn.execute("SELECT count(*) AS n FROM term_version WHERE term_id='term-a'").fetchone()['n'] == 3
        assert conn.execute("""SELECT count(*) AS n FROM term_source
            WHERE term_id='term-a' AND term_version=1""").fetchone()['n'] == 1
        assert conn.execute("""SELECT count(*) AS n FROM term_review_audit
            WHERE term_id='term-a'""").fetchone()['n'] == 1
        assert conn.execute("""SELECT entry_snapshot FROM term_pack_entry
            WHERE classroom_id='room-a' AND term_id='term-a'""").fetchone()['entry_snapshot'] == before_pack
        assert conn.execute("""SELECT count(*) AS versions,
            COALESCE(sum(last_seq),0) AS seq FROM classroom""").fetchone() == before_rooms
        assert conn.execute('SELECT count(*) AS n FROM classroom_event').fetchone()['n'] == before_events
        assert conn.execute('SELECT count(*) AS n FROM outbox').fetchone()['n'] == before_outbox


def test_review_gates_audit_decisions_and_original_key_replay(client, db, check_response):
    create_url = PREFIX + '/courses/course-a/terms'
    created = client.post(create_url, json=term_body(explanation='', sources=[]),
                          headers=write_headers(key='empty-candidate'))
    check_response('createTerm', created)
    assert created.status_code == 201 and created.json()['sources'] == []
    term_id = created.json()['id']
    url = PREFIX + '/terms/' + term_id

    no_explanation = client.post(url + '/review', json={'decision': 'confirmed'},
                                 headers=write_headers(key='confirm-empty'))
    check_response('reviewTerm', no_explanation)
    assert no_explanation.status_code == 422
    assert no_explanation.json()['error']['details']['field'] == 'explanation'
    explained = client.patch(url, json={'explanation': 'Now explained'},
                             headers=write_headers(key='explain-empty'))
    check_response('editTerm', explained)
    no_source = client.post(url + '/review', json={'decision': 'confirmed'},
                            headers=write_headers(version=2, key='confirm-no-source'))
    check_response('reviewTerm', no_source)
    assert no_source.status_code == 422 and no_source.json()['error']['details']['field'] == 'sources'
    sourced = client.patch(url, json={'sources': [source()]},
                           headers=write_headers(version=2, key='source-candidate'))
    check_response('editTerm', sourced)

    confirm_request = {'json': {'decision': 'confirmed'},
                       'headers': write_headers(version=3, key='confirm-term')}
    confirmed = client.post(url + '/review', **confirm_request)
    check_response('reviewTerm', confirmed)
    assert confirmed.status_code == 200 and confirmed.json()['version'] == 4
    assert confirmed.json()['explanation_review'] == 'confirmed'
    assert confirmed.json()['inclusion'] == 'candidate'
    assert confirmed.json()['reviewed_by'] == 'teacher-010c' and confirmed.json()['reviewed_at']
    assert confirmed.json()['sign_resource'] == DEFAULT_SIGN

    rejected = client.post(url + '/review', json={'decision': 'rejected'},
                           headers=write_headers(version=4, key='reject-term'))
    check_response('reviewTerm', rejected)
    assert rejected.status_code == 200 and rejected.json()['version'] == 5
    assert rejected.json()['explanation_review'] == 'rejected'
    assert rejected.json()['inclusion'] == 'candidate'
    assert rejected.json()['sources'] == [source()]
    replay = client.post(url + '/review', **confirm_request)
    check_response('reviewTerm', replay)
    assert replay.json() == confirmed.json() and replay.headers['idempotency-replayed'] == 'true'
    conflict = client.post(url + '/review', json={'decision': 'rejected'},
                           headers=write_headers(version=3, key='confirm-term'))
    check_response('reviewTerm', conflict)
    assert conflict.status_code == 409
    assert conflict.json()['error']['code'] == 'IDEMPOTENCY_CONFLICT'

    cleared = client.patch(url, json={'sources': []},
                           headers=write_headers(version=5, key='clear-sources'))
    check_response('editTerm', cleared)
    rejected_empty = client.post(url + '/review', json={'decision': 'rejected'},
                                 headers=write_headers(version=6, key='reject-empty'))
    check_response('reviewTerm', rejected_empty)
    assert rejected_empty.status_code == 200 and rejected_empty.json()['sources'] == []
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute('SELECT current_version FROM term WHERE id=%s', (term_id,)).fetchone()[
            'current_version'] == 7
        assert conn.execute('SELECT count(*) AS n FROM term_version WHERE term_id=%s',
                            (term_id,)).fetchone()['n'] == 7
        audits = conn.execute('''SELECT term_version,actor_id,kind,decision FROM term_review_audit
            WHERE term_id=%s ORDER BY term_version''', (term_id,)).fetchall()
        assert audits == [
            {'term_version': 4, 'actor_id': 'teacher-010c', 'kind': 'professional', 'decision': 'confirmed'},
            {'term_version': 5, 'actor_id': 'teacher-010c', 'kind': 'professional', 'decision': 'rejected'},
            {'term_version': 7, 'actor_id': 'teacher-010c', 'kind': 'professional', 'decision': 'rejected'},
        ]
        assert conn.execute("""SELECT count(*) AS n FROM idempotency_record
            WHERE key IN ('confirm-empty','confirm-no-source')""").fetchone()['n'] == 0


def test_pending_and_rejected_cannot_freeze_and_new_versions_do_not_change_pack(
        terms_app, client, db, term_identity, check_response):
    terms_app.include_router(create_classroom_router(db.runtime, term_identity))
    created = client.post(PREFIX + '/courses/course-a/terms', json=term_body(),
                          headers=write_headers(key='freeze-candidate'))
    check_response('createTerm', created)
    term_id = created.json()['id']
    included = client.patch(PREFIX + '/terms/' + term_id, json={'inclusion': 'included'},
                            headers=write_headers(key='freeze-included'))
    check_response('editTerm', included)

    pending_freeze = client.post(PREFIX + '/lessons/lesson-a/classrooms', json=classroom_body(term_id, 2),
                                 headers=write_headers(key='pending-freeze'))
    check_response('createFrozenClassroom', pending_freeze)
    assert pending_freeze.status_code == 422
    assert pending_freeze.json()['error']['code'] == 'FREEZE_NOT_READY'
    confirmed = client.post(PREFIX + '/terms/' + term_id + '/review', json={'decision': 'confirmed'},
                            headers=write_headers(version=2, key='freeze-confirm'))
    check_response('reviewTerm', confirmed)
    frozen = client.post(PREFIX + '/lessons/lesson-a/classrooms', json=classroom_body(term_id, 3),
                         headers=write_headers(key='confirmed-freeze'))
    check_response('createFrozenClassroom', frozen)
    assert frozen.status_code == 201 and frozen.json()['version'] == 0
    room_id = frozen.json()['id']
    with db.runtime.transaction(snapshot=True) as conn:
        before_pack = copy.deepcopy(conn.execute('''SELECT entry_snapshot FROM term_pack_entry
            WHERE classroom_id=%s AND term_id=%s''', (room_id, term_id)).fetchone()['entry_snapshot'])
        assert before_pack['term_version'] == 3

    rejected = client.post(PREFIX + '/terms/' + term_id + '/review', json={'decision': 'rejected'},
                           headers=write_headers(version=3, key='freeze-reject'))
    check_response('reviewTerm', rejected)
    rejected_freeze = client.post(PREFIX + '/lessons/lesson-a/classrooms', json=classroom_body(term_id, 4),
                                  headers=write_headers(version=2, key='rejected-freeze'))
    check_response('createFrozenClassroom', rejected_freeze)
    assert rejected_freeze.status_code == 422
    assert rejected_freeze.json()['error']['code'] == 'FREEZE_NOT_READY'
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute('''SELECT entry_snapshot FROM term_pack_entry
            WHERE classroom_id=%s AND term_id=%s''', (room_id, term_id)).fetchone()['entry_snapshot'] == before_pack
        room = conn.execute('SELECT version,last_seq FROM classroom WHERE id=%s', (room_id,)).fetchone()
        assert room == {'version': 0, 'last_seq': 0}
        assert conn.execute('SELECT count(*) AS n FROM classroom_event WHERE classroom_id=%s',
                            (room_id,)).fetchone()['n'] == 0
        assert conn.execute('SELECT count(*) AS n FROM outbox WHERE classroom_id=%s',
                            (room_id,)).fetchone()['n'] == 0
        assert conn.execute("SELECT version FROM lesson WHERE id='lesson-a'").fetchone()['version'] == 2


def test_revocation_disable_nonowner_and_production_identity(client, db, term_identity, check_response):
    create_url = PREFIX + '/courses/course-a/terms'
    request = {'json': term_body('Sensitive'), 'headers': write_headers(key='sensitive-create')}
    created = client.post(create_url, **request)
    check_response('createTerm', created)
    term_id = created.json()['id']
    for headers, expected in ((STUDENT, 403), (OTHER, 403), (OUTSIDER, 404)):
        patch = client.patch(PREFIX + '/terms/' + term_id, json={'name': 'No'},
                             headers=write_headers(actor=headers))
        check_response('editTerm', patch)
        assert patch.status_code == expected
        review = client.post(PREFIX + '/terms/' + term_id + '/review', json={'decision': 'confirmed'},
                             headers=write_headers(actor=headers))
        check_response('reviewTerm', review)
        assert review.status_code == expected

    with db.admin.transaction() as conn:
        conn.execute("""UPDATE course_member SET revoked_at=now()
            WHERE course_id='course-a' AND user_id='teacher-010c'""")
    replay = client.post(create_url, **request)
    check_response('createTerm', replay)
    assert replay.status_code == 404
    revoked_read = client.get(PREFIX + '/terms/' + term_id, headers=TEACHER)
    check_response('getTerm', revoked_read)
    assert revoked_read.status_code == 404
    with db.admin.transaction() as conn:
        conn.execute("""UPDATE course_member SET revoked_at=NULL
            WHERE course_id='course-a' AND user_id='teacher-010c'""")
        conn.execute("UPDATE user_mapping SET disabled_at=now() WHERE id='teacher-010c'")
    disabled = client.post(create_url, **request)
    check_response('createTerm', disabled)
    assert disabled.status_code == 404

    production = create_app(Settings())
    production.include_router(create_router(db.runtime, ProductionIdentity()))
    with TestClient(production) as prod:
        read = prod.get(PREFIX + '/terms/term-a', headers=TEACHER)
        check_response('getTerm', read)
        assert read.status_code == 401
        write = prod.post(create_url, json=term_body(), headers=write_headers())
        check_response('createTerm', write)
        assert write.status_code == 401


def test_concurrent_edit_and_review_have_one_winner(client, db, check_response):
    url = PREFIX + '/terms/term-a'
    barrier = threading.Barrier(2)

    def edit(name, key):
        barrier.wait()
        return client.patch(url, json={'name': name}, headers=write_headers(key=key))

    with ThreadPoolExecutor(max_workers=2) as pool:
        edits = list(pool.map(lambda args: edit(*args), [('Race A', 'edit-race-a'), ('Race B', 'edit-race-b')]))
    for response in edits:
        check_response('editTerm', response)
    assert sorted(response.status_code for response in edits) == [200, 409]
    assert next(response for response in edits if response.status_code == 409).json()[
        'error']['code'] == 'VERSION_CONFLICT'

    review_barrier = threading.Barrier(2)

    def review(decision, key):
        review_barrier.wait()
        return client.post(url + '/review', json={'decision': decision},
                           headers=write_headers(version=2, key=key))

    with ThreadPoolExecutor(max_workers=2) as pool:
        reviews = list(pool.map(lambda args: review(*args),
                                [('confirmed', 'review-race-a'), ('rejected', 'review-race-b')]))
    for response in reviews:
        check_response('reviewTerm', response)
    assert sorted(response.status_code for response in reviews) == [200, 409]
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT current_version FROM term WHERE id='term-a'").fetchone()[
            'current_version'] == 3
        assert conn.execute("SELECT count(*) AS n FROM term_version WHERE term_id='term-a'").fetchone()['n'] == 3
        assert conn.execute("""SELECT count(*) AS n FROM term_review_audit
            WHERE term_id='term-a' AND term_version=3""").fetchone()['n'] == 1
        assert conn.execute("""SELECT count(*) AS n FROM idempotency_record
            WHERE scope='term:term-a'""").fetchone()['n'] == 2


def test_merged_term_rejects_patch_and_review_without_silent_unmerge(client, db, check_response):
    add_term(db, 'target-a')
    with db.admin.transaction() as conn:
        conn.execute("""INSERT INTO term_version
            (term_id,course_id,version,name,english,code,aliases,explanation,
             explanation_review,inclusion,merged_into_id,merged_into_version,
             sign_resource,created_by,reviewed_by,reviewed_at)
            SELECT term_id,course_id,2,name,english,code,aliases,explanation,
             'confirmed','merged','target-a',1,sign_resource,created_by,reviewed_by,reviewed_at
            FROM term_version WHERE term_id='term-a' AND version=1""")
        conn.execute("""INSERT INTO term_source
            SELECT 'term-a',2,ppt_page_id,region_id,deck_version,quote
            FROM term_source WHERE term_id='term-a' AND term_version=1""")
        conn.execute("UPDATE term SET current_version=2 WHERE id='term-a'")
    current = client.get(PREFIX + '/terms/term-a', headers=TEACHER)
    check_response('getTerm', current)
    assert current.json()['inclusion'] == 'merged' and current.json()['merged_into_id'] == 'target-a'
    patch = client.patch(PREFIX + '/terms/term-a', json={'inclusion': 'included'},
                         headers=write_headers(version=2, key='unmerge-patch'))
    check_response('editTerm', patch)
    assert patch.status_code == 409 and patch.json()['error']['code'] == 'INVALID_STATE'
    assert patch.json()['error']['details']['reason'] == 'merged_term_requires_separate_merge_task'
    review = client.post(PREFIX + '/terms/term-a/review', json={'decision': 'rejected'},
                         headers=write_headers(version=2, key='unmerge-review'))
    check_response('reviewTerm', review)
    assert review.status_code == 409 and review.json()['error']['code'] == 'INVALID_STATE'
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT current_version FROM term WHERE id='term-a'").fetchone()[
            'current_version'] == 2
        assert conn.execute("SELECT count(*) AS n FROM term_version WHERE term_id='term-a'").fetchone()['n'] == 2
        assert conn.execute("""SELECT count(*) AS n FROM term_review_audit
            WHERE term_id='term-a'""").fetchone()['n'] == 1
        assert conn.execute("""SELECT count(*) AS n FROM idempotency_record
            WHERE key IN ('unmerge-patch','unmerge-review')""").fetchone()['n'] == 0


def test_audit_idempotency_failures_roll_back_and_database_outage_is_503(
        client, db, monkeypatch, check_response):
    original_execute_once = terms_router.execute_once

    class FailIdempotencyInsert:
        def __init__(self, conn):
            self.conn = conn

        def execute(self, query, params=None):
            if 'INSERT INTO idempotency_record' in str(query):
                raise RuntimeError('injected idempotency insert failure')
            return self.conn.execute(query, params)

        def __getattr__(self, name):
            return getattr(self.conn, name)

    def fail_idempotency(conn, **kwargs):
        return original_execute_once(FailIdempotencyInsert(conn), **kwargs)

    monkeypatch.setattr(terms_router, 'execute_once', fail_idempotency)
    failed_create = client.post(PREFIX + '/courses/course-a/terms', json=term_body(),
                                headers=write_headers(key='idem-failure'))
    check_response('createTerm', failed_create)
    assert failed_create.status_code == 500
    monkeypatch.setattr(terms_router, 'execute_once', original_execute_once)
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT version FROM course WHERE id='course-a'").fetchone()['version'] == 1
        assert conn.execute("SELECT count(*) AS n FROM term WHERE course_id='course-a'").fetchone()['n'] == 1
        assert not conn.execute("SELECT 1 FROM idempotency_record WHERE key='idem-failure'").fetchone()

    def fail_audit(*args):
        raise RuntimeError('injected audit failure')

    monkeypatch.setattr(terms_router, '_insert_review_audit', fail_audit)
    failed_review = client.post(PREFIX + '/terms/term-a/review', json={'decision': 'confirmed'},
                                headers=write_headers(key='audit-failure'))
    check_response('reviewTerm', failed_review)
    assert failed_review.status_code == 500
    monkeypatch.undo()
    with db.runtime.transaction(snapshot=True) as conn:
        assert conn.execute("SELECT current_version FROM term WHERE id='term-a'").fetchone()[
            'current_version'] == 1
        assert conn.execute("SELECT count(*) AS n FROM term_version WHERE term_id='term-a'").fetchone()['n'] == 1
        assert conn.execute("""SELECT count(*) AS n FROM term_review_audit
            WHERE term_id='term-a'""").fetchone()['n'] == 1
        assert not conn.execute("SELECT 1 FROM idempotency_record WHERE key='audit-failure'").fetchone()

    db.runtime.dsn = 'postgresql://invalid:secret@127.0.0.1:1/postgres'
    unavailable_read = client.get(PREFIX + '/courses/course-a/terms', headers=TEACHER)
    check_response('listTerms', unavailable_read)
    assert unavailable_read.status_code == 503
    assert unavailable_read.json()['error']['code'] == 'TEMPORARILY_UNAVAILABLE'
    assert '127.0.0.1' not in unavailable_read.text and 'secret' not in unavailable_read.text
    unavailable_write = client.post(PREFIX + '/courses/course-a/terms', json=term_body(),
                                    headers=write_headers(key='outage'))
    check_response('createTerm', unavailable_write)
    assert unavailable_write.status_code == 503
    assert '127.0.0.1' not in unavailable_write.text and 'secret' not in unavailable_write.text

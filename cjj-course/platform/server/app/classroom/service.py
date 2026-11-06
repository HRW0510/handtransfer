"""Caller owns the transaction; no process-local classroom facts."""
from datetime import datetime, timezone
from uuid import uuid4
from psycopg.types.json import Jsonb
from app.core import acl
from app.core.errors import Fault
from app.core.transactions import lock_classroom, append_event
from .contracts import entity, validate, MAX_INTEGER


def require(test, status=422, code='INVALID_REFERENCE'):
    if not test:
        raise Fault(status, code)


def now():
    return datetime.now(timezone.utc).isoformat()


def room(c, cid):
    r = c.execute('SELECT * FROM classroom WHERE id=%s', (cid,)).fetchone()
    require(r, 404, 'NOT_FOUND')
    return r


def read_acl(c, actor, r, owner=False):
    # Deliberately no FOR SHARE: this runs inside REPEATABLE READ READ ONLY.
    m = c.execute('''SELECT m.role,co.owner_teacher_id FROM course_member m
        JOIN user_mapping u ON u.id=m.user_id JOIN course co ON co.id=m.course_id
        WHERE m.user_id=%s AND m.course_id=%s AND m.revoked_at IS NULL
        AND u.disabled_at IS NULL''', (actor, r['course_id'])).fetchone()
    require(m, 404, 'NOT_FOUND')
    if owner:
        require(m['role'] == 'teacher' and m['owner_teacher_id'] == actor, 403, 'FORBIDDEN')
    return m


def pages(c, r):
    rows = c.execute('''SELECT * FROM ppt_page WHERE lesson_id=%s AND deck_id=%s
        AND deck_version=%s ORDER BY page_number,id''',
        (r['lesson_id'], r['deck_id'], r['deck_version'])).fetchall()
    return [page_entity(c, p) for p in rows]


def page_entity(c, page):
    return entity('Page', page, regions=[dict(id=x['id'],kind=x['kind'],text=x['text'],
        bbox=[x[k] for k in ('x','y','w','h')]) for x in c.execute(
            'SELECT * FROM page_region WHERE ppt_page_id=%s ORDER BY id', (page['id'],))])


def pack(c, r):
    p = c.execute('SELECT * FROM term_pack WHERE id=%s', (r['term_pack_id'],)).fetchone()
    return entity('TermPack', p, entries=[e['entry_snapshot'] for e in c.execute(
        'SELECT entry_snapshot FROM term_pack_entry WHERE classroom_id=%s ORDER BY term_id', (r['id'],))])


def quiz(c, qid, version, lesson):
    q = c.execute('SELECT *,quiz_id AS id FROM quiz_version WHERE quiz_id=%s AND version=%s AND lesson_id=%s',
                  (qid, version, lesson)).fetchone()
    require(q)
    return entity('Quiz', q, ppt_page_ids=[x['ppt_page_id'] for x in c.execute(
        'SELECT ppt_page_id FROM quiz_page WHERE quiz_id=%s AND quiz_version=%s ORDER BY ppt_page_id', (qid,version))])


def saved_quizzes(c, r):
    # Saved immutable versions, never mutable drafts. Keep the exact version in each item.
    return [quiz(c, q['quiz_id'],q['version'],r['lesson_id']) for q in c.execute(
        'SELECT quiz_id,version FROM quiz_version WHERE lesson_id=%s ORDER BY quiz_id,version', (r['lesson_id'],))]


def captions(c, r, caption_id=None, text_version=None):
    where, args = 'v.text_version=h.current_text_version', [r['id']]
    if caption_id is not None:
        where, args = 'v.caption_id=%s AND v.text_version=%s', [r['id'],caption_id,text_version]
    rows = c.execute('''SELECT v.*,v.caption_id AS id,v.entity_version AS version
        FROM caption_revision v JOIN caption h ON (h.classroom_id,h.id)=(v.classroom_id,v.caption_id)
        WHERE v.classroom_id=%s AND ''' + where + ' ORDER BY v.created_at,v.caption_id', args).fetchall()
    result = []
    for v in rows:
        s = c.execute('''SELECT s.* FROM caption_sign_current p JOIN sign_result s ON s.id=p.result_id
            WHERE p.classroom_id=%s AND p.caption_id=%s AND p.text_version=%s''',
            (r['id'],v['id'],v['text_version'])).fetchone()
        sign = {k:s[k] for k in ('status','source_text_version','resource_id','resource_version','error_code')} if s else v['initial_sign']
        result.append(entity('Caption', v, sign=sign))
    return result


def snapshot(c, r):
    active = None
    if r['active_publication_id']:
        active = c.execute('SELECT content_snapshot FROM quiz_publication WHERE id=%s',
                           (r['active_publication_id'],)).fetchone()['content_snapshot']
    return entity('Snapshot', r, classroom_id=r['id'], server_time=now(),
                  active_quiz=active, captions=captions(c,r))


def create(c, actor, lesson_id, body, version):
    lesson = c.execute('SELECT * FROM lesson WHERE id=%s FOR UPDATE', (lesson_id,)).fetchone()
    require(lesson['version'] == version, 409, 'VERSION_CONFLICT')
    require(version < MAX_INTEGER,409,'INVALID_STATE')
    require(body['teacher_id'] == actor, 403, 'FORBIDDEN')
    deck = c.execute('''SELECT * FROM deck_version WHERE lesson_id=%s AND deck_id=%s
        AND deck_version=%s AND status='ready' FOR SHARE''',
        (lesson_id,body['deck_id'],body['deck_version'])).fetchone()
    require(deck and deck['status'] == 'ready', 422, 'FREEZE_NOT_READY')
    r = dict(lesson_id=lesson_id, deck_id=body['deck_id'],deck_version=body['deck_version'])
    frozen_pages = pages(c,r)
    require(frozen_pages, 422, 'FREEZE_NOT_READY')
    require(body['ppt_page_id'] in {p['id'] for p in frozen_pages})
    require(all(p['source_file_id'] == deck['source_file_id'] for p in frozen_pages))
    refs = body['term_refs']
    require(len({x['term_id'] for x in refs}) == len(refs))
    entries = []
    for ref in sorted(refs, key=lambda x:x['term_id']):
        t = c.execute('''SELECT * FROM term_version WHERE term_id=%s AND version=%s
            AND course_id=%s''', (ref['term_id'],ref['term_version'],lesson['course_id'])).fetchone()
        require(t)
        require(t['inclusion'] == 'included' and t['explanation_review'] == 'confirmed',422,'FREEZE_NOT_READY')
        sign = t['sign_resource']
        if sign.get('status') == 'available' or sign.get('resource_id') is not None:
            require(sign.get('resource_id') and sign.get('resource_version'))
            require(c.execute('''SELECT 1 FROM media_resource WHERE course_id=%s
                AND resource_id=%s AND resource_version=%s''',
                (lesson['course_id'],sign['resource_id'],sign['resource_version'])).fetchone())
        sources = c.execute('''SELECT ppt_page_id,deck_version,region_id,quote FROM term_source
            WHERE term_id=%s AND term_version=%s ORDER BY ppt_page_id,region_id''',
            (ref['term_id'],ref['term_version'])).fetchall()
        require(sources)
        for src in sources:
            p = next((p for p in frozen_pages if p['id'] == src['ppt_page_id']), None)
            require(p and src['deck_version'] == p['deck_version'])
            reg = next((x for x in p['regions'] if x['id'] == src['region_id']), None)
            require(reg and src['quote'].strip() and src['quote'] in reg['text'])
        entries.append(validate('PackEntry', dict(ref, explanation=t['explanation'],
            explanation_review=t['explanation_review'],sign_resource=t['sign_resource'],sources=sources)))
    cid, pid = str(uuid4()), str(uuid4())
    usage = [{'term_id':e['term_id'],'state':'unseen'} for e in entries]
    c.execute('''INSERT INTO classroom(id,course_id,lesson_id,teacher_id,status,deck_id,deck_version,
        current_ppt_page_id,term_pack_id,term_usage) VALUES (%s,%s,%s,%s,'not_started',%s,%s,%s,%s,%s)''',
        (cid,lesson['course_id'],lesson_id,actor,body['deck_id'],body['deck_version'],body['ppt_page_id'],pid,Jsonb(usage)))
    c.execute('INSERT INTO term_pack(id,classroom_id,lesson_id,frozen_at) VALUES (%s,%s,%s,now())', (pid,cid,lesson_id))
    for e in entries:
        c.execute('INSERT INTO term_pack_entry VALUES (%s,%s,%s,%s,%s,%s)',
            (cid,pid,lesson['course_id'],e['term_id'],e['term_version'],Jsonb(e)))
    c.execute('UPDATE lesson SET version=version+1,updated_at=now() WHERE id=%s', (lesson_id,))
    return 201, entity('Classroom', room(c,cid))


def emit(c, r, kind, payload):
    usage = r['term_usage']
    if kind in ('classroom_started','page_changed'):
        page = payload.get('ppt_page_id',r['current_ppt_page_id'])
        current = {e['term_id'] for e in pack(c,r)['entries'] if any(s['ppt_page_id']==page for s in e['sources'])}
        usage = [dict(t,state='current' if t['term_id'] in current else 'seen' if t['state']=='current' else t['state']) for t in usage]
    elif kind in ('classroom_ended', 'caption_appended'):
        # Local captions have no term references.
        usage = [dict(t,state='seen' if t['state']=='current' else t['state']) for t in usage]
    c.execute('UPDATE classroom SET term_usage=%s WHERE id=%s', (Jsonb(usage),r['id']))
    append_event(c,r['id'],kind,dict(payload,term_usage=usage))
    r.update(term_usage=usage)


def append_local_caption(c, cid, text):
    r = lock_classroom(c, cid)
    require(r['status'] == 'live', 409, 'INVALID_STATE')
    caption_id, stamp = str(uuid4()), now()
    caption = validate('Caption', dict(
        id=caption_id, classroom_id=cid, ppt_page_id=r['current_ppt_page_id'],
        version=1, text_version=1, text=text, term_refs=[], created_at=stamp,
        updated_at=stamp, sign=dict(status='text_only', source_text_version=1,
                                    resource_id=None, resource_version=None, error_code=None)))
    c.execute('''INSERT INTO caption(classroom_id,id,current_text_version,version,created_at,updated_at)
        VALUES (%s,%s,1,1,%s,%s)''', (cid,caption_id,stamp,stamp))
    c.execute('''INSERT INTO caption_revision(classroom_id,caption_id,text_version,ppt_page_id,
        text,term_refs,initial_sign,entity_version,created_at,updated_at)
        VALUES (%s,%s,1,%s,%s,'[]',%s,1,%s,%s)''',
        (cid,caption_id,caption['ppt_page_id'],text,Jsonb(caption['sign']),stamp,stamp))
    emit(c, r, 'caption_appended', dict(caption=caption))
    return caption


def control(c, cid, action, body, version):
    r = lock_classroom(c,cid,version)
    require(r['status'] == ('not_started' if action=='start' else 'live'),409,'INVALID_STATE')
    if action == 'start':
        stamp = now()
        c.execute("UPDATE classroom SET status='live',started_at=%s WHERE id=%s", (stamp,cid))
        emit(c,r,'classroom_started',dict(status='live',started_at=stamp))
    elif action == 'page':
        acl.frozen_page(c,cid,body['ppt_page_id'])
        if body['ppt_page_id'] != r['current_ppt_page_id']:
            c.execute('UPDATE classroom SET current_ppt_page_id=%s WHERE id=%s', (body['ppt_page_id'],cid))
            emit(c,r,'page_changed',body)
    elif action == 'quizzes/publish':
        require(not r['active_publication_id'],409,'QUIZ_ALREADY_ACTIVE')
        q = quiz(c,body['quiz_id'],body['quiz_version'],r['lesson_id'])
        for page in q['ppt_page_ids']:
            acl.frozen_page(c,cid,page)
        pid = str(uuid4())
        c.execute('''INSERT INTO quiz_publication(id,classroom_id,lesson_id,quiz_id,quiz_version,
            content_snapshot,status,published_at) VALUES (%s,%s,%s,%s,%s,%s,'active',now())''',
            (pid,cid,r['lesson_id'],q['id'],q['version'],Jsonb(q)))
        c.execute('UPDATE classroom SET active_publication_id=%s,active_quiz_id=%s,active_quiz_version=%s WHERE id=%s', (pid,q['id'],q['version'],cid))
        emit(c,r,'quiz_published',dict(publication_id=pid,quiz=q))
    else:
        if action == 'quizzes/close':
            require(r['active_publication_id'] and r['active_publication_id']==body['publication_id'],409,'QUIZ_NOT_ACTIVE')
        if r['active_publication_id']:
            c.execute("UPDATE quiz_publication SET status='closed',closed_at=now(),version=version+1,updated_at=now() WHERE id=%s", (r['active_publication_id'],))
            c.execute('UPDATE classroom SET active_publication_id=NULL,active_quiz_id=NULL,active_quiz_version=NULL WHERE id=%s', (cid,))
            emit(c,r,'quiz_closed',dict(publication_id=r['active_publication_id'],quiz_id=r['active_quiz_id'],reason='teacher_closed' if action=='quizzes/close' else 'classroom_ended'))
        if action == 'end':
            stamp = now()
            c.execute("UPDATE classroom SET status='ended',ended_at=%s WHERE id=%s", (stamp,cid))
            emit(c,r,'classroom_ended',dict(status='ended',ended_at=stamp))
    return 200, entity('ControlResult',room(c,cid),classroom_id=cid)

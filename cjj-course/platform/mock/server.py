"""Fictional loopback-only HTTP mock. No third-party dependencies."""
import argparse
from copy import deepcopy
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading
from urllib.parse import urlsplit, parse_qs
from reducer import apply

PREFIX = '/api/classroom/v1'
FIXTURE = Path(__file__).resolve().parents[1] / 'docs/fixtures/classroom-v0.1.json'


def now():
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


class Fault(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code


def require(ok, status=422, code='INVALID_REFERENCE'):
    if not ok:
        raise Fault(status, code)


class Store:
    def __init__(self):
        self.lock = threading.RLock()
        self.reset()

    def reset(self):
        self.fixture = json.loads(FIXTURE.read_text(encoding='utf-8-sig'))
        self.e = deepcopy(self.fixture['entities'])
        self.states = {s['snapshot']['classroom_id']: deepcopy(s['snapshot']) for s in self.fixture['scenes'] if s['id'] in ('not_started', 'empty_terms')}
        self.logs = {k: [] for k in self.states}
        self.keys = {}
        self.feedback = {}
        self.caption_versions = {}
        # Reserve fixture IDs even when their scene is not the initial state.
        self.caption_ids = {c['id'] for c in self.e['captions']}
        for scene in self.fixture['scenes']:
            self.caption_ids.update(c['id'] for c in scene['snapshot']['captions'])
        self.next_caption_id = 1
        for cid, state in self.states.items():
            for c in state['captions']:
                self.caption_versions[(cid, c['id'], c['text_version'])] = deepcopy(c)

    def auth(self, uid, classroom=None, course='course-demo', teacher=False):
        users = {u['id']: u for u in self.e['users']}
        require(uid in users, 401, 'UNAUTHENTICATED')
        require(any(m['user_id'] == uid and m['course_id'] == course for m in self.e['memberships']), 403, 'FORBIDDEN')
        if classroom:
            require(classroom in self.states, 404, 'NOT_FOUND')
        if teacher:
            require(users[uid]['role'] == 'teacher', 403, 'FORBIDDEN')
            require(uid == self.e['courses'][0]['owner_teacher_id'], 403, 'FORBIDDEN')
            if classroom:
                require(next(c for c in self.e['classrooms'] if c['id'] == classroom)['teacher_id'] == uid, 403, 'FORBIDDEN')

    def pack(self, cid):
        return next(p for p in self.e['term_packs'] if p['id'] == self.states[cid]['term_pack_id'])

    def pages(self, cid):
        s = self.states[cid]
        return [p for p in self.e['ppt_pages'] if p['lesson_id'] == s['lesson_id'] and p['deck_id'] == s['deck_id'] and p['deck_version'] == s['deck_version']]

    def usage(self, cid, kind, payload):
        s = self.states[cid]
        current = set()
        if kind in ('page_changed', 'classroom_started'):
            page = payload.get('ppt_page_id', s['current_ppt_page_id'])
            current = {e['term_id'] for e in self.pack(cid)['entries'] if any(src['ppt_page_id'] == page for src in e['sources'])}
        elif kind in ('caption_appended', 'caption_revised'):
            current = {r['term_id'] for r in payload['caption']['term_refs']}
        else:
            return [dict(t, state='seen' if kind == 'classroom_ended' and t['state'] == 'current' else t['state']) for t in s['term_usage']]
        return [dict(t, state='current' if t['term_id'] in current else ('seen' if t['state'] == 'current' else t['state'])) for t in s['term_usage']]

    def emit(self, cid, kind, payload):
        n = self.states[cid]['last_seq'] + 1
        payload = deepcopy(payload)
        payload['term_usage'] = self.usage(cid, kind, payload)
        event = dict(event_id=f'{cid}-event-{n}', classroom_id=cid, seq=n, version=n, occurred_at=now(), type=kind, payload=payload)
        self.states[cid] = apply(self.states[cid], event)
        self.logs[cid].append(event)

    def context(self, cid, b):
        if b.get('ppt_page_id') is not None:
            require(b['ppt_page_id'] in [p['id'] for p in self.pages(cid)])
        for a, v in [('caption_id', 'caption_text_version'), ('term_id', 'term_version')]:
            require((b.get(a) is None) == (b.get(v) is None))
        if b.get('caption_id'):
            require((cid, b['caption_id'], b['caption_text_version']) in self.caption_versions)
        if b.get('term_id'):
            require(any(e['term_id'] == b['term_id'] and e['term_version'] == b['term_version'] for e in self.pack(cid)['entries']))

    def dispatch(self, method, path, query, uid, headers, b):
        if path == '/health' and method == 'GET':
            return 200, {'status': 'ok', 'mock': True}, {}
        if path == '/mock/reset' and method == 'POST':
            self.auth(uid, teacher=True)
            self.reset()
            return 200, {'reset': True}, {}
        require(path.startswith(PREFIX + '/'), 404, 'NOT_FOUND')
        require(method == 'GET' or not query, 400, 'BAD_REQUEST')
        route = path[len(PREFIX):].strip('/').split('/')
        cid = route[1] if route[0] == 'classrooms' and len(route) > 1 else None
        fid = route[1] if route[0] == 'feedback' and len(route) == 2 else None
        if fid:
            require(fid in self.feedback, 404, 'NOT_FOUND')
            cid = self.feedback[fid]['classroom_id']
        writing = method != 'GET'
        feedback_post = writing and route[-1] == 'feedback'
        self.auth(uid, cid, teacher=writing and not feedback_post)
        if method == 'GET':
            if route == ['courses']:
                value = {'items': self.e['courses'], 'next_cursor': None}
            elif route == ['courses', 'course-demo']:
                value = self.e['courses'][0]
            elif route == ['courses', 'course-demo', 'lessons']:
                value = {'items': self.e['lessons'], 'next_cursor': None}
            elif route == ['lessons', 'lesson-demo']:
                value = self.e['lessons'][0]
            elif cid:
                action = '/'.join(route[2:])
                s = self.states[cid]
                if action == 'snapshot': value = s
                elif action == 'term-pack': value = self.pack(cid)
                elif action == 'deck': value = dict(deck_id=s['deck_id'], deck_version=s['deck_version'], items=self.pages(cid), next_cursor=None)
                elif action.startswith('ppt-pages/'):
                    value = next((p for p in self.pages(cid) if p['id'] == route[-1]), None)
                    require(value is not None, 404, 'NOT_FOUND')
                elif action == 'captions': value = {'items': s['captions'], 'next_cursor': None}
                elif action == 'quizzes': value = {'items': self.e['quizzes'], 'next_cursor': None}
                elif action == 'feedback':
                    value = {'items': [f for f in self.feedback.values() if f['classroom_id'] == cid and (uid == 'teacher-demo' or f['author_id'] == uid)], 'next_cursor': None}
                elif action == 'events':
                    after = int(query.get('after_seq', ['0'])[0])
                    value = {'snapshot': s, 'events': []} if after < 0 or after > s['last_seq'] else {'snapshot': None, 'events': [e for e in self.logs[cid] if e['seq'] > after]}
                else: raise Fault(404, 'NOT_FOUND')
            else: raise Fault(404, 'NOT_FOUND')
            return 200, deepcopy(value), {}
        require(cid is not None, 404, 'NOT_FOUND')
        key, version = headers.get('Idempotency-Key'), headers.get('If-Match')
        require(key and version is not None, 428, 'PRECONDITION_REQUIRED')
        fingerprint = json.dumps([method, path, b, version], sort_keys=True, ensure_ascii=False, separators=(',', ':'))
        scope = (uid, cid, key)
        if scope in self.keys:
            old, status, value = self.keys[scope]
            require(old == fingerprint, 409, 'IDEMPOTENCY_CONFLICT')
            return status, deepcopy(value), {'Idempotency-Replayed': 'true'}
        target = self.feedback[fid] if fid else self.states[cid]
        require(version == f'"{target["version"]}"', 409, 'VERSION_CONFLICT')
        status = 200
        s = self.states[cid]
        action = '/'.join(route[2:])
        if fid and method == 'PATCH':
            require(b.get('status') == 'resolved' and isinstance(b.get('resolution'), str), 422, 'VALIDATION_ERROR')
            target.update(status='resolved', resolution=b['resolution'], resolved_by=uid, version=target['version']+1, updated_at=now())
            value = target
        elif feedback_post and method == 'POST':
            self.context(cid, b)
            require(isinstance(b.get('text'), str) and 1 <= len(b['text']) <= 1000 and b.get('type') in ('explanation_unclear', 'sign_unclear', 'other'), 422, 'VALIDATION_ERROR')
            f = {k: b.get(k) for k in ('ppt_page_id', 'caption_id', 'caption_text_version', 'term_id', 'term_version', 'type', 'text')}
            f.update(id=f'feedback-{len(self.feedback)+1}', classroom_id=cid, author_id=uid, version=1, created_at=now(), updated_at=now(), status='open', resolution=None, resolved_by=None)
            self.feedback[f['id']] = f
            status, value = 201, f
        else:
            require(method == 'POST', 404, 'NOT_FOUND')
            require(s['status'] == ('not_started' if action == 'start' else 'live'), 409, 'INVALID_STATE')
            if action == 'start': self.emit(cid, 'classroom_started', {'started_at': now(), 'status': 'live'})
            elif action == 'page':
                require(b.get('ppt_page_id') in [p['id'] for p in self.pages(cid)])
                if b['ppt_page_id'] != s['current_ppt_page_id']: self.emit(cid, 'page_changed', b)
            elif action == 'quizzes/publish':
                require(s['active_publication_id'] is None, 409, 'QUIZ_ALREADY_ACTIVE')
                q = next((q for q in self.e['quizzes'] if q['id'] == b.get('quiz_id') and q['version'] == b.get('quiz_version') and q['lesson_id'] == s['lesson_id']), None)
                require(q is not None)
                self.emit(cid, 'quiz_published', {'publication_id': f'pub-{cid}-{s["last_seq"]+1}', 'quiz': q})
            elif action in ('quizzes/close', 'end'):
                if action == 'quizzes/close': require(s['active_publication_id'] is not None and s['active_publication_id'] == b.get('publication_id'), 409, 'QUIZ_NOT_ACTIVE')
                if s['active_publication_id']:
                    self.emit(cid, 'quiz_closed', dict(publication_id=s['active_publication_id'], quiz_id=s['active_quiz_id'], reason='teacher_closed' if action == 'quizzes/close' else 'classroom_ended'))
                if action == 'end': self.emit(cid, 'classroom_ended', dict(status='ended', ended_at=now()))
            elif action == 'simulate/caption':
                require(isinstance(b.get('text'), str) and b['text'], 422, 'VALIDATION_ERROR')
                self.context(cid, b)
                refs = b.get('term_refs', [])
                for r in refs: self.context(cid, r)
                if 'id' in b:
                    require(isinstance(b['id'], str) and bool(b['id']), 422, 'VALIDATION_ERROR')
                    caption_id = b['id']
                else:
                    while f'caption-auto-{self.next_caption_id}' in self.caption_ids:
                        self.next_caption_id += 1
                    caption_id = f'caption-auto-{self.next_caption_id}'
                    self.next_caption_id += 1
                old = next((c for c in s['captions'] if c['id'] == caption_id), None)
                c = dict(id=caption_id, classroom_id=cid, ppt_page_id=b.get('ppt_page_id'), text=b['text'], text_version=old['text_version']+1 if old else 1, term_refs=refs, version=old['version']+1 if old else 1, created_at=old['created_at'] if old else now(), updated_at=now())
                c['sign'] = dict(status='pending', source_text_version=c['text_version'], resource_id=None, resource_version=None, error_code=None)
                self.emit(cid, 'caption_revised' if old else 'caption_appended', {'caption': c})
                self.caption_versions[(cid, c['id'], c['text_version'])] = deepcopy(c)
                self.caption_ids.add(c['id'])
            elif action == 'simulate/sign':
                c = next((c for c in s['captions'] if c['id'] == b.get('caption_id')), None)
                require(c is not None)
                require(c['text_version'] == b.get('text_version'), 409, 'STALE_TEXT')
                sign = b.get('sign', {})
                require(sign.get('source_text_version') == c['text_version'] and sign.get('status') in ('available', 'failed', 'text_only'))
                require(sign['status'] != 'available' or (sign.get('resource_id') and isinstance(sign.get('resource_version'), int)))
                self.emit(cid, 'sign_updated', b)
            else: raise Fault(404, 'NOT_FOUND')
            value = {k: self.states[cid][k] for k in ('classroom_id', 'version', 'last_seq', 'status', 'active_quiz_id', 'active_publication_id')}
        self.keys[scope] = (fingerprint, status, deepcopy(value))
        return status, deepcopy(value), {}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args): pass

    def handle_request(self):
        try:
            length = int(self.headers.get('Content-Length', '0'))
            require(0 <= length <= 65536, 413, 'FILE_TOO_LARGE')
            body = json.loads(self.rfile.read(length)) if length else {}
            require(isinstance(body, dict), 400, 'BAD_REQUEST')
            url = urlsplit(self.path)
            with self.server.store.lock:
                status, value, extra = self.server.store.dispatch(self.command, url.path, parse_qs(url.query), self.headers.get('X-Mock-User'), self.headers, body)
        except Fault as e:
            status, value, extra = e.status, {'error': {'code': e.code, 'message': e.code, 'request_id': 'mock-request', 'details': {}}}, {}
        except (ValueError, TypeError, KeyError):
            status, value, extra = 400, {'error': {'code': 'BAD_REQUEST', 'message': 'Invalid JSON or fields', 'request_id': 'mock-request', 'details': {}}}, {}
        data = json.dumps(value, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        for k, v in dict(extra, **{'Content-Type': 'application/json; charset=utf-8', 'Content-Length': str(len(data)), 'Cache-Control': 'no-store'}).items(): self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = do_PATCH = handle_request


def make_server(port=8765):
    server = ThreadingHTTPServer(('127.0.0.1', port), Handler)
    server.store = Store()
    return server


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=8765)
    args = parser.parse_args()
    server = make_server(args.port)
    print(f'MOCK http://127.0.0.1:{server.server_port}', flush=True)
    try: server.serve_forever()
    except KeyboardInterrupt: pass
    finally: server.server_close()

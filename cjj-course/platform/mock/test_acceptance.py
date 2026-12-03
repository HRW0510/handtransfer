import json
import threading
import unittest
from copy import deepcopy
from http.client import HTTPConnection
from server import make_server, PREFIX, FIXTURE
from reducer import Consumer


class Acceptance(unittest.TestCase):
    def setUp(self):
        self.server = make_server(0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.client = HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        self.addCleanup(self.close)
        self.n = 0

    def close(self):
        self.client.close()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def request(self, method, path, body=None, user='teacher-demo', version=None, key=None, client=None):
        headers = {'Content-Type': 'application/json'}
        if user is not None: headers['X-Mock-User'] = user
        if version is not None: headers['If-Match'] = f'"{version}"'
        if key is not None: headers['Idempotency-Key'] = key
        c = client or self.client
        c.request(method, path if path.startswith('/mock') or path=='/health' else PREFIX+path, json.dumps(body or {}), headers)
        r = c.getresponse()
        return r.status, json.loads(r.read()), dict(r.getheaders())

    def snap(self, cid='class-demo'):
        code, value, _ = self.request('GET', f'/classrooms/{cid}/snapshot')
        self.assertEqual(code, 200)
        return value

    def command(self, action, body=None, expected=200, cid='class-demo', **kw):
        self.n += 1
        kw.setdefault('version', self.snap(cid)['version'])
        kw.setdefault('key', str(self.n))
        result = self.request('POST', f'/classrooms/{cid}/{action}', body, **kw)
        self.assertEqual(result[0], expected, result)
        return result

    def begin(self):
        self.command('start')
        self.command('page', {'ppt_page_id':'page-demo-2'})

    def publish(self):
        return self.command('quizzes/publish', {'quiz_id':'quiz-demo','quiz_version':1})

    def assert_unchanged(self, action, body, expected=409, **kw):
        before = self.snap()
        self.command(action, body, expected, **kw)
        self.assertEqual(before, self.snap())

    def test_fixture_schema_references_and_branches(self):
        f = json.loads(FIXTURE.read_text(encoding='utf-8'))
        self.assertTrue(f['fictional'])
        e = f['entities']
        courses = {x['id'] for x in e['courses']}
        lessons = {x['id'] for x in e['lessons']}
        pages = {x['id']:x for x in e['ppt_pages']}
        terms = {(x['id'],x['version']) for x in e['terms']}
        for group in ('courses','lessons','ppt_pages','terms','term_packs','quizzes','publications','captions','feedback','classrooms'):
            for item in e[group]:
                self.assertTrue({'id','version','created_at','updated_at'} <= item.keys())
        for l in e['lessons']: self.assertIn(l['course_id'], courses)
        for p in pages.values(): self.assertIn(p['lesson_id'], lessons)
        for pack in e['term_packs']:
            self.assertIn(pack['lesson_id'], lessons)
            for term in pack['entries']:
                self.assertIn((term['term_id'],term['term_version']), terms)
                for src in term['sources']:
                    self.assertIn(src['ppt_page_id'], pages)
                    self.assertEqual(src['deck_version'],pages[src['ppt_page_id']]['deck_version'])
                    self.assertIn(src['region_id'],[r['id'] for r in pages[src['ppt_page_id']]['regions']])
        for scene in f['scenes']:
            s = scene['snapshot']
            self.assertEqual(s['version'], s['last_seq'])
            self.assertIn(s['current_ppt_page_id'], pages)
            self.assertEqual(scene['expected_page'], 'B' if s['status']=='live' and s['active_quiz_id'] else 'A')
        for branch, target in [('events','ended'), ('sign_failure_events','sign_failed')]:
            consumer = Consumer(f['scenes'][0]['snapshot'])
            status = 'not_started'
            for index,event in enumerate(f[branch],1):
                self.assertEqual(event['seq'],index)
                if event['type']=='classroom_started': self.assertEqual(status,'not_started'); status='live'
                else: self.assertEqual(status,'live')
                if event['type']=='classroom_ended': status='ended'
                consumer.receive(event,1)
            expected = next(s['snapshot'] for s in f['scenes'] if s['id']==target)
            for k in expected:
                if k != 'server_time': self.assertEqual(consumer.state[k],expected[k],k)

    def test_main_flow_join_disconnect_two_http_clients(self):
        self.begin()
        self.publish()
        other = HTTPConnection('127.0.0.1',self.server.server_port,timeout=5)
        self.addCleanup(other.close)
        r = self.request('GET','/classrooms/class-demo/snapshot',user='student-demo',client=other)
        self.assertEqual(r[1],self.snap())
        self.assertIsNotNone(r[1]['active_quiz'])
        pub = r[1]['active_publication_id']
        self.command('quizzes/close',{'publication_id':pub})
        self.assertIsNone(self.request('GET','/classrooms/class-demo/snapshot',user='student-demo',client=other)[1]['active_quiz'])
        self.command('end')
        self.assertEqual(self.snap()['status'],'ended')

    def test_idempotency_replay_before_version_and_fingerprint(self):
        original = self.command('start',key='original',version=0)
        self.command('page',{'ppt_page_id':'page-demo-2'})
        replay = self.command('start',key='original',version=0)
        self.assertEqual(original[1],replay[1])
        self.assertEqual(replay[2]['Idempotency-Replayed'],'true')
        self.assertEqual(self.snap()['last_seq'],2)
        self.assert_unchanged('start',{'extra':True},key='original',version=0)
        self.assert_unchanged('start',{},key='original',version=2)
        self.assert_unchanged('page',{'ppt_page_id':'page-demo-2'},key='original',version=0)
        self.assert_unchanged('page',{'ppt_page_id':'page-demo-1'},version=0)

    def test_invalid_publications_do_not_mutate(self):
        self.begin(); self.publish()
        self.assert_unchanged('quizzes/publish',{'quiz_id':'quiz-demo','quiz_version':1})
        self.assert_unchanged('quizzes/close',{'publication_id':'wrong'})
        self.command('end')
        self.assert_unchanged('quizzes/publish',{'quiz_id':'quiz-demo','quiz_version':1})
        self.assert_unchanged('start',{})

    def test_end_closes_active_in_order(self):
        self.begin(); self.publish(); self.command('end')
        log = self.server.store.logs['class-demo']
        self.assertEqual([e['type'] for e in log[-2:]],['quiz_closed','classroom_ended'])
        self.assertEqual(log[-2]['payload']['reason'],'classroom_ended')
        self.assertIsNone(self.snap()['active_quiz'])
        self.assertEqual(self.snap()['last_seq'],5)

    def test_acl_reads_writes_owner_and_missing_headers(self):
        for user in ('student-demo','student-other','teacher-other'):
            self.assert_unchanged('start',{},403,user=user)
        for action in ('snapshot','term-pack','deck','ppt-pages/page-demo-1','captions','feedback','events','quizzes'):
            self.assertEqual(self.request('GET','/classrooms/class-demo/'+action,user='student-other')[0],403)
        self.assertEqual(self.request('GET','/courses',user=None)[0],401)
        self.assertEqual(self.request('POST','/classrooms/class-demo/start')[0],428)
        self.assertEqual(self.request('POST','/classrooms/class-demo/feedback',{'text':'x','type':'other'},user='student-other',key='f',version=0)[0],403)

    def test_frozen_reads_and_cross_deck_rejection(self):
        for path in ('/courses','/courses/course-demo','/courses/course-demo/lessons','/lessons/lesson-demo','/classrooms/class-demo/term-pack','/classrooms/class-demo/deck','/classrooms/class-demo/ppt-pages/page-demo-1'):
            self.assertEqual(self.request('GET',path,user='student-demo')[0],200)
        self.begin()
        self.server.store.e['ppt_pages'].append(dict(self.server.store.e['ppt_pages'][0],id='foreign',deck_version=2))
        self.assert_unchanged('page',{'ppt_page_id':'foreign'},422)
        self.assertEqual(self.request('GET','/classrooms/class-demo/ppt-pages/foreign')[0],404)
        for b in ({'ppt_page_id':'foreign'}, {'caption_id':'foreign','caption_text_version':1}, {'term_id':'foreign','term_version':1}, {'term_id':'term-demo','term_version':2}):
            self.assert_unchanged('feedback',dict(b,text='x',type='other'),422,user='student-demo')

    def test_feedback_actual_classroom_and_author_filter(self):
        self.begin()
        self.command('simulate/caption',{'text':'x','term_refs':[]})
        caption_id = self.snap()['captions'][-1]['id']
        # Same lesson, other classroom: caption and frozen term references must fail.
        self.command('feedback',{'text':'x','type':'other','caption_id':caption_id,'caption_text_version':1},422,cid='class-empty',user='student-demo')
        self.command('feedback',{'text':'x','type':'other','term_id':'term-demo','term_version':1},422,cid='class-empty',user='student-demo')
        f = self.command('feedback',{'text':'x','type':'other','caption_id':caption_id,'caption_text_version':1},201,user='student-demo')[1]
        self.assertEqual(self.request('GET','/classrooms/class-demo/feedback',user='student-peer')[1]['items'],[])
        self.assertEqual(len(self.request('GET','/classrooms/class-demo/feedback')[1]['items']),1)
        before=self.snap()
        self.assertEqual(self.request('PATCH','/feedback/'+f['id'],{'status':'resolved','resolution':'recorded'},version=1,key='resolve',user='student-demo')[0],403)
        r=self.request('PATCH','/feedback/'+f['id'],{'status':'resolved','resolution':'recorded'},version=1,key='resolve')
        self.assertEqual(r[0],200); self.assertEqual(r[1]['resolved_by'],'teacher-demo')
        self.assertEqual(before,self.snap())

    def test_revision_old_callback_and_failed_sign(self):
        self.begin()
        self.command('simulate/caption',{'text':'first','id':'caption-demo','term_refs':[{'term_id':'term-demo','term_version':1}]})
        self.command('simulate/sign',{'caption_id':'caption-demo','text_version':1,'sign':{'status':'available','source_text_version':1,'resource_id':'fake','resource_version':1}})
        self.command('simulate/caption',{'text':'revised','id':'caption-demo'})
        c=self.snap()['captions'][0]
        self.assertEqual(c['text_version'],2); self.assertIsNone(c['sign']['resource_id'])
        self.assert_unchanged('simulate/sign',{'caption_id':'caption-demo','text_version':1,'sign':{'status':'available','source_text_version':1}})
        self.command('simulate/sign',{'caption_id':'caption-demo','text_version':2,'sign':{'status':'failed','source_text_version':2,'resource_id':None,'resource_version':None,'error_code':'PROVIDER_TIMEOUT'}})
        self.assertEqual(self.snap()['captions'][0]['text'],'revised')
        self.assertEqual(self.snap()['current_ppt_page_id'],'page-demo-2')
        self.command('end')
        self.assert_unchanged('simulate/caption',{'text':'late'})

    def test_reducer_duplicate_out_of_order_gap_generation_and_snapshot(self):
        initial=self.snap(); self.begin(); self.publish()
        self.command('quizzes/close',{'publication_id':self.snap()['active_publication_id']})
        events=self.request('GET','/classrooms/class-demo/events?after_seq=0')[1]['events']
        c=Consumer(initial)
        for i in (1,0,1,3): c.receive(events[i],1)
        self.assertEqual(c.state['last_seq'],2); self.assertTrue(c.needs_snapshot)
        c.receive(events[2],0); self.assertEqual(c.state['last_seq'],2)
        c.receive(events[2],1); self.assertEqual(c.state,self.snap())
        bad=dict(events[3],event_id='different'); c.receive(bad,1); self.assertTrue(c.needs_snapshot)
        c.snapshot(self.snap(),1); self.assertFalse(c.needs_snapshot)
        c.snapshot(initial,1); self.assertEqual(c.state,self.snap())
        c2=Consumer(initial); c2.receive(events[3],1)
        c2.snapshot(self.request('GET','/classrooms/class-demo/events?after_seq=999')[1]['snapshot'],1)
        self.assertEqual(c2.state,self.snap())

    def test_concurrent_publish_only_one_and_same_page_noop(self):
        self.begin()
        before = self.snap()
        self.command('page', {'ppt_page_id':'page-demo-2'})
        self.assertEqual(before, self.snap())
        barrier = threading.Barrier(2)
        results = []
        def publish(key):
            client = HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
            try:
                barrier.wait(timeout=5)
                results.append(self.request('POST','/classrooms/class-demo/quizzes/publish',{'quiz_id':'quiz-demo','quiz_version':1},version=2,key=key,client=client)[0])
            finally:
                client.close()
        workers = [threading.Thread(target=publish,args=(str(i),)) for i in range(2)]
        for w in workers: w.start()
        for w in workers: w.join(timeout=10)
        self.assertEqual(sorted(results),[200,409])
        self.assertEqual(self.snap()['last_seq'],3)

    def test_method_fingerprint_and_query_rejected(self):
        self.command('start',version=0,key='same')
        r=self.request('PATCH','/classrooms/class-demo/start',{},version=0,key='same')
        self.assertEqual(r[1]['error']['code'],'IDEMPOTENCY_CONFLICT')
        before=self.snap()
        self.assertEqual(self.request('POST','/classrooms/class-demo/page?x=1',{'ppt_page_id':'page-demo-2'},version=1,key='query')[0],400)
        self.assertEqual(before,self.snap())

    def test_empty_pack_reset_and_health(self):
        self.assertEqual(self.request('GET','/health',user=None)[0],200)
        self.assertEqual(self.snap('class-empty')['term_usage'],[])
        self.command('start')
        self.assertEqual(self.request('POST','/mock/reset',user='student-demo')[0],403)
        self.assertEqual(self.request('POST','/mock/reset')[0],200)
        self.assertEqual(self.snap()['last_seq'],0)

    def test_reducer_caption_branch_matches_http_including_usage(self):
        c=Consumer(self.snap()); self.begin()
        self.command('simulate/caption',{'text':'mock','term_refs':[{'term_id':'term-demo','term_version':1}]})
        caption_id = self.snap()['captions'][-1]['id']
        self.command('simulate/caption',{'id':caption_id,'text':'revised','term_refs':[]})
        for e in self.server.store.logs['class-demo']: c.receive(e,1)
        self.assertEqual(c.state,self.snap())
        self.assertEqual(c.state['term_usage'][0]['state'],'seen')

    def test_caption_append_three_and_revise_one_preserves_history(self):
        initial = self.snap()
        self.command('start')
        for text in ('first', 'second', 'third'):
            self.command('simulate/caption', {'text':text})
        captions = self.snap()['captions']
        self.assertEqual(len({c['id'] for c in captions}), 3)
        self.assertEqual([c['text'] for c in captions], ['first', 'second', 'third'])
        self.assertEqual([(c['text_version'], c['version']) for c in captions], [(1, 1)] * 3)
        target = captions[1]['id']
        self.command('simulate/sign', {'caption_id':target, 'text_version':1, 'sign':{
            'status':'available', 'source_text_version':1, 'resource_id':'old-sign', 'resource_version':1}})
        self.command('simulate/caption', {'id':target, 'text':'second revised'})
        revised = {c['id']:c for c in self.snap()['captions']}
        for c in (captions[0], captions[2]):
            self.assertEqual(revised[c['id']], c)
        self.assertEqual(len(revised), 3)
        self.assertEqual(revised[target]['text_version'], 2)
        self.assertEqual(revised[target]['version'], 2)
        self.assertEqual(revised[target]['sign']['status'], 'pending')
        self.assertIsNone(revised[target]['sign']['resource_id'])
        self.assertEqual(revised[target]['sign']['source_text_version'], 2)
        for c in captions:
            self.command('feedback', {'type':'other', 'text':'historical', 'caption_id':c['id'],
                                     'caption_text_version':1}, 201, user='student-demo')
            self.assertEqual(self.server.store.caption_versions[('class-demo', c['id'], 1)], c)
        self.command('feedback', {'type':'other', 'text':'current', 'caption_id':target,
                                 'caption_text_version':2}, 201, user='student-demo')
        error = self.command('simulate/sign', {'caption_id':target, 'text_version':1,
                             'sign':{'status':'available', 'source_text_version':1}}, 409)
        self.assertEqual(error[1]['error']['code'], 'STALE_TEXT')
        self.assertEqual({c['id']:c for c in self.snap()['captions']}, revised)
        consumer = Consumer(initial)
        for event in self.server.store.logs['class-demo']:
            consumer.receive(event, 1)
        self.assertEqual(consumer.state, self.snap())

    def test_caption_auto_ids_skip_explicit_and_fixture_ids(self):
        # Reserve the next generated ID through fixture data as well as explicit writes.
        self.server.store.fixture['entities']['captions'][0]['id'] = 'caption-auto-1'
        # Reset must read this fixture as initial input, without editing the fixture file.
        fixture_text = json.dumps(self.server.store.fixture)
        from unittest.mock import patch
        with patch('pathlib.Path.read_text', return_value=fixture_text):
            self.server.store.reset()
        self.command('start')
        self.command('simulate/caption', {'id':'caption-auto-2', 'text':'explicit'})
        self.command('simulate/caption', {'text':'auto'})
        auto_id = self.snap()['captions'][-1]['id']
        self.assertEqual(auto_id, 'caption-auto-3')
        self.command('simulate/caption', {'id':'caption-auto-4', 'text':'explicit next'})
        self.command('simulate/caption', {'text':'auto next'})
        captions = self.snap()['captions']
        self.assertEqual([c['id'] for c in captions],
                         ['caption-auto-2', 'caption-auto-3', 'caption-auto-4', 'caption-auto-5'])
        self.assertEqual([c['text_version'] for c in captions], [1] * 4)
        self.command('simulate/caption', {'id':auto_id, 'text':'revision'})
        self.assertEqual(len(self.snap()['captions']), 4)
        self.assertEqual(self.snap()['captions'][-1]['text_version'], 2)

    def test_caption_idempotent_append_and_revision_replay(self):
        self.command('start')
        original = self.command('simulate/caption', {'text':'first'}, key='append', version=1)
        caption_id = self.snap()['captions'][0]['id']
        revision_body = {'id':caption_id, 'text':'revised'}
        revision = self.command('simulate/caption', revision_body, key='revise', version=2)
        self.command('simulate/caption', {'text':'later'})
        before = self.snap()
        log = deepcopy(self.server.store.logs)
        history = deepcopy(self.server.store.caption_versions)
        for body, key, version, response in [({'text':'first'}, 'append', 1, original),
                                              (revision_body, 'revise', 2, revision)]:
            replay = self.command('simulate/caption', body, key=key, version=version)
            self.assertEqual(replay[1], response[1])
            self.assertEqual(replay[2]['Idempotency-Replayed'], 'true')
        self.assertEqual(self.snap(), before)
        self.assertEqual(self.server.store.logs, log)
        self.assertEqual(self.server.store.caption_versions, history)
        self.assert_unchanged('simulate/sign', {'caption_id':caption_id, 'text_version':1,
                                               'sign':{'status':'available', 'source_text_version':1}})

    def test_caption_invalid_explicit_id_does_not_mutate(self):
        self.command('start')
        for value in (None, '', 1, [], {}):
            with self.subTest(id=value):
                self.assert_unchanged('simulate/caption', {'id':value, 'text':'invalid'}, 422)

    def test_reducer_conflict_blocks_until_valid_snapshot(self):
        initial = self.snap()
        self.command('start')
        checkpoint = self.snap()
        self.command('page', {'ppt_page_id':'page-demo-2'})
        self.publish()
        events = deepcopy(self.server.store.logs['class-demo'])
        c = Consumer(initial)
        c.receive(events[0], 1)
        c.receive(dict(events[0], event_id='conflict'), 1)
        frozen = deepcopy(c.state)
        for event in events[1:] + [events[0]]:
            c.receive(event, 1)
            self.assertTrue(c.needs_snapshot)
            self.assertEqual(c.state, frozen)
        invalid_snapshots = [(self.snap(), 0), (dict(self.snap(), classroom_id='class-empty'), 1),
                             (initial, 1), (dict(self.snap(), version=999), 1),
                             (dict(self.snap(), last_seq='3'), 1),
                             ({'classroom_id':'class-demo', 'version':3, 'last_seq':3}, 1)]
        for state, generation in invalid_snapshots:
            with self.subTest(state=state, generation=generation):
                c.snapshot(state, generation)
                c.receive(events[1], 1)
                self.assertTrue(c.needs_snapshot)
                self.assertEqual(c.state, frozen)
        # Equal-cursor snapshot is valid and unblocks; subsequent events apply normally.
        c.snapshot(checkpoint, 1)
        self.assertFalse(c.needs_snapshot)
        for event in events[1:]:
            c.receive(event, 1)
        self.assertEqual(c.state, self.snap())
        self.assertFalse(c.needs_snapshot)

    def test_reducer_pending_seq_conflict_cannot_be_healed_by_gap_fill(self):
        initial = self.snap()
        self.begin()
        events = deepcopy(self.server.store.logs['class-demo'])
        c = Consumer(initial)
        c.receive(events[1], 1)
        c.receive(dict(events[1], event_id='pending-conflict'), 1)
        c.receive(events[0], 1)
        self.assertEqual(c.state, initial)
        self.assertTrue(c.needs_snapshot)
        c.snapshot(self.snap(), 1)
        self.assertEqual(c.state, self.snap())
        self.assertFalse(c.needs_snapshot)
        self.publish()
        c.receive(self.server.store.logs['class-demo'][-1], 1)
        self.assertEqual(c.state, self.snap())

    def test_reducer_invalid_seq_version_requires_snapshot(self):
        initial = self.snap()
        self.begin()
        self.publish()
        events = deepcopy(self.server.store.logs['class-demo'])
        invalid = [dict(seq=2, version=3), dict(seq=0, version=0), dict(seq=-1, version=-1),
                   dict(seq='2', version='2'), dict(seq=2.0, version=2.0),
                   dict(seq=True, version=True), dict(seq=2, version=True),
                   dict(seq=2, version=2.0), dict(seq=None, version=None)]
        for fields in invalid:
            with self.subTest(fields=fields):
                c = Consumer(initial)
                c.receive(events[0], 1)
                frozen = deepcopy(c.state)
                c.receive(dict(events[1], **fields), 1)
                for event in events[1:]:
                    c.receive(event, 1)
                    self.assertTrue(c.needs_snapshot)
                    self.assertEqual(c.state, frozen)
                c.snapshot(initial, 1)
                self.assertTrue(c.needs_snapshot)
                c.snapshot(self.snap(), 1)
                self.assertFalse(c.needs_snapshot)
                self.assertEqual(c.state, self.snap())


if __name__=='__main__': unittest.main(verbosity=2)

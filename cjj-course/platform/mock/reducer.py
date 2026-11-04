"""Transport-independent classroom event consumer; generation is owned by connection manager."""
from copy import deepcopy


def apply(state, event):
    s = deepcopy(state)
    p, kind = event['payload'], event['type']
    if kind == 'classroom_started':
        s.update(status='live', started_at=p['started_at'])
    elif kind == 'page_changed':
        s['current_ppt_page_id'] = p['ppt_page_id']
    elif kind == 'quiz_published':
        q = p['quiz']
        s.update(active_quiz=deepcopy(q), active_quiz_id=q['id'], active_quiz_version=q['version'], active_publication_id=p['publication_id'])
    elif kind == 'quiz_closed':
        s.update(active_quiz=None, active_quiz_id=None, active_quiz_version=None, active_publication_id=None)
    elif kind == 'classroom_ended':
        s.update(status='ended', ended_at=p['ended_at'])
    elif kind in ('caption_appended', 'caption_revised'):
        s['captions'] = [c for c in s['captions'] if c['id'] != p['caption']['id']] + [deepcopy(p['caption'])]
    elif kind == 'sign_updated':
        for c in s['captions']:
            if c['id'] == p['caption_id'] and c['text_version'] == p['text_version']:
                c['sign'] = deepcopy(p['sign'])
    else:
        raise ValueError('unknown event')
    s.update(version=event['version'], last_seq=event['seq'], server_time=event['occurred_at'])
    s['term_usage'] = deepcopy(p['term_usage'])
    return s


class Consumer:
    def __init__(self, snapshot, generation=1):
        self.state = deepcopy(snapshot)
        self.generation = generation
        self.pending = {}
        self.ids = {}
        self.needs_snapshot = False
        # A protocol fault stays latched; a normal gap can heal via pending events.
        self._requires_snapshot = False

    def snapshot(self, state, generation):
        n = state.get('last_seq')
        if (generation != self.generation
                or state.get('classroom_id') != self.state['classroom_id']
                or not self.state.keys() <= state.keys()
                or type(n) is not int or n < self.state['last_seq']
                or type(state.get('version')) is not int
                or state['version'] != n or state['version'] < self.state['version']):
            return
        self.state = deepcopy(state)
        self.pending.clear()
        self.ids.clear()
        self.needs_snapshot = False
        self._requires_snapshot = False

    def receive(self, event, generation):
        if generation != self.generation or event['classroom_id'] != self.state['classroom_id']:
            return
        if self._requires_snapshot:
            return
        n = event.get('seq')
        if (type(n) is not int or n <= 0
                or type(event.get('version')) is not int or event['version'] != n
                or not isinstance(event.get('event_id'), str) or not event['event_id']
                or (n in self.ids and self.ids[n] != event['event_id'])):
            self._requires_snapshot = True
            self.needs_snapshot = True
            return
        self.ids[n] = event['event_id']
        if n <= self.state['last_seq']:
            return
        self.pending[n] = deepcopy(event)
        while self.state['last_seq'] + 1 in self.pending:
            e = self.pending.pop(self.state['last_seq'] + 1)
            self.state = apply(self.state, e)
        self.needs_snapshot = bool(self.pending)

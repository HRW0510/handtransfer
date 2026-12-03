import { afterEach, describe, expect, it, vi } from 'vitest';
import fixture from '../../docs/fixtures/classroom-v0.1.json';
import { ApiError, ClassroomApi, ClassroomConsumer, ClassroomController, NetworkError, modeOf, parseSnapshot, type Snapshot } from '../src/shared';
const clone = <T,>(v: T): T => structuredClone(v);
const scene = (id = 'not_started') => clone(fixture.scenes.find(x => x.id === id)!.snapshot) as Snapshot;
const events = () => clone(fixture.events);
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('independent classroom consumer', () => {
  it('restores A/B from server snapshot including direct join and close', () => {
    const c = new ClassroomConsumer(scene('active_quiz'), 1, 'class-demo');
    expect(modeOf(c.state)).toBe('B');
    c.snapshot(scene('quiz_closed'), 1); expect(modeOf(c.state)).toBe('A');
  });
  it('applies start, page, publication, close and end with authoritative term usage', () => {
    const c = new ClassroomConsumer(scene(), 1, 'class-demo');
    for (const e of events()) c.receive(e, 1);
    const expected = scene('ended'); expected.server_time = c.state.server_time;
    expect(c.state).toEqual(expected);
  });
  it('buffers ordinary out-of-order deliveries, heals gaps and ignores duplicates', () => {
    const c = new ClassroomConsumer(scene(), 1, 'class-demo'), [a, b] = events();
    c.receive(b, 1); expect(c.needsSnapshot).toBe(true); expect(c.state.last_seq).toBe(0);
    c.receive(a, 1); c.receive(b, 1); expect(c.state.last_seq).toBe(2); expect(c.needsSnapshot).toBe(false);
  });
  it('latches conflict even after later valid events', () => {
    const c = new ClassroomConsumer(scene(), 1, 'class-demo'), [a, b] = events();
    c.receive(a, 1); c.receive({ ...a, event_id: 'conflict' }, 1); c.receive(b, 1);
    expect(c.state.last_seq).toBe(1); expect(c.forced).toBe(true);
  });
  it('latches buffered conflicts even when the missing event arrives', () => {
    const c = new ClassroomConsumer(scene(), 1, 'class-demo'), [a, b] = events();
    c.receive(b, 1); c.receive({ ...b, event_id: 'conflict' }, 1); c.receive(a, 1);
    expect(c.state.last_seq).toBe(0); expect(c.forced).toBe(true);
  });
  it('invalid, foreign, old and old-generation snapshots never release the latch', () => {
    const c = new ClassroomConsumer(scene(), 2, 'class-demo');
    c.receive(events()[0], 2); c.fault('fault');
    for (const bad of [{}, { ...scene('active_quiz'), version: '3' }, { ...scene('active_quiz'), captions: [{}] }, { ...scene('active_quiz'), active_quiz_id: null }, { ...scene('active_quiz'), classroom_id: 'other' }, scene()]) {
      expect(c.snapshot(bad, 2)).toBe(false); c.receive(events()[1], 2); expect(c.state.last_seq).toBe(1); expect(c.forced).toBe(true);
    }
    c.snapshot(scene('active_quiz'), 1); expect(c.forced).toBe(true);
  });
  it('valid equal or forward snapshots release the latch and discard old pending IDs', () => {
    const c = new ClassroomConsumer(scene(), 1, 'class-demo');
    c.receive(events()[0], 1); const checkpoint = clone(c.state);
    c.receive(events()[2], 1); c.fault('fault'); expect(c.snapshot(checkpoint, 1)).toBe(true);
    c.receive(events()[1], 1); expect(c.state.last_seq).toBe(2);
    c.snapshot(scene('active_quiz'), 1); expect(c.forced).toBe(false); expect(c.state.last_seq).toBe(3);
  });
  it.each([{ seq: 0, version: 0 }, { seq: true, version: true }, { seq: '1', version: '1' }, { seq: 1, version: 2 }, { seq: 1.2, version: 1.2 }, { seq: 1, version: 1, payload: {} }])('rejects malformed event %j without cursor advancement', fields => {
    const c = new ClassroomConsumer(scene(), 1, 'class-demo');
    c.receive({ ...events()[0], ...fields }, 1); c.receive(events()[1], 1);
    expect(c.state.last_seq).toBe(0); expect(c.needsSnapshot).toBe(true);
  });
  it('appends distinct captions, revises only one and ignores old sign text versions', () => {
    const c = new ClassroomConsumer(scene(), 1, 'class-demo');
    for (const e of fixture.sign_failure_events.slice(0, 3)) c.receive(e, 1);
    const original = clone(c.state.captions[0]);
    const extra = { ...clone(original), id: 'second' };
    const revision = { ...clone(original), version: 2, text_version: 2, text: '修订文本', sign: { ...original.sign, source_text_version: 2 } };
    const event = (seq: number, type: string, payload: object) => ({ event_id: `c-${seq}`, classroom_id: 'class-demo', seq, version: seq, occurred_at: 'now', type, payload: { ...payload, term_usage: [] } });
    c.receive(event(4, 'caption_appended', { caption: extra }), 1);
    c.receive(event(5, 'caption_revised', { caption: revision }), 1);
    c.receive(event(6, 'sign_updated', { caption_id: original.id, text_version: 1, sign: { ...original.sign, status: 'failed', error_code: 'OLD' } }), 1);
    expect(c.state.captions).toHaveLength(2);
    expect(c.state.captions.find(x => x.id === original.id)).toEqual(revision);
    expect(c.state.captions.find(x => x.id === 'second')).toEqual(extra);
    expect(c.state.last_seq).toBe(6);
  });
  it('rejects missing snapshot fields and mismatched nested classroom IDs', () => {
    expect(() => parseSnapshot({ ...scene(), term_usage: undefined }, 'class-demo')).toThrow();
    const s = scene('sign_failed'); s.captions[0].classroom_id = 'foreign';
    expect(() => parseSnapshot(s, 'class-demo')).toThrow();
  });
});

describe('request preservation and lifecycle', () => {
  it('calls browser-native fetch without binding the API instance', async () => {
    let receiver: unknown = 'unset';
    const fetcher = function(this: unknown) { receiver = this; return Promise.resolve(new Response('{}')); } as typeof fetch;
    await new ClassroomApi('student-demo', '', fetcher).snapshot('class-demo');
    expect(receiver).toBeUndefined();
  });
  it('network retry preserves exact method/path/body/If-Match/key object', async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue(new Response('{}'));
    const api = new ClassroomApi('teacher-demo', '', fetcher);
    const request = api.prepare('class-demo', 'page', { ppt_page_id: 'page-demo-2' }, 1);
    await expect(api.execute(request)).rejects.toBeInstanceOf(NetworkError);
    await api.execute(request);
    expect(fetcher.mock.calls[0]).toEqual(fetcher.mock.calls[1]);
    expect(Object.isFrozen(request)).toBe(true); expect(request.ifMatch).toBe('"1"');
  });
  it('409 refreshes snapshot and never resends control with a new version', async () => {
    vi.useFakeTimers();
    let reads = 0;
    const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') return new Response(JSON.stringify({ error: { code: 'VERSION_CONFLICT', message: '冲突', request_id: 'r', details: {} } }), { status: 409 });
      reads++; return new Response(JSON.stringify(scene()));
    });
    vi.stubGlobal('fetch', fetcher);
    const c = new ClassroomController(); c.connect('class-demo', 'teacher-demo');
    await vi.advanceTimersByTimeAsync(0);
    const request = c.api!.prepare('class-demo', 'start', {}, 0);
    await expect(c.execute(request)).rejects.toBeInstanceOf(ApiError);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(2); expect(fetcher.mock.calls.filter(x => x[1]?.method === 'POST')).toHaveLength(1);
    c.disconnect();
  });
  it.each(['identity', 'classroom'])('discards old generation response after %s switch even if transport ignores abort', async kind => {
    vi.useFakeTimers();
    let release!: (v: unknown) => void;
    let calls = 0; const signals: AbortSignal[] = [];
    const c = new ClassroomController(100, () => ({
      snapshot: async (cid, signal) => { signals.push(signal); if (++calls === 1) return new Promise(resolve => { release = resolve; }); return scene(cid === 'class-empty' ? 'empty_terms' : 'not_started'); },
      events: async () => ({ snapshot: null, events: [] }),
    }));
    c.connect('class-demo', 'teacher-demo');
    c.connect(kind === 'classroom' ? 'class-empty' : 'class-demo', 'student-demo');
    await vi.advanceTimersByTimeAsync(0);
    release(scene('active_quiz')); await vi.advanceTimersByTimeAsync(0);
    expect(signals[0].aborted).toBe(true); expect(modeOf(c.getSnapshot().snapshot!)).toBe('A');
    expect(c.getSnapshot().snapshot!.classroom_id).toBe(kind === 'classroom' ? 'class-empty' : 'class-demo');
    c.disconnect();
  });
  it('takes snapshot before polling with cursor and never overlaps reads', async () => {
    vi.useFakeTimers();
    let active = 0, peak = 0; const order: string[] = [];
    const c = new ClassroomController(10, () => ({
      snapshot: async () => { order.push('snapshot'); return scene('active_quiz'); },
      events: async (_cid, after) => { active++; peak = Math.max(peak, active); order.push(`events:${after}`); await new Promise(r => setTimeout(r, 40)); active--; return { snapshot: null, events: [] }; },
    }));
    c.connect('class-demo', 'student-demo'); await vi.advanceTimersByTimeAsync(120);
    expect(order[0]).toBe('snapshot'); expect(order[1]).toBe('events:3'); expect(peak).toBe(1);
    c.disconnect();
  });
  it('network failure retries snapshot with capped delay and shows failure state', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockRejectedValue(new Error('offline'));
    const c = new ClassroomController(10, () => ({ snapshot: read, events: read }));
    c.connect('class-demo', 'student-demo'); await vi.advanceTimersByTimeAsync(200000);
    expect(c.getSnapshot().connection).toBe('failed'); expect(read.mock.calls.length).toBeGreaterThan(5); expect(read.mock.calls.length).toBeLessThan(20);
    c.disconnect();
  });
});

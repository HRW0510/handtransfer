import { describe, expect, it, vi } from 'vitest';
import fixture from '../../../docs/fixtures/classroom-v0.1.json';
import { ApiError, ClassroomApi, NetworkError, type ClassroomView, type Snapshot } from '../shared';
import { constrain, dragged, elapsed, explanation, FeedbackDraft, gesture, practiceKey, studentMode, termLabel, toggleStep, type Entry } from './logic';
const scene = (id: string) => structuredClone(fixture.scenes.find(s => s.id === id)!.snapshot) as Snapshot;
const view = (id: string): ClassroomView => ({ snapshot: scene(id), connection: 'connected', error: null, generation: 1 });
describe('student behavior', () => {
  it('restores B directly from publication and A after teacher closes', () => {
    expect(studentMode(view('active_quiz'))).toBe('B');
    expect(studentMode(view('quiz_closed'))).toBe('A');
  });
  it.each(['syncing', 'recovering', 'failed'] as const)('pauses stale publication in %s until valid recovery', connection => {
    const v = view('active_quiz'); expect(studentMode({ ...v, connection })).toBe('recovering'); expect(studentMode(v)).toBe('B');
  });
  it('does not treat a disconnected active snapshot as current', () => { expect(studentMode({ ...view('active_quiz'), connection: 'waiting' })).toBe('recovering'); });
  it('isolates local checkmarks by classroom, identity and publication', () => {
    const s = scene('active_quiz'), a = practiceKey(s, 'student-demo');
    const records = toggleStep({}, a, 'one');
    for (const key of [practiceKey({ ...s, classroom_id: 'other' }, 'student-demo'), practiceKey({ ...s, active_publication_id: 'new' }, 'student-demo'), practiceKey(s, 'student-peer')]) expect(records[key]).toBeUndefined();
    expect(toggleStep(records, a, 'one')[a]).toEqual([]);
  });
  it('never exposes unconfirmed explanations and uses quote then ID', () => {
    const t = { term_id: 'term-x', explanation: 'secret draft', explanation_review: 'pending', sources: [{ quote: '原文' }] } as Entry;
    expect(explanation(t)).toBe('该术语解释待确认'); expect(explanation({ ...t, explanation_review: 'rejected' })).not.toContain('secret'); expect(explanation({ ...t, explanation_review: 'confirmed' })).toBe('secret draft');
    expect(termLabel(t)).toBe('原文'); expect(termLabel({ ...t, sources: [] })).toBe('term-x');
  });
  it('derives elapsed from server boundaries and freezes after end', () => {
    const s = { ...scene('not_started'), started_at: '2026-11-04T01:00:00Z', ended_at: '2026-11-04T01:02:03Z' };
    expect(elapsed(s, Date.parse('2026-11-05T00:00:00Z'))).toBe('02:03');
  });
  it('constrains every edge and size to the container including narrow resize', () => {
    for (const [w, h] of [[1000, 600], [320, 450], [90, 60]]) {
      const r = constrain({ x: 1000, y: -50, w: 400, h: 900 }, w, h);
      expect(r.w).toBeLessThanOrEqual(w / 2); expect(r.h).toBeLessThanOrEqual(h / 2); expect(r.x + r.w).toBeLessThanOrEqual(w); expect(r.y).toBeGreaterThanOrEqual(0);
      for (const edge of ['', 'n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) { const next = gesture(r, 999, -999, edge, w, h); expect(next.x).toBeGreaterThanOrEqual(0); expect(next.y + next.h).toBeLessThanOrEqual(h); expect(next.w).toBeLessThanOrEqual(w / 2); }
    }
    expect(dragged(2, 2)).toBe(false); expect(dragged(5, 0)).toBe(true);
  });
  it('retains failed feedback and retries exactly the same immutable request', async () => {
    const execute = vi.fn().mockRejectedValueOnce(new NetworkError()).mockResolvedValueOnce({});
    const draft = new FeedbackDraft(execute); draft.edit('retain this');
    const original = new ClassroomApi('student-demo').prepare('class-demo', 'feedback', { type: 'other', text: 'retain this', ppt_page_id: 'page-demo-1' }, 2);
    await draft.send(original); expect(draft.getSnapshot().text).toBe('retain this'); expect(draft.getSnapshot().retry).toBe(original);
    await draft.send(draft.getSnapshot().retry!); expect(execute.mock.calls[1][0]).toBe(original); expect(draft.getSnapshot().text).toBe('');
  });
  it('retains conflict draft without offering automatic retry', async () => {
    const execute = vi.fn().mockRejectedValue(new ApiError(409, { code: 'VERSION_CONFLICT', message: 'conflict', request_id: '', details: {} }));
    const draft = new FeedbackDraft(execute); draft.edit('draft'); await draft.send(new ClassroomApi('student-demo').prepare('class-demo', 'feedback', { type: 'other', text: 'draft' }, 1));
    expect(draft.getSnapshot().retry).toBeNull(); expect(draft.getSnapshot().text).toBe('draft'); expect(execute).toHaveBeenCalledTimes(1);
  });
  it('drops old feedback completion after identity or generation disposal', async () => {
    let resolve!: (v: unknown) => void;
    const draft = new FeedbackDraft(() => new Promise(r => { resolve = r; })); draft.edit('old');
    const sent = draft.send(new ClassroomApi('student-demo').prepare('class-demo', 'feedback', { type: 'other', text: 'old' }, 1));
    draft.dispose(); resolve({}); await sent; expect(draft.getSnapshot().text).toBe('old'); expect(draft.getSnapshot().message).toBe('');
  });
});

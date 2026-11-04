import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import fixture from '../../../docs/fixtures/classroom-v0.1.json';
import { ApiError, ClassroomApi, classroomEnvironment, NetworkError, type ClassroomController, type ClassroomView, type ClientMode, type Snapshot } from '../shared';
import { StudentClassroom } from './StudentClassroom';
import { constrain, dragged, elapsed, explanation, FeedbackDraft, gesture, practiceKey, studentMode, termLabel, toggleStep, type Entry } from './logic';

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() };
});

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

describe('student environment copy', () => {
  function renderEnvironment(mode?: ClientMode) {
    const current: ClassroomView = { snapshot: null, connection: 'waiting', error: null, generation: 0 };
    const controller = {
      api: mode ? new ClassroomApi('student-demo', '/api/classroom/v1', fetch, mode) : undefined,
      classroomId: '', getSnapshot: () => current, subscribe: () => () => {}, refresh: vi.fn(), execute: vi.fn(),
    } as unknown as ClassroomController;
    return renderToStaticMarkup(createElement(StudentClassroom, { controller }));
  }
  it.each(['mock', 'persistent-development'] as const)('renders the actual %s environment and storage footer', mode => {
    const copy = classroomEnvironment(mode), html = renderEnvironment(mode);
    expect(html).toContain(copy.badge); expect(html).toContain(copy.studentFooter);
    expect(html).toContain(mode === 'mock' ? '虚构身份非生产登录' : '本机 PostgreSQL 开发实例');
    if (mode === 'persistent-development') {
      expect(html).toContain('API 重启不等于数据丢失'); expect(html).toContain('退出默认独立演示会清理其数据库');
      expect(html).toContain('不承诺演示脚本跨次自动恢复'); expect(html).not.toContain('Mock 演示环境');
    } else expect(html).toContain('本地 Mock 内存数据，重启后清空');
  });
  it('renders waiting copy without guessing an environment when the API is disconnected', () => {
    const html = renderEnvironment();
    expect(html).toContain('等待连接'); expect(html).toContain('尚未确定数据存储环境');
    expect(html).not.toContain('Mock 演示环境'); expect(html).not.toContain('PostgreSQL');
  });
  it.each(['mock', 'persistent-development'] as const)('shows feedback success only after the %s write resolves', async mode => {
    const execute = vi.fn(async () => ({}));
    const api = new ClassroomApi('student-demo', '/api/classroom/v1', fetch, mode);
    const draft = new FeedbackDraft(execute, mode); draft.edit('context');
    expect(draft.getSnapshot().message).toBe('');
    await draft.send(api.prepare('class-demo', 'feedback', { type: 'other', text: 'context' }, 1));
    expect(execute).toHaveBeenCalledTimes(1); expect(draft.getSnapshot().message).toBe(classroomEnvironment(mode).feedbackSuccess);
    expect(draft.getSnapshot().message).toBe(mode === 'mock' ? '反馈已提交至 Mock。' : '反馈已提交至本机 PostgreSQL 开发实例。');
  });
});

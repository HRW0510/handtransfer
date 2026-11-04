import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError, ClassroomApi, NetworkError, type ClassroomController, type ClassroomView, type Snapshot, type Quiz } from '../shared';
import { permissions, quizKey, selectedVersion, TeacherOperations } from './operations';
import { QuizContent } from './TeacherClassroom';
import { startHarness } from '../../tests/harness';

function setup() {
  const api = new ClassroomApi('teacher-demo');
  const view = { generation: 1, connection: 'connected', snapshot: { status: 'live' } as Snapshot, error: null } as ClassroomView;
  const execute = vi.fn(async (_request: unknown) => ({}));
  const refresh = vi.fn();
  const controller = { getSnapshot: () => view, api, classroomId: 'class-demo', execute, refresh } as unknown as ClassroomController;
  const changed = vi.fn();
  return { api, view, execute, controller, changed, operations: new TeacherOperations(controller, changed) };
}
describe('teacher operation behavior', () => {
  it('permits start only with an initial snapshot; blocks recovery/failure/busy/student and ended live controls', () => {
    const { view } = setup();
    for (const connection of ['syncing', 'recovering', 'failed'] as const) expect(permissions({ ...view, connection }, true, false).ready).toBe(false);
    expect(permissions({ ...view, snapshot: null, connection: 'waiting' }, true, false).start).toBe(false);
    expect(permissions(view, true, false).live).toBe(true);
    expect(permissions(view, false, false).live).toBe(false);
    expect(permissions(view, true, true).live).toBe(false);
    view.snapshot = { status: 'not_started' } as Snapshot; view.connection = 'waiting';
    expect(permissions(view, true, false)).toMatchObject({ start: true, live: false });
    view.snapshot = { status: 'ended' } as Snapshot; view.connection = 'ended';
    expect(permissions(view, true, false)).toMatchObject({ start: false, live: false, ready: true });
  });
  it('uses the full saved quiz ID/version; renders its own steps and content without publishing', () => {
    const q = { id: 'same', version: 1, title: '第一版', steps: [{ id: 'one', text: '旧步骤' }], content: '旧内容', instruction: '', code: '' } as Quiz;
    const second = { ...q, version: 2, title: '第二版', content: '第二版具体内容', steps: [{ id: 'two', text: '第二版具体步骤' }] };
    const selected = selectedVersion([q, second], quizKey(second))!;
    expect(selected).toBe(second);
    const html = renderToStaticMarkup(<QuizContent quiz={selected}/>);
    expect(html).toContain('第二版具体内容'); expect(html).toContain('第二版具体步骤'); expect(html).not.toContain('旧步骤'); expect(html).toContain('data-version="2"');
  });
  it('retries the identical original request and prevents a duplicate in-flight click', async () => {
    const { api, execute, operations } = setup();
    const request = api.prepare('class-demo', 'start', {}, 0);
    execute.mockRejectedValueOnce(new NetworkError());
    await operations.send(request); expect(operations.retry).toBe(request);
    let complete!: () => void;
    execute.mockImplementationOnce(() => new Promise(resolve => { complete = () => resolve({}); }));
    const pending = operations.retryOriginal(); await operations.send(request);
    expect(execute).toHaveBeenCalledTimes(2); complete(); await pending;
    expect(execute.mock.calls[1][0]).toBe(request); expect(operations.retry).toBeNull();
  });
  it('409 refresh callback reads once, retains input and never automatically rebases or retries', async () => {
    const { api, operations, execute } = setup();
    const input = { resolution: '保留用于核对的处理说明' };
    execute.mockRejectedValueOnce(new ApiError(409, { code: 'VERSION_CONFLICT', message: '版本冲突', request_id: 'conflict', details: {} }));
    const read = vi.fn(async () => {});
    await operations.send(api.prepareResolution('feedback-1', input.resolution, 1), read);
    expect(execute).toHaveBeenCalledTimes(1); expect(read).toHaveBeenCalledTimes(1);
    expect(operations.retry).toBeNull(); expect(operations.message).toContain('冲突'); expect(input.resolution).toContain('保留');
  });
  it('drops old asynchronous success/failure and cannot retry after generation or identity changes', async () => {
    const { api, operations, execute, view, changed, controller } = setup();
    let reject!: (e: Error) => void;
    execute.mockImplementationOnce(() => new Promise((_, no) => { reject = no; }));
    const pending = operations.send(api.prepare('class-demo', 'start', {}, 0));
    const calls = changed.mock.calls.length; view.generation++; controller.classroomId = 'class-empty'; controller.api = new ClassroomApi('student-demo');
    reject(new NetworkError()); await pending; await operations.retryOriginal();
    expect(changed).toHaveBeenCalledTimes(calls); expect(operations.retry).toBeNull(); expect(execute).toHaveBeenCalledTimes(1);
  });
  it('does not claim success if feedback reread fails; retains the original PATCH for a network retry', async () => {
    const { api, operations } = setup();
    const request = api.prepareResolution('feedback-1', '输入保留', 1);
    await operations.send(request, async () => { throw new NetworkError(); });
    expect(operations.message).toContain('操作失败'); expect(operations.message).not.toContain('处理成功'); expect(operations.retry).toBe(request);
  });
  it('discards a delayed success before running feedback verification and hides a stored retry on generation switch', async () => {
    const { api, operations, execute, view } = setup();
    let finish!: () => void;
    execute.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({}); }));
    const after = vi.fn(async () => {});
    const pending = operations.send(api.prepareResolution('feedback-1', '旧输入', 1), after);
    view.generation++; finish(); await pending;
    expect(after).not.toHaveBeenCalled(); expect(operations.message).not.toContain('成功');
    const next = setup();
    next.execute.mockRejectedValueOnce(new NetworkError());
    await next.operations.send(next.api.prepare('class-demo', 'start', {}, 0));
    next.view.generation++; await next.operations.retryOriginal();
    expect(next.execute).toHaveBeenCalledTimes(1);
    next.operations.dispose(); expect(next.operations.retry).toBeNull();
  });
});

it('real HTTP: saved preview stays inactive, start/page/publish/close and PATCH→GET resolved feedback', async () => {
  const h = await startHarness();
  try {
    const api = new ClassroomApi('teacher-demo', h.origin + '/api/classroom/v1');
    const student = new ClassroomApi('student-demo', h.origin + '/api/classroom/v1');
    const cid = 'class-demo';
    const snap = async () => await api.snapshot(cid) as Snapshot;
    const list = await api.quizzes(cid), deck = await api.deck(cid);
    const q = list.items.at(-1)!;
    renderToStaticMarkup(<QuizContent quiz={q}/>);
    expect((await snap()).active_quiz_id).toBeNull();
    await api.execute(api.prepare(cid, 'start', {}, (await snap()).version));
    await api.execute(api.prepare(cid, 'page', { ppt_page_id: deck.items[1].id }, (await snap()).version));
    await api.execute(api.prepare(cid, 'quizzes/publish', { quiz_id: q.id, quiz_version: q.version }, (await snap()).version));
    expect((await student.snapshot(cid) as Snapshot).active_quiz?.id).toBe(q.id);
    await api.execute(api.prepare(cid, 'quizzes/close', { publication_id: (await snap()).active_publication_id! }, (await snap()).version));
    expect((await student.snapshot(cid) as Snapshot).active_quiz_id).toBeNull();
    await student.execute(student.prepare(cid, 'feedback', { text: '真实HTTP反馈030', type: 'other', ppt_page_id: deck.items[1].id }, (await snap()).version));
    const item = (await api.feedback(cid)).items[0];
    await api.execute(api.prepareResolution(item.id, '已核对原文并记录后续修订', item.version));
    const saved = (await api.feedback(cid)).items.find(f => f.id === item.id)!;
    expect(saved.status).toBe('resolved'); expect(saved.resolution).toBe('已核对原文并记录后续修订'); expect(saved.version).toBe(item.version + 1);
    console.log(`TEACHER030 REAL HTTP ${h.origin} → ${h.target}: preview inactive → start/page → B → A → feedback PATCH/GET resolved v${saved.version}`);
  } finally { await h.close(); }
});

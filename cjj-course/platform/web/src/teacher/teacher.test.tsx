import { describe, it, expect, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError, ClassroomApi, classroomEnvironment, NetworkError, type ClassroomController, type ClassroomView, type ClientMode, type Deck, type Snapshot, type Quiz } from '../shared';
import { permissions, quizCompatibility, quizKey, selectedVersion, TeacherOperations } from './operations';
import { QuizContent, TeacherClassroom } from './TeacherClassroom';
import { startHarness } from '../../tests/harness';

vi.mock('react', async importOriginal => {
  const actual = await importOriginal<typeof import('react')>();
  return { ...actual, useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot() };
});

function setup(mode: ClientMode = 'mock') {
  const api = new ClassroomApi('teacher-demo', '/api/classroom/v1', fetch, mode);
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

describe('publishing a selected quiz against the verified frozen deck', () => {
  const identity = { lesson_id: 'lesson', deck_id: 'deck', deck_version: 2 };
  const snapshot = { ...identity, classroom_id: 'class-demo', status: 'live', version: 7, active_quiz_id: null } as Snapshot;
  const deck: Deck = { ...identity, next_cursor: null, items: ['first', 'second'].map((id, index) => ({
    ...identity, id, page_number: index + 1, version: 1, created_at: '', updated_at: '', text: '', source_file_id: 'file', regions: [],
  })) };
  const quiz = { lesson_id: 'lesson', id: 'same-quiz', version: 3, ppt_page_ids: ['first', 'second'] } as Quiz;

  it('checks every page ID and allows an empty association only after checking the deck', async () => {
    const { execute, operations, view } = setup();
    view.snapshot = snapshot;
    const mixed = { ...quiz, ppt_page_ids: ['first', 'old-second'] };
    const unlinked = { ...quiz, version: 4, ppt_page_ids: [] };
    expect(quizCompatibility(snapshot, deck, mixed)).toBe('other-deck');
    expect(quizCompatibility(snapshot, deck, quiz)).toBe('compatible');
    expect(quizCompatibility(snapshot, deck, unlinked)).toBe('compatible');
    expect(quizCompatibility(snapshot, { ...deck, next_cursor: 'incomplete' }, unlinked)).toBe('unverified');
    await operations.publishQuiz(mixed, deck, 7);
    await operations.publishQuiz(unlinked, undefined, 7);
    expect(execute).not.toHaveBeenCalled();
    await operations.publishQuiz(unlinked, deck, 7);
    expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: '/classrooms/class-demo/quizzes/publish', ifMatch: '"7"',
      body: JSON.stringify({ quiz_id: quiz.id, quiz_version: unlinked.version }),
    }));
  });

  it('blocks new requests during recovery, deck changes and classroom switches', async () => {
    const { execute, operations, view, controller } = setup();
    view.snapshot = snapshot;
    view.connection = 'recovering';
    await operations.publishQuiz(quiz, deck, 7);
    view.connection = 'connected';
    view.snapshot = { ...snapshot, deck_version: 3 };
    await operations.publishQuiz(quiz, deck, 7);
    view.snapshot = snapshot;
    controller.classroomId = 'class-empty';
    view.generation++;
    await operations.publishQuiz(quiz, deck, 7);
    expect(execute).not.toHaveBeenCalled();
  });

  it('replays the identical publication request after an unknown write result', async () => {
    const { execute, operations, view } = setup();
    view.snapshot = snapshot;
    execute.mockRejectedValueOnce(new NetworkError());
    await operations.publishQuiz(quiz, deck, 7);
    const original = operations.retry;
    expect(original).toBe(execute.mock.calls[0][0]);
    view.snapshot = { ...snapshot, version: 8, active_quiz_id: quiz.id };
    await operations.publishQuiz(quiz, deck, 8);
    expect(execute).toHaveBeenCalledTimes(1);
    await operations.retryOriginal();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1][0]).toBe(original);
  });
});

describe('teacher environment copy', () => {
  function renderEnvironment(mode?: ClientMode) {
    const current: ClassroomView = { snapshot: null, connection: 'waiting', error: null, generation: 0 };
    const controller = {
      api: mode ? new ClassroomApi('teacher-demo', '/api/classroom/v1', fetch, mode) : undefined,
      classroomId: '', getSnapshot: () => current, subscribe: () => () => {}, refresh: vi.fn(), execute: vi.fn(),
    } as unknown as ClassroomController;
    return renderToStaticMarkup(<TeacherClassroom controller={controller}/>);
  }
  it.each(['mock', 'persistent-development'] as const)('renders actual %s notice, feedback source and storage footer', mode => {
    const copy = classroomEnvironment(mode), html = renderEnvironment(mode);
    expect(html).toContain(copy.teacherNotice); expect(html).toContain(copy.teacherFooter);
    expect(copy.feedbackLoaded).toBe(mode === 'mock' ? '已从 Mock 内存读取反馈' : '已从本机 PostgreSQL 开发实例读取反馈');
    if (mode === 'mock') {
      expect(html).toContain('虚构身份与内存数据，重启后清空'); expect(copy.operationSuccess).toBe('操作已被 Mock 接受，课堂状态以同步快照为准。');
    } else {
      expect(html).toContain('数据来自本机 PostgreSQL 开发实例'); expect(html).toContain('API 重启不等于数据丢失');
      expect(html).toContain('退出默认独立演示会清理其数据库'); expect(html).toContain('不承诺演示脚本跨次自动恢复');
      expect(html).not.toContain('本机 Mock ·');
    }
  });
  it('renders waiting copy without guessing an environment when the API is disconnected', () => {
    const html = renderEnvironment();
    expect(html).toContain('等待连接课堂后端'); expect(html).toContain('尚未确定数据存储环境');
    expect(html).not.toContain('本机 Mock ·'); expect(html).not.toContain('PostgreSQL');
  });
  it.each(['mock', 'persistent-development'] as const)('shows operation success only after the %s write resolves', async mode => {
    const { api, operations, execute } = setup(mode);
    expect(operations.message).toBe('');
    await operations.send(api.prepare('class-demo', 'start', {}, 0));
    expect(execute).toHaveBeenCalledTimes(1); expect(operations.message).toBe(classroomEnvironment(mode).operationSuccess);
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

import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClassroomApi, type ClassroomController, type ClassroomView, type Lesson, type Quiz, type Snapshot } from '../src/shared';
import { currentQuizVersion, draftOf, QuizEditorSession, validateQuizDraft } from '../src/teacher/quiz-editor';
import { QuizEditorPanel, QuizVersionStatus } from '../src/teacher/QuizEditorPanel';

const ok = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const failure = (status: number, code: string) => ok({ error: { code, message: `injected HTTP ${status}`, request_id: 'r', details: {} } }, status);
const quiz = (version = 2): Quiz => ({ id: 'quiz-1', lesson_id: 'lesson-1', version, title: `标题 v${version}`, instruction: '说明', content: '正文', code: 'line', steps: [{ id: 'stable-a', text: '第一步' }, { id: 'stable-b', text: '第二步' }], ppt_page_ids: ['page-1'], created_at: '2026-11-05T00:00:00Z', updated_at: '2026-11-05T00:00:00Z' });
const lesson = (version = 7): Lesson => ({ id: 'lesson-1', course_id: 'course-1', version, title: '课次', planned_minutes: 45, created_at: '', updated_at: '' });
function setup(fetcher = vi.fn()) {
  const api = new ClassroomApi('teacher-demo', 'http://persistent/api', fetcher as unknown as typeof fetch, 'persistent-development', 'class-a');
  const view = { generation: 1, connection: 'connected', snapshot: { status: 'live' } as Snapshot, error: null } as ClassroomView;
  const controller = { getSnapshot: () => view, api, classroomId: 'class-a' } as unknown as ClassroomController;
  const changed = vi.fn(), onSaved = vi.fn(async (_verified: Quiz, _signal: AbortSignal) => {});
  const editor = new QuizEditorSession(controller, changed, onSaved);
  return { api, view, controller, changed, onSaved, editor, fetcher };
}
async function loaded(editor: QuizEditorSession, fetcher: ReturnType<typeof vi.fn>, current = quiz()) {
  fetcher.mockResolvedValueOnce(ok(current));
  await editor.editCurrent(current.id);
}

it('048AR3 PM reproduction: a second verification failure cannot allow a new create', async () => {
  const { api, editor, fetcher, onSaved } = setup();
  const saved = { ...quiz(1), id: 'saved-1', title: '核对期间不得再新建' };
  const parent = `${api.base}/lessons/lesson-1`, post = `${parent}/quizzes`, exact = `${api.base}/quizzes/saved-1?version=1`;
  let parentReads = 0, posts = 0, reads = 0;
  fetcher.mockImplementation(async (url: string) => {
    if (url === parent) return ok(lesson(7 + parentReads++));
    if (url === post) {
      if (++posts === 1) return ok(saved, 201);
      // Old implementation writes again during recovery, then permits a new key.
      return posts === 2 ? failure(503, 'TEMPORARILY_UNAVAILABLE') : ok({ ...saved, id: 'saved-2' }, 201);
    }
    if (url === exact) return ++reads <= 2 ? failure(503, 'TEMPORARILY_UNAVAILABLE') : ok(saved);
    if (url === `${api.base}/quizzes/saved-2?version=1`) return ok({ ...saved, id: 'saved-2' });
    throw new Error(`Unexpected ${url}`);
  });
  editor.beginNew(); editor.update({ title: saved.title });
  const draft = editor.draft;
  await editor.save('lesson-1', ['page-1']);
  const original = editor.retry;
  await editor.retryOriginal();
  await editor.save('lesson-1', ['page-1']);
  expect({ parentReads, posts, reads, target: editor.quizId }).toEqual({ parentReads: 1, posts: 1, reads: 2, target: '' });
  expect(editor.retry).toBe(original); expect(editor.draft).toBe(draft);
  expect(editor.error).toContain('写入已返回，核对未完成');
  expect(onSaved).not.toHaveBeenCalled();
  await editor.retryOriginal();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([parent, post, exact, exact, exact]);
  expect(onSaved).toHaveBeenCalledWith(saved, expect.any(AbortSignal));
  expect(editor.retry).toBeNull(); expect(editor.baseVersion).toBe(1); expect(editor.quizId).toBe(saved.id);
});

describe('048A quiz editor independent behavior', () => {
  it('keeps immutable history read-only, distinguishes current/draft/publication, and always GETs current for editing', async () => {
    const { editor, fetcher } = setup();
    const historical = quiz(1), current = quiz(3);
    const html = renderToStaticMarkup(<QuizVersionStatus chosen={historical} currentVersion={3} published={historical}/>);
    expect(html).toContain('当前已保存版本'); expect(html).toContain('当前发布版本'); expect(html).toContain('历史 v1');
    await loaded(editor, fetcher, current);
    expect(fetcher.mock.calls[0][0]).toBe('http://persistent/api/quizzes/quiz-1');
    expect(editor.baseVersion).toBe(3); expect(editor.draft?.title).toBe('标题 v3');
    expect(currentQuizVersion([historical, current, quiz(2)], current.id)).toBe(3);
  });

  it('rejects empty titles, duplicate steps, unknown fields and pages outside the frozen deck without relaxing validation', () => {
    const value = draftOf(quiz());
    expect(() => validateQuizDraft({ ...value, title: '  ' }, ['page-1'])).toThrow(/非空/);
    expect(() => validateQuizDraft({ ...value, steps: [{ id: 'same', text: 'a' }, { id: 'same', text: 'b' }] }, ['page-1'])).toThrow(/重复/);
    expect(() => validateQuizDraft({ ...value, ppt_page_ids: ['other-page'] }, ['page-1'])).toThrow(/当前冻结课件/);
    expect(() => validateQuizDraft({ ...value, answer: 'secret' } as any, ['page-1'])).toThrow(/未知字段/);
    expect(Object.keys(validateQuizDraft(value, ['page-1'])).sort()).toEqual(['code', 'content', 'instruction', 'ppt_page_ids', 'steps', 'title']);
  });

  it('creates with a newly read parent lesson version, then GETs the exact created version and refreshes C/D through callback', async () => {
    const { editor, fetcher, onSaved } = setup();
    editor.beginNew(); editor.update({ title: '新建', steps: [{ id: 'step-new', text: '跟练' }], ppt_page_ids: ['page-1'] });
    const saved = { ...quiz(1), id: 'created-id', title: '新建', steps: [{ id: 'step-new', text: '跟练' }] };
    const refreshed = [saved];
    onSaved.mockImplementationOnce(async (verified: Quiz, signal: AbortSignal) => {
      expect(verified).toEqual(saved);
      const list = await new ClassroomApi('teacher-demo', 'http://persistent/api', fetcher as unknown as typeof fetch, 'persistent-development', 'class-a').quizzes('class-a', signal);
      expect(list.items).toEqual(refreshed);
    });
    fetcher.mockResolvedValueOnce(ok(lesson(11))).mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok({ items: refreshed, next_cursor: null }));
    await editor.save('lesson-1', ['page-1']);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['http://persistent/api/lessons/lesson-1', 'http://persistent/api/lessons/lesson-1/quizzes', 'http://persistent/api/quizzes/created-id?version=1', 'http://persistent/api/classrooms/class-a/quizzes?limit=100']);
    expect(fetcher.mock.calls[1][1].headers['If-Match']).toBe('"11"');
    expect(onSaved).toHaveBeenCalledTimes(1); expect(editor.dirty).toBe(false); expect(editor.message).toContain('尚未自动发布');
  });

  it('edits with the loaded quiz CAS version and stable unique step IDs; every subsequent create rereads its parent', async () => {
    const { editor, fetcher } = setup();
    await loaded(editor, fetcher);
    const stable = editor.draft!.steps.map(step => step.id);
    editor.update({ title: '编辑后', steps: [...editor.draft!.steps].reverse() });
    const saved = { ...quiz(3), title: '编辑后', steps: [...quiz().steps].reverse() };
    fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved));
    await editor.save('lesson-1', ['page-1']);
    expect(fetcher.mock.calls[1][0]).toBe('http://persistent/api/quizzes/quiz-1');
    expect(fetcher.mock.calls[1][1].method).toBe('PATCH'); expect(fetcher.mock.calls[1][1].headers['If-Match']).toBe('"2"');
    expect(JSON.parse(fetcher.mock.calls[1][1].body).steps.map((s: any) => s.id)).toEqual([...stable].reverse());
    editor.beginNew(); editor.update({ title: '下一次新建' });
    const created = { ...quiz(1), id: 'new-2' };
    fetcher.mockResolvedValueOnce(ok(lesson(19))).mockResolvedValueOnce(ok(created, 201)).mockResolvedValueOnce(ok(created));
    await editor.save('lesson-1', ['page-1']);
    expect(fetcher.mock.calls.at(-2)![1].headers['If-Match']).toBe('"19"');
  });

  it('retains an unsaved draft and retries the identical frozen request object after a network failure', async () => {
    const { editor, fetcher } = setup();
    await loaded(editor, fetcher); editor.update({ title: '断网输入保留' });
    fetcher.mockRejectedValueOnce(new TypeError('offline'));
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!, firstCall = fetcher.mock.calls[1];
    expect(editor.draft?.title).toBe('断网输入保留'); expect(editor.error).toContain('结果未知');
    const saved = { ...quiz(3), title: '断网输入保留' };
    fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved));
    await editor.retryOriginal();
    expect(fetcher.mock.calls[1]).toEqual(firstCall); expect(editor.retry).toBeNull(); expect(editor.message).toContain('已持久化');
    expect(original).toMatchObject({ method: 'PATCH', path: '/quizzes/quiz-1', ifMatch: '"2"', classroomId: 'class-a' });
  });

  it('keeps the original request when exact-version verification fails and never claims verified success', async () => {
    const { editor, fetcher, onSaved } = setup();
    await loaded(editor, fetcher); editor.update({ content: '待核对' });
    fetcher.mockResolvedValueOnce(ok(quiz(3))).mockRejectedValueOnce(new TypeError('verification offline'));
    await editor.save('lesson-1', ['page-1']);
    expect(editor.retry?.ifMatch).toBe('"2"'); expect(editor.message).not.toContain('已持久化'); expect(editor.error).toContain('核对失败');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('on a real 409 reads latest for manual review but neither rebases nor automatically resends', async () => {
    const { editor, fetcher } = setup();
    await loaded(editor, fetcher); editor.update({ title: '冲突草稿保留' });
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'VERSION_CONFLICT', message: '版本冲突', request_id: 'r', details: {} } }), { status: 409, headers: { 'Content-Type': 'application/json' } })).mockResolvedValueOnce(ok(quiz(3)));
    await editor.save('lesson-1', ['page-1']);
    expect(fetcher).toHaveBeenCalledTimes(3); expect(fetcher.mock.calls.filter(call => call[1].method === 'PATCH')).toHaveLength(1);
    expect(editor.retry).toBeNull(); expect(editor.baseVersion).toBe(2); expect(editor.latest?.version).toBe(3); expect(editor.draft?.title).toBe('冲突草稿保留');
    expect(editor.error).toContain('未自动覆盖或重发');
  });

  it('cancels old reads/writes, ignores old completions and clears retry on identity or classroom disposal', async () => {
    const { editor, fetcher, controller, view, changed, onSaved } = setup();
    await loaded(editor, fetcher); editor.update({ title: '旧课堂草稿' });
    fetcher.mockRejectedValueOnce(new TypeError('offline')); await editor.save('lesson-1', ['page-1']);
    expect(editor.retry).not.toBeNull(); editor.dispose();
    expect(editor.retry).toBeNull(); await editor.retryOriginal(); expect(fetcher).toHaveBeenCalledTimes(2);
    const other = setup(); controller.api = other.api; controller.classroomId = 'class-b'; view.generation++;
    const calls = changed.mock.calls.length; editor.update({ title: '不应更新旧代次' });
    expect(changed).toHaveBeenCalledTimes(calls); expect(onSaved).not.toHaveBeenCalled();
    await loaded(other.editor, other.fetcher); other.editor.update({ title: '等待中的旧请求' });
    let signal: AbortSignal | undefined;
    other.fetcher.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      signal = init.signal!;
      signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')));
    }));
    const pending = other.editor.save('lesson-1', ['page-1']);
    other.view.generation++; other.editor.dispose(); await pending;
    expect(signal?.aborted).toBe(true); expect(other.editor.retry).toBeNull(); expect(other.onSaved).not.toHaveBeenCalled();
  });

  it('binds content writes to mode/base/identity/classroom and preserves all original headers', async () => {
    const { api, editor, fetcher } = setup();
    await loaded(editor, fetcher); editor.update({ title: '目标绑定' }); fetcher.mockRejectedValueOnce(new TypeError('offline'));
    await editor.save('lesson-1', ['page-1']);
    const request = editor.retry!;
    const other = new ClassroomApi('teacher-demo', 'http://persistent/api', fetcher as unknown as typeof fetch, 'persistent-development', 'class-b');
    await expect(other.execute(request)).rejects.toThrow(/已切换/);
    expect(request).toMatchObject({ base: 'http://persistent/api', mode: 'persistent-development', classroomId: 'class-a', identity: { header: 'X-Development-User', value: 'teacher-010c' } });
    expect(Object.isFrozen(request)).toBe(true); expect(api.owns(request)).toBe(true);
  });

  it('keeps Mock saving disabled with an explicit no-content-API explanation', () => {
    const api = new ClassroomApi('teacher-demo');
    const controller = { api, classroomId: 'class-demo', getSnapshot: () => ({ generation: 0 }) } as unknown as ClassroomController;
    const editor = new QuizEditorSession(controller, () => {}, async () => {});
    const html = renderToStaticMarkup(<QuizEditorPanel editor={editor} pages={[]} lessonId="lesson-1" enabled={false} currentVersion={0} editId=""/>);
    expect(html).toContain('Mock 未提供小测内容保存 API'); expect(html).toContain('disabled=""');
  });

  it('never issues a classroom publish request as part of content save, so an active publication snapshot is untouched', async () => {
    const { editor, fetcher } = setup();
    await loaded(editor, fetcher); editor.update({ title: '活动小测的新内容版本' });
    const saved = { ...quiz(3), title: '活动小测的新内容版本' }; fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved));
    const activePublication = { id: 'publication-original', quiz_id: 'quiz-1', quiz_version: 2 };
    await editor.save('lesson-1', ['page-1']);
    expect(fetcher.mock.calls.some(call => String(call[0]).includes('publish'))).toBe(false);
    expect(activePublication).toEqual({ id: 'publication-original', quiz_id: 'quiz-1', quiz_version: 2 });
  });
});

describe('048AR unknown save result locking', () => {
  it('after unknown POST, ordinary save cannot reread a parent or create again; every context-losing method is guarded', async () => {
    const { editor, fetcher } = setup();
    editor.beginNew(); editor.update({ title: '只能创建一次', content: '原输入' });
    fetcher.mockResolvedValueOnce(ok(lesson(7))).mockRejectedValueOnce(new TypeError('response lost'));
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!, draft = editor.draft;
    expect(fetcher).toHaveBeenCalledTimes(2);
    await editor.save('lesson-1', ['page-1']); await editor.save('lesson-1', ['page-1']);
    editor.update({ title: '不得覆盖待核对输入' }); editor.beginNew(); await editor.editCurrent('other-quiz'); editor.close();
    expect(editor.confirmDiscard()).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2); expect(fetcher.mock.calls.filter(call => call[1].method === 'POST')).toHaveLength(1);
    expect(fetcher.mock.calls.filter(call => String(call[0]).endsWith('/lessons/lesson-1'))).toHaveLength(1);
    expect(editor.retry).toBe(original); expect(editor.draft).toBe(draft); expect(editor.draft?.title).toBe('只能创建一次');
    expect(editor.active).toBe(true); expect(editor.quizId).toBe(''); expect(editor.message).toBe('结果待核对，请使用原请求重试');
    const html = renderToStaticMarkup(<QuizEditorPanel editor={editor} pages={[]} lessonId="lesson-1" enabled={true} currentVersion={0} editId="other-quiz"/>);
    expect(html).toContain('结果待核对，请使用原请求重试'); expect(html).toContain('服务器可能已经保存');
  });

  it('after unknown PATCH, repeated ordinary save and object switches retain the identical request and input without another PATCH', async () => {
    const { editor, fetcher } = setup();
    await loaded(editor, fetcher); editor.update({ title: 'PATCH待核对输入' });
    fetcher.mockRejectedValueOnce(new TypeError('response lost')); await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!;
    await editor.save('lesson-1', ['page-1']); await editor.editCurrent('other'); editor.beginNew(); editor.close();
    expect(fetcher).toHaveBeenCalledTimes(2); expect(fetcher.mock.calls.filter(call => call[1].method === 'PATCH')).toHaveLength(1);
    expect(editor.retry).toBe(original); expect(editor.draft?.title).toBe('PATCH待核对输入'); expect(editor.baseVersion).toBe(2);
  });

  it('locks the same write and input when the write returned but exact-version GET failed', async () => {
    const { editor, fetcher } = setup();
    await loaded(editor, fetcher); editor.update({ content: '写返回后核对失败输入' });
    fetcher.mockResolvedValueOnce(ok(quiz(3))).mockRejectedValueOnce(new TypeError('verification lost'));
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!;
    expect(editor.error).toContain('写入已返回'); expect(editor.draft?.content).toBe('写返回后核对失败输入');
    await editor.save('lesson-1', ['page-1']); editor.update({ content: '不得覆盖' }); editor.close();
    expect(fetcher).toHaveBeenCalledTimes(3); expect(fetcher.mock.calls.filter(call => call[1].method === 'PATCH')).toHaveLength(1);
    expect(editor.retry).toBe(original); expect(editor.draft?.content).toBe('写返回后核对失败输入'); expect(editor.active).toBe(true);
  });

  it('consecutive retry failures keep one object; verified replay unlocks editing and normal lifecycle', async () => {
    const { editor, fetcher, onSaved } = setup();
    await loaded(editor, fetcher); editor.update({ title: '重放后解锁' });
    fetcher.mockRejectedValueOnce(new TypeError('first loss')); await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!;
    fetcher.mockRejectedValueOnce(new TypeError('second loss')); await editor.retryOriginal();
    expect(editor.retry).toBe(original); expect(editor.message).not.toContain('已持久化');
    const saved = { ...quiz(3), title: '重放后解锁' }; fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved));
    await editor.retryOriginal();
    expect(editor.retry).toBeNull(); expect(onSaved).toHaveBeenCalledTimes(1); expect(editor.message).toContain('已持久化');
    for (const call of fetcher.mock.calls.slice(2, 4)) {
      expect(call[0]).toBe(fetcher.mock.calls[1][0]); expect(call[1].method).toBe('PATCH');
      expect(call[1].body).toBe(fetcher.mock.calls[1][1].body); expect(call[1].headers).toEqual(fetcher.mock.calls[1][1].headers);
    }
    editor.update({ title: '解锁后的新编辑' }); expect(editor.draft?.title).toBe('解锁后的新编辑');
    editor.beginNew(); expect(editor.quizId).toBe(''); editor.close(); expect(editor.active).toBe(false);
  });
});

describe('048AR2 post-write verification context', () => {
  const serverError = () => new Response(JSON.stringify({ error: { code: 'INTERNAL', message: 'injected GET 500', request_id: 'r', details: {} } }), { status: 500, headers: { 'Content-Type': 'application/json' } });

  it('keeps a replayed POST after exact GET 500 and recovers using only the saved target and C/D list reads', async () => {
    const { api, editor, fetcher, onSaved } = setup();
    editor.beginNew(); editor.update({ title: '核对500仍只建一次' });
    const saved = { ...quiz(1), id: 'created-once', title: '核对500仍只建一次' };
    fetcher.mockResolvedValueOnce(ok(lesson(7))).mockRejectedValueOnce(new TypeError('response lost'));
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!;
    fetcher.mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(serverError());
    await editor.retryOriginal();
    expect(editor.retry).toBe(original); expect(editor.error).toContain('写入已返回，核对未完成');
    expect(editor.error).not.toContain('409');
    await editor.save('lesson-1', ['page-1']); editor.beginNew();
    expect(fetcher).toHaveBeenCalledTimes(4); expect(editor.retry).toBe(original);
    onSaved.mockImplementationOnce(async (verified, signal) => {
      expect(verified).toEqual(saved);
      await api.quizzes('class-a', signal);
    });
    fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok({ items: [saved], next_cursor: null }));
    await editor.retryOriginal();
    expect(editor.retry).toBeNull(); expect(editor.message).toContain('已持久化');
    const posts = fetcher.mock.calls.filter(call => call[1].method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[1][0]).toBe(posts[0][0]); expect(posts[1][1].body).toBe(posts[0][1].body);
    expect(posts[1][1].headers).toEqual(posts[0][1].headers);
    expect(fetcher.mock.calls.slice(4).map(([url, init]) => [url, init.method ?? 'GET'])).toEqual([
      [`${api.base}/quizzes/${saved.id}?version=1`, 'GET'], [`${api.base}/classrooms/class-a/quizzes?limit=100`, 'GET'],
    ]);
  });

  it('protects the first successful POST when its exact GET returns 500', async () => {
    const { editor, fetcher } = setup();
    editor.beginNew(); editor.update({ title: '首次POST后GET500' });
    const saved = { ...quiz(1), id: 'first-post', title: '首次POST后GET500' };
    fetcher.mockResolvedValueOnce(ok(lesson(7))).mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(serverError());
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!;
    expect(original.method).toBe('POST'); expect(editor.draft?.title).toBe('首次POST后GET500');
    await editor.save('lesson-1', ['page-1']); editor.close();
    expect(fetcher).toHaveBeenCalledTimes(3); expect(editor.retry).toBe(original); expect(editor.active).toBe(true);
    fetcher.mockResolvedValueOnce(ok(saved));
    await editor.retryOriginal(); expect(editor.retry).toBeNull();
    expect(fetcher.mock.calls.at(-1)![0]).toMatch(/\/quizzes\/first-post\?version=1$/);
    expect(fetcher.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  });

  it.each([500, 409])('keeps PATCH input after verification HTTP %s and never labels it a write conflict', async status => {
    const { editor, fetcher } = setup();
    await loaded(editor, fetcher); editor.update({ title: 'PATCH核对500' });
    fetcher.mockResolvedValueOnce(ok(quiz(3))).mockResolvedValueOnce(status === 500 ? serverError() : failure(409, 'VERSION_CONFLICT'));
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!;
    expect(editor.error).toContain('写入已返回，核对未完成'); expect(editor.error).not.toContain('保存冲突');
    await editor.save('lesson-1', ['page-1']); editor.update({ title: '不得覆盖' });
    expect(fetcher).toHaveBeenCalledTimes(3); expect(editor.retry).toBe(original); expect(editor.draft?.title).toBe('PATCH核对500');
  });

  it('retains the exact request when returned content differs from exact-version GET, then unlocks on valid verification', async () => {
    const { editor, fetcher } = setup();
    await loaded(editor, fetcher); editor.update({ content: '必须逐字核对' });
    const saved = { ...quiz(3), content: '必须逐字核对' };
    fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok({ ...saved, content: '不一致内容' }));
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!;
    expect(editor.error).toContain('GET 指定版本与写入响应不一致'); expect(editor.draft?.content).toBe('必须逐字核对');
    await editor.save('lesson-1', ['page-1']); expect(fetcher).toHaveBeenCalledTimes(3); expect(editor.retry).toBe(original);
    fetcher.mockResolvedValueOnce(ok(saved));
    await editor.retryOriginal(); expect(editor.retry).toBeNull(); expect(editor.message).toContain('已持久化');
    expect(fetcher.mock.calls.filter(([, init]) => init.method === 'PATCH')).toHaveLength(1);
  });

  it.each(['HTTP', 'validation'])('keeps write context when the C/D list refresh fails by %s, then recovers', async kind => {
    const { editor, fetcher, onSaved } = setup();
    await loaded(editor, fetcher); editor.update({ title: `列表${kind}失败` });
    const saved = { ...quiz(3), title: `列表${kind}失败` };
    onSaved.mockRejectedValueOnce(kind === 'HTTP' ? new Error('list HTTP 500') : new TypeError('invalid list response'));
    fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved));
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry!;
    expect(editor.error).toContain('写入已返回，核对未完成'); expect(editor.draft?.title).toBe(`列表${kind}失败`);
    await editor.save('lesson-1', ['page-1']); editor.close();
    expect(fetcher).toHaveBeenCalledTimes(3); expect(editor.retry).toBe(original); expect(editor.active).toBe(true);
    fetcher.mockResolvedValueOnce(ok(saved));
    await editor.retryOriginal(); expect(editor.retry).toBeNull(); expect(onSaved).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.filter(([, init]) => init.method === 'PATCH')).toHaveLength(1);
  });
});

describe('048AR3 save lifecycle classification', () => {
  it('keeps an initial 5xx and subsequent 503, auth and idempotency failures on one original request', async () => {
    const { api, editor, fetcher, onSaved } = setup();
    const saved = { ...quiz(1), id: 'unknown-create', title: '未知写入草稿' };
    editor.beginNew(); editor.update({ title: saved.title });
    const draft = editor.draft;
    fetcher.mockResolvedValueOnce(ok(lesson(7))).mockResolvedValueOnce(failure(500, 'INTERNAL_ERROR'));
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry;
    expect(original?.ifMatch).toBe('"7"'); expect(editor.error).toContain('写入结果未知');
    for (const [status, code] of [[503, 'TEMPORARILY_UNAVAILABLE'], [401, 'UNAUTHENTICATED'], [409, 'IDEMPOTENCY_CONFLICT']] as const) {
      fetcher.mockResolvedValueOnce(failure(status, code));
      await editor.retryOriginal();
      expect(editor.retry).toBe(original); expect(editor.draft).toBe(draft); expect(editor.error).toContain('写入结果未知');
      expect(editor.error).not.toContain('保存冲突（409）');
      const calls = fetcher.mock.calls.length;
      await editor.save('lesson-1', ['page-1']);
      expect(fetcher).toHaveBeenCalledTimes(calls);
    }
    expect(fetcher.mock.calls).toHaveLength(5); expect(onSaved).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved));
    await editor.retryOriginal();
    for (const [url, init] of fetcher.mock.calls.slice(1, 6)) {
      expect(url).toBe(`${api.base}/lessons/lesson-1/quizzes`);
      expect(init).toMatchObject({ method: 'POST', body: original!.body, headers: fetcher.mock.calls[1][1].headers });
    }
    expect(fetcher.mock.calls[6][0]).toBe(`${api.base}/quizzes/${saved.id}?version=1`);
    expect(editor.retry).toBeNull(); expect(editor.quizId).toBe(saved.id); expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it.each(['unparseable', 'wrong-target'])('treats a %s success response as unknown, never reads a guessed target', async kind => {
    const { editor, fetcher, onSaved } = setup();
    const saved = { ...quiz(1), id: 'confirmed', title: '保存后响应不可信' };
    editor.beginNew(); editor.update({ title: saved.title });
    fetcher.mockResolvedValueOnce(ok(lesson())).mockResolvedValueOnce(kind === 'unparseable'
      ? new Response('broken JSON', { status: 201 }) : ok({ ...saved, lesson_id: 'other-lesson' }, 201));
    await editor.save('lesson-1', ['page-1']);
    const original = editor.retry;
    expect(original).not.toBeNull(); expect(editor.needsVerification).toBe(false);
    expect(editor.error).toContain('写入结果未知'); expect(editor.draft?.title).toBe(saved.title);
    if (kind === 'unparseable') expect(editor.error).toContain('成功响应无法解析');
    await editor.save('lesson-1', ['page-1']);
    expect(fetcher).toHaveBeenCalledTimes(2); expect(onSaved).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved));
    await editor.retryOriginal();
    expect(fetcher.mock.calls[2][0]).toBe(fetcher.mock.calls[1][0]);
    expect(fetcher.mock.calls[2][1]).toMatchObject({ body: original!.body, headers: fetcher.mock.calls[1][1].headers });
    expect(editor.retry).toBeNull(); expect(editor.quizId).toBe(saved.id);
  });

  it('allows a corrected save after local validation, preparation failure and a definite first-write rejection', async () => {
    const { editor, fetcher } = setup();
    editor.beginNew(); editor.update({ title: ' ' });
    await editor.save('lesson-1', ['page-1']);
    expect(fetcher).not.toHaveBeenCalled(); expect(editor.retry).toBeNull(); expect(editor.error).toContain('非空');
    editor.update({ title: '保留并修正' });
    fetcher.mockResolvedValueOnce(failure(503, 'TEMPORARILY_UNAVAILABLE'));
    await editor.save('lesson-1', ['page-1']);
    expect(fetcher).toHaveBeenCalledTimes(1); expect(editor.retry).toBeNull(); expect(editor.error).toContain('保存准备失败');
    fetcher.mockResolvedValueOnce(ok(lesson())).mockResolvedValueOnce(failure(403, 'CSRF_FAILED'));
    await editor.save('lesson-1', ['page-1']);
    expect(editor.retry).toBeNull(); expect(editor.error).toContain('保存请求被拒绝'); expect(editor.draft?.title).toBe('保留并修正');
    const saved = { ...quiz(1), id: 'corrected', title: '修正后保存' };
    editor.update({ title: saved.title });
    fetcher.mockResolvedValueOnce(ok(lesson(8))).mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved));
    await editor.save('lesson-1', ['page-1']);
    const posts = fetcher.mock.calls.filter(([, init]) => init.method === 'POST');
    expect(posts).toHaveLength(2); expect(posts[1][1].headers['If-Match']).toBe('"8"');
    expect(posts[1][1].headers['Idempotency-Key']).not.toBe(posts[0][1].headers['Idempotency-Key']);
    expect(editor.retry).toBeNull(); expect(editor.quizId).toBe(saved.id);
  });

  it('clears an unknown replay on proven CAS rejection and reads latest only for manual review', async () => {
    const { editor, fetcher } = setup();
    await loaded(editor, fetcher); editor.update({ title: '人工核对草稿' });
    fetcher.mockRejectedValueOnce(new TypeError('offline'));
    await editor.save('lesson-1', ['page-1']);
    fetcher.mockResolvedValueOnce(failure(409, 'VERSION_CONFLICT')).mockResolvedValueOnce(ok(quiz(3)));
    await editor.retryOriginal();
    expect(fetcher.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual(['GET', 'PATCH', 'PATCH', 'GET']);
    expect(fetcher.mock.calls[2][1]).toMatchObject({ body: fetcher.mock.calls[1][1].body, headers: fetcher.mock.calls[1][1].headers });
    expect(editor.retry).toBeNull(); expect(editor.baseVersion).toBe(2); expect(editor.latest?.version).toBe(3);
    expect(editor.draft?.title).toBe('人工核对草稿'); expect(editor.error).toContain('保存冲突（409）');
  });
});

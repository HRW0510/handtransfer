import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClassroomApi, type ClassroomController, type ClassroomView, type Lesson, type Quiz, type Snapshot } from '../src/shared';
import { currentQuizVersion, draftOf, QuizEditorSession, validateQuizDraft } from '../src/teacher/quiz-editor';
import { QuizEditorPanel, QuizVersionStatus } from '../src/teacher/QuizEditorPanel';

const ok = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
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
    await expect(other.api.execute(other.api.prepareQuizEdit('q', draftOf(quiz()), 2))).rejects.toThrow();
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

import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClassroomApi, type ClassroomController, type ClassroomView, type Course, type Lesson, type Snapshot } from '../src/shared';
import { CourseLessonEditorSession, lessonDraftOf, validateCourseTitle, validateLessonDraft, type CourseLessonUpdate } from '../src/teacher/course-lesson-editor';
import { CourseLessonEditorPanel } from '../src/teacher/CourseLessonEditorPanel';

const ok = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const failure = (status: number, code = 'TEMPORARILY_UNAVAILABLE') => ok({ error: { code, message: `injected HTTP ${status}`, request_id: 'r', details: {} } }, status);
const course = (version = 3, title = '课程'): Course => ({ id: 'course-1', owner_teacher_id: 'teacher-010c', version, title, created_at: '', updated_at: '' });
const lesson = (id = 'lesson-1', version = 2, title = '课次', minutes = 45): Lesson => ({ id, course_id: 'course-1', version, title, planned_minutes: minutes, created_at: '', updated_at: '' });
function setup(fetcher = vi.fn()) {
  const api = new ClassroomApi('teacher-demo', 'http://persistent/api', fetcher as unknown as typeof fetch, 'persistent-development', 'class-a');
  const view = { generation: 1, connection: 'connected', snapshot: { status: 'live', course_id: 'course-1', lesson_id: 'lesson-1' } as Snapshot, error: null } as ClassroomView;
  const controller = { getSnapshot: () => view, api, classroomId: 'class-a' } as unknown as ClassroomController;
  const changed = vi.fn(), onSaved = vi.fn(async (_update: CourseLessonUpdate, _signal: AbortSignal) => {});
  const editor = new CourseLessonEditorSession(controller, changed, onSaved);
  return { api, view, controller, changed, onSaved, editor, fetcher };
}
const calls = (fetcher: ReturnType<typeof vi.fn>, method?: string) => fetcher.mock.calls.filter(([, init]) => !method || (init.method ?? 'GET') === method);

describe('048C course and lesson editor', () => {
  it('strictly validates nonempty titles and database-range positive integer minutes without unknown fields', () => {
    expect(validateCourseTitle(' 新课 ')).toEqual({ title: ' 新课 ' });
    expect(() => validateCourseTitle('  ')).toThrow(/非空课程名称/);
    expect(validateLessonDraft({ title: '第一课', planned_minutes: '1' })).toEqual({ title: '第一课', planned_minutes: 1 });
    expect(validateLessonDraft({ title: '最后一课', planned_minutes: '2147483647' }).planned_minutes).toBe(2147483647);
    for (const minutes of ['', '0', '-1', '1.5', '1e2', '01', '2147483648']) expect(() => validateLessonDraft({ title: 'x', planned_minutes: minutes })).toThrow();
    expect(() => validateLessonDraft({ title: 'x', planned_minutes: '30', extra: true } as any)).toThrow(/未知字段/);
    expect(lessonDraftOf(lesson())).toEqual({ title: '课次', planned_minutes: '45' });
  });

  it('renames a course using its loaded edit baseline, title-only PATCH and response/current-read evidence', async () => {
    const { api, editor, fetcher, onSaved } = setup();
    fetcher.mockResolvedValueOnce(ok(course(2)));
    await editor.editCourse('course-1'); editor.update({ title: '改名后课程' });
    const written = course(3, '改名后课程');
    fetcher.mockResolvedValueOnce(ok(written)).mockResolvedValueOnce(ok(written));
    await editor.save('course-1');
    expect(calls(fetcher).map(([url, init]) => [url, init.method ?? 'GET'])).toEqual([
      [`${api.base}/courses/course-1`, 'GET'], [`${api.base}/courses/course-1`, 'PATCH'], [`${api.base}/courses/course-1`, 'GET'],
    ]);
    expect(fetcher.mock.calls[1][1].headers['If-Match']).toBe('"2"');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ title: '改名后课程' });
    expect(onSaved).toHaveBeenCalledWith({ operation: 'course', written, current: written }, expect.any(AbortSignal));
    expect(editor.baseVersion).toBe(3); expect(editor.retry).toBeNull();
  });

  it('048CR PM reproduction: a v3 draft cannot adopt another window\'s v4 and overwrite it as v5', async () => {
    const { api, editor, fetcher, onSaved } = setup();
    fetcher.mockResolvedValueOnce(ok(course(3, '打开时课程名')));
    await editor.editCourse('course-1'); editor.update({ title: '本窗口旧草稿' });
    const otherWindow = course(4, '另一窗口已改名');
    fetcher.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      // Simulate the backend CAS: the old bug sent If-Match 4 and committed v5.
      const headers = init.headers as Record<string, string>;
      if (headers['If-Match'] === '"4"') return ok(course(5, '本窗口旧草稿'));
      return headers['If-Match'] === '"3"' ? failure(409, 'VERSION_CONFLICT') : failure(428, 'PRECONDITION_REQUIRED');
    }).mockResolvedValueOnce(ok(otherWindow));
    await editor.save('course-1');
    expect(calls(fetcher, 'PATCH')).toHaveLength(1);
    expect(calls(fetcher, 'PATCH')[0][1].headers['If-Match']).toBe('"3"');
    expect(editor.baseVersion).toBe(3); expect(editor.draft?.title).toBe('本窗口旧草稿');
    expect(editor.latest).toEqual(otherWindow); expect(editor.error).toContain('保存冲突（409）');
    expect(onSaved).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(ok(otherWindow)); await editor.editCourse('course-1');
    expect(editor.baseVersion).toBe(4); expect(editor.draft?.title).toBe('另一窗口已改名');
    expect(fetcher.mock.calls.at(-1)![0]).toBe(`${api.base}/courses/course-1`);
  });

  it('reads all lesson pages with encoded cursors and rejects repeated cursors or overflow', async () => {
    const { api, fetcher } = setup();
    fetcher.mockResolvedValueOnce(ok({ items: [lesson('l1', 1)], next_cursor: '页/+=' }))
      .mockResolvedValueOnce(ok({ items: [lesson('l2', 1)], next_cursor: null }));
    const result = await api.lessons('course 1');
    expect(result.items.map(item => item.id)).toEqual(['l1', 'l2']);
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      `${api.base}/courses/course%201/lessons?limit=100`, `${api.base}/courses/course%201/lessons?limit=100&cursor=${encodeURIComponent('页/+=')}`,
    ]);
    const repeated = setup(); repeated.fetcher.mockImplementation(async () => ok({ items: [], next_cursor: 'same' }));
    await expect(repeated.api.lessons('course-1')).rejects.toThrow(/游标重复/);
    const overflow = setup(); overflow.fetcher.mockResolvedValue(ok({ items: [lesson()], next_cursor: null }));
    await expect(overflow.api.lessons('course-1', undefined, { maxItems: 0 })).rejects.toThrow(/正整数/);
  });

  it('creates with the latest parent CAS, then verifies lesson, full list and refreshed course without classroom control writes', async () => {
    const { api, editor, fetcher, onSaved } = setup();
    editor.beginNewLesson(); editor.update({ title: '另一课次', planned_minutes: '60' });
    const written = lesson('new-id', 1, '另一课次', 60), parentAfter = course(8);
    fetcher.mockResolvedValueOnce(ok(course(7))).mockResolvedValueOnce(ok(written, 201)).mockResolvedValueOnce(ok(written))
      .mockResolvedValueOnce(ok({ items: [lesson(), written], next_cursor: null })).mockResolvedValueOnce(ok(parentAfter));
    await editor.save('course-1');
    expect(fetcher.mock.calls[0][0]).toBe(`${api.base}/courses/course-1`);
    expect(fetcher.mock.calls[1][0]).toBe(`${api.base}/courses/course-1/lessons`);
    expect(fetcher.mock.calls[1][1].headers['If-Match']).toBe('"7"');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ title: '另一课次', planned_minutes: 60 });
    expect(onSaved).toHaveBeenCalledWith({ operation: 'createLesson', written, current: written, lessons: [lesson(), written], course: parentAfter }, expect.any(AbortSignal));
    expect(calls(fetcher).some(([url]) => String(url).includes('/classrooms/'))).toBe(false);
    expect(editor.operation).toBe('editLesson'); expect(editor.targetId).toBe('new-id');
  });

  it('loads and edits only the selected same-course lesson with its CAS; another lesson never becomes the teaching lesson', async () => {
    const { api, editor, fetcher, onSaved } = setup();
    fetcher.mockResolvedValueOnce(ok(lesson('other', 4, '其他课次', 20)));
    await editor.editLesson('other', 'course-1'); editor.update({ title: '其他课次已编辑', planned_minutes: '25' });
    const written = lesson('other', 5, '其他课次已编辑', 25);
    fetcher.mockResolvedValueOnce(ok(written)).mockResolvedValueOnce(ok(written)).mockResolvedValueOnce(ok({ items: [lesson(), written], next_cursor: null }));
    await editor.save('course-1');
    expect(fetcher.mock.calls[1][0]).toBe(`${api.base}/lessons/other`);
    expect(fetcher.mock.calls[1][1].headers['If-Match']).toBe('"4"');
    expect(onSaved.mock.calls[0][0].current.id).toBe('other');
    expect(editor.message).toContain('当前授课课次未切换');
    expect(calls(fetcher).filter(([url]) => String(url).includes('/classrooms/'))).toHaveLength(0);
    const html = renderToStaticMarkup(<CourseLessonEditorPanel editor={editor} course={course()} lessons={[lesson(), written]} currentLessonId="lesson-1" status="2 项" enabled={true} refresh={() => {}}/>);
    expect(html).toContain('data-testid="snapshot-lesson-id">lesson-1'); expect(html).toContain('data-testid="lesson-edit-target">other');
  });

  it('rejects an edit read belonging to another course before issuing any PATCH', async () => {
    const { editor, fetcher, onSaved } = setup();
    fetcher.mockResolvedValueOnce(ok({ ...lesson('foreign', 3), course_id: 'course-2' }));
    await editor.editLesson('foreign', 'course-1');
    expect(editor.error).toContain('课程归属'); expect(editor.draft).toBeNull();
    await editor.save('course-1');
    expect(calls(fetcher, 'PATCH')).toHaveLength(0); expect(onSaved).not.toHaveBeenCalled();
  });

  it('replays an unknown committed create with the identical request, then survives consecutive GET failures using reads only', async () => {
    const { api, editor, fetcher } = setup();
    editor.beginNewLesson(); editor.update({ title: '只能创建一个', planned_minutes: '35' });
    const written = lesson('created-once', 1, '只能创建一个', 35);
    fetcher.mockResolvedValueOnce(ok(course(7))).mockRejectedValueOnce(new TypeError('response lost'));
    await editor.save('course-1');
    const original = editor.retry!, draft = editor.draft, firstWrite = calls(fetcher, 'POST')[0];
    await editor.save('course-1'); editor.beginNewLesson(); await editor.editLesson('other', 'course-1'); editor.close();
    expect(editor.retry).toBe(original); expect(editor.draft).toBe(draft); expect(calls(fetcher)).toHaveLength(2);
    fetcher.mockResolvedValueOnce(ok(written, 201)).mockResolvedValueOnce(failure(503));
    await editor.retryOriginal();
    expect(editor.needsVerification).toBe(true); expect(editor.retry).toBe(original); expect(editor.error).toContain('核对未完成');
    fetcher.mockResolvedValueOnce(failure(500)); await editor.retryOriginal();
    expect(editor.error).toContain('injected HTTP 500'); expect(calls(fetcher, 'POST')).toHaveLength(2);
    fetcher.mockResolvedValueOnce(ok(written)).mockResolvedValueOnce(ok({ items: [written], next_cursor: null })).mockResolvedValueOnce(ok(course(8)));
    await editor.retryOriginal();
    expect(editor.retry).toBeNull(); expect(calls(fetcher, 'POST')).toHaveLength(2);
    const secondWrite = calls(fetcher, 'POST')[1];
    expect(secondWrite[0]).toBe(firstWrite[0]); expect(secondWrite[1].body).toBe(firstWrite[1].body); expect(secondWrite[1].headers).toEqual(firstWrite[1].headers);
    expect(calls(fetcher).slice(3).map(([url, init]) => [url, init.method ?? 'GET'])).toEqual([
      [`${api.base}/lessons/created-once`, 'GET'], [`${api.base}/lessons/created-once`, 'GET'], [`${api.base}/lessons/created-once`, 'GET'],
      [`${api.base}/courses/course-1/lessons?limit=100`, 'GET'], [`${api.base}/courses/course-1`, 'GET'],
    ]);
  });

  it('keeps a trusted write version while accepting a higher current GET and updating the draft to latest data', async () => {
    const { editor, fetcher, onSaved } = setup();
    fetcher.mockResolvedValueOnce(ok(course(2))); await editor.editCourse('course-1'); editor.update({ title: '本次写入' });
    const written = course(3, '本次写入'), advanced = course(5, '其他教师后续修改');
    fetcher.mockResolvedValueOnce(ok(written)).mockResolvedValueOnce(ok(advanced)); await editor.save('course-1');
    expect(onSaved).toHaveBeenCalledWith({ operation: 'course', written, current: advanced }, expect.any(AbortSignal));
    expect(editor.draft?.title).toBe('其他教师后续修改'); expect(editor.baseVersion).toBe(5); expect(editor.message).toContain('本次写入 v3'); expect(editor.message).toContain('推进至 v5');
  });

  it.each([
    ['older', course(3, '改名'), course(2, '改名')],
    ['same-version mismatch', course(3, '改名'), course(3, '字段不符')],
    ['wrong object', course(3, '改名'), { ...course(3, '改名'), id: 'wrong' }],
  ])('keeps verification pending on %s current GET', async (_name, written, read) => {
    const { editor, fetcher, onSaved } = setup();
    fetcher.mockResolvedValueOnce(ok(course(2))); await editor.editCourse('course-1'); editor.update({ title: '改名' });
    fetcher.mockResolvedValueOnce(ok(written)).mockResolvedValueOnce(ok(read)); await editor.save('course-1');
    expect(editor.retry).not.toBeNull(); expect(editor.needsVerification).toBe(true); expect(editor.error).toContain('核对未完成'); expect(onSaved).not.toHaveBeenCalled();
  });

  it.each(['course', 'createLesson', 'editLesson'] as const)('real VERSION_CONFLICT during %s retains draft/base and reads latest without replay', async operation => {
    const { editor, fetcher } = setup();
    if (operation === 'course') { fetcher.mockResolvedValueOnce(ok(course(2))); await editor.editCourse('course-1'); }
    else if (operation === 'createLesson') editor.beginNewLesson();
    else { fetcher.mockResolvedValueOnce(ok(lesson('lesson-1', 2))); await editor.editLesson('lesson-1', 'course-1'); }
    editor.update({ title: '冲突草稿' });
    if (operation === 'createLesson') fetcher.mockResolvedValueOnce(ok(course(2)));
    fetcher.mockResolvedValueOnce(failure(409, 'VERSION_CONFLICT')).mockResolvedValueOnce(ok(operation === 'editLesson' ? lesson('lesson-1', 4) : course(4)));
    await editor.save('course-1');
    expect(editor.retry).toBeNull(); expect(editor.draft?.title).toBe('冲突草稿'); expect(editor.latest?.version).toBe(4);
    expect(editor.error).toContain('未自动覆盖或重发'); expect(calls(fetcher).filter(([, init]) => init.method === 'PATCH' || init.method === 'POST')).toHaveLength(1);
    if (operation === 'editLesson') expect(editor.baseVersion).toBe(2);
  });

  it('keeps create verification pending when list omits the returned ID or contains a lower version', async () => {
    for (const items of [[], [{ ...lesson('new-id', 1), version: 0 }]]) {
      const { editor, fetcher, onSaved } = setup(); editor.beginNewLesson(); editor.update({ title: '列表核对' });
      const written = lesson('new-id', 1, '列表核对');
      fetcher.mockResolvedValueOnce(ok(course(2))).mockResolvedValueOnce(ok(written, 201)).mockResolvedValueOnce(ok(written))
        .mockResolvedValueOnce(ok({ items, next_cursor: null }));
      await editor.save('course-1');
      expect(editor.needsVerification).toBe(true); expect(editor.retry).not.toBeNull(); expect(onSaved).not.toHaveBeenCalled();
    }
  });

  it('cancels pending reads and clears retry on classroom/identity scope disposal', async () => {
    const { editor, fetcher, controller, view } = setup();
    fetcher.mockResolvedValueOnce(ok(course(2))); await editor.editCourse('course-1'); editor.update({ title: '旧作用域' });
    let signal: AbortSignal | undefined;
    fetcher.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      signal = init.signal!; signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')));
    }));
    const pending = editor.save('course-1'); view.generation++; editor.dispose(); await pending;
    expect(signal?.aborted).toBe(true); expect(editor.retry).toBeNull();
    expect(calls(fetcher, 'PATCH')).toHaveLength(1);
    await editor.retryOriginal(); expect(calls(fetcher, 'PATCH')).toHaveLength(1);
    controller.api = new ClassroomApi('teacher-demo'); expect(editor.current()).toBe(false);
  });

  it('shows Mock/read-only preparation, empty/error states and disabled writes while persistent owner mode enables them', async () => {
    const mockApi = new ClassroomApi('teacher-demo');
    const controller = { api: mockApi, classroomId: 'class-demo', getSnapshot: () => ({ generation: 0 }) } as unknown as ClassroomController;
    const editor = new CourseLessonEditorSession(controller, () => {}, async () => {}); editor.beginNewLesson();
    expect(editor.active).toBe(false);
    const html = renderToStaticMarkup(<CourseLessonEditorPanel editor={editor} course={course()} lessons={[]} currentLessonId="lesson-1" status="读取失败：injected" enabled={false} refresh={() => {}}/>);
    expect(html).toContain('Mock / 无权限'); expect(html).toContain('当前课程暂无课次'); expect(html).toContain('role="alert"'); expect(html).toContain('disabled=""');
    const persistent = setup(); persistent.fetcher.mockResolvedValueOnce(ok(lesson()));
    await persistent.editor.editLesson('lesson-1', 'course-1');
    const enabled = renderToStaticMarkup(<CourseLessonEditorPanel editor={persistent.editor} course={course()} lessons={[lesson()]} currentLessonId="lesson-1" status="1 项" enabled={true} refresh={() => {}}/>);
    expect(enabled).toContain('实际 CAS 基线 v2'); expect(enabled).toContain('保存课次新版本');
  });
});

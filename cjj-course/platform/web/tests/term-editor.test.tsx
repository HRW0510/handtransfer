import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClassroomApi, type ClassroomController, type ClassroomView, type Course, type Page, type Snapshot, type Term } from '../src/shared';
import { draftOfTerm, TermEditorSession, validateTermDraft, type TermSourceTarget } from '../src/teacher/term-editor';
import { TermEditorPanel } from '../src/teacher/TermEditorPanel';

const ok = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const failure = (status: number, code: string) => ok({ error: { code, message: `injected ${status}`, request_id: 'r', details: {} } }, status);
const source = { ppt_page_id: 'page-1', deck_version: 4, region_id: 'region-1', quote: '真实区块原文' };
const term = (version = 2): Term => ({ id: 'term-1', course_id: 'course-1', version, name: `低血糖 v${version}`, english: 'hypoglycemia', code: 'EM-01', aliases: ['低糖'], explanation: '专业解释', sources: [{ ...source }], explanation_review: 'pending', inclusion: 'candidate', sign_resource: { status: 'missing', resource_id: null, resource_version: null, review: 'pending' }, created_by: 'teacher-010c', reviewed_by: null, reviewed_at: null, merged_into_id: null, created_at: '2026-11-05T00:00:00Z', updated_at: '2026-11-05T00:00:00Z' });
const course = (version = 7): Course => ({ id: 'course-1', owner_teacher_id: 'teacher-010c', title: '急救', version, created_at: '', updated_at: '' });
const pages: Page[] = [{ id: 'page-1', lesson_id: 'lesson-1', deck_id: 'deck-1', deck_version: 4, page_number: 1, text: '页原文', source_file_id: 'file-1', regions: [{ id: 'region-1', kind: 'text', text: '真实区块原文，包含更多说明', bbox: [0, 0, 1, 1] }], version: 4, created_at: '', updated_at: '' }];
const source2 = { ppt_page_id: 'page-2', deck_version: 4, region_id: 'region-2', quote: '第二页区块原文' };
const twoPages = [...pages, { ...pages[0], id: 'page-2', page_number: 2, regions: [{ id: 'region-2', kind: 'text', text: '第二页区块原文', bbox: [0, 0, 1, 1] }] }];
function setup(fetcher = vi.fn()) {
  const api = new ClassroomApi('teacher-demo', 'http://persistent/api', fetcher as unknown as typeof fetch, 'persistent-development', 'class-a');
  const view = { generation: 1, connection: 'connected', snapshot: { status: 'live', course_id: 'course-1', lesson_id: 'lesson-1' } as Snapshot, error: null } as ClassroomView;
  const controller = { getSnapshot: () => view, api, classroomId: 'class-a' } as unknown as ClassroomController;
  const changed = vi.fn(), onSaved = vi.fn(async (_verified: Term, _signal: AbortSignal) => {});
  const editor = new TermEditorSession(controller, changed, onSaved);
  return { api, view, controller, changed, onSaved, editor, fetcher };
}
async function loaded(editor: TermEditorSession, fetcher: ReturnType<typeof vi.fn>, current = term()) {
  fetcher.mockResolvedValueOnce(ok(current)); await editor.editCurrent(current.id);
}
const workspaceMarkup = (editor: TermEditorSession) => renderToStaticMarkup(<TermEditorPanel editor={editor} terms={[term()]} status="当前 1 项" pages={twoPages} courseId="course-1" enabled={true} verified={{}} refresh={() => {}}/>);
const importedPages: Page[] = [
  { ...pages[0], id: 'import-page-1', deck_id: 'import-deck', deck_version: 1, source_file_id: 'import-file', page_number: 1, text: '第一课：动作方向\n手掌向前', regions: [{ id: 'import-title-1', kind: 'text', text: '第一课：动作方向', bbox: [0, 0, 1, 1] }, { id: 'import-body-1', kind: 'text', text: '手掌向前', bbox: [0, 1, 1, 1] }] },
  { ...pages[0], id: 'import-page-2', deck_id: 'import-deck', deck_version: 1, source_file_id: 'import-file', page_number: 2, text: '第二课：动作节奏\n缓慢重复', regions: [{ id: 'import-title-2', kind: 'text', text: '第二课：动作节奏', bbox: [0, 0, 1, 1] }, { id: 'import-rhythm-2', kind: 'text', text: '缓慢重复', bbox: [0, 1, 1, 1] }] },
];
const importedSource = { ppt_page_id: 'import-page-2', deck_version: 1, region_id: 'import-rhythm-2', quote: '缓慢重复' };
const frozenTarget: TermSourceTarget = { key: 'frozen:lesson-1:deck-1:4', kind: 'frozen', classroomId: 'class-a', courseId: 'course-1', lessonId: 'lesson-1', lessonTitle: '原课次', deckId: 'deck-1', deckVersion: 4, pages: twoPages, available: true };
const importedTarget = (patch: Partial<TermSourceTarget> = {}): TermSourceTarget => ({ key: 'imported:task-1:import-deck:1', kind: 'imported', classroomId: 'class-a', courseId: 'course-1', lessonId: 'lesson-1', lessonTitle: '原课次', deckId: 'import-deck', deckVersion: 1, pages: importedPages, available: true, taskId: 'task-1', sourceFileId: 'import-file', ...patch });
const importedMarkup = (editor: TermEditorSession, imported = importedTarget()) => renderToStaticMarkup(<TermEditorPanel editor={editor} terms={[term()]} status="当前 1 项" pages={twoPages} sourceTargets={[frozenTarget, imported]} courseId="course-1" enabled={true} verified={{}} refresh={() => {}}/>);

describe('048B term list, source and version contract', () => {
  it('loads every course term page and rejects invalid source quotes, duplicate regions and non-deck replacements', async () => {
    const { api, fetcher } = setup();
    fetcher.mockResolvedValueOnce(ok({ items: [term(1)], next_cursor: 'next /+&=中文' })).mockResolvedValueOnce(ok({ items: [{ ...term(3), id: 'term-2' }], next_cursor: null }));
    const list = await api.terms('course-1');
    expect(list.items.map(item => item.version)).toEqual([1, 3]);
    expect(new URL(fetcher.mock.calls[1][0]).searchParams.get('cursor')).toBe('next /+&=中文');
    const draft = draftOfTerm(term());
    expect(validateTermDraft(draft, pages)).toEqual(draft);
    expect(() => validateTermDraft({ ...draft, name: ' ' }, pages)).toThrow(/非空/);
    expect(() => validateTermDraft({ ...draft, sources: [{ ...source, quote: '不在原文' }] }, pages)).toThrow(/非空子串/);
    expect(() => validateTermDraft({ ...draft, sources: [{ ...source }, { ...source, quote: '真实' }] }, pages)).toThrow(/不能重复/);
    expect(() => validateTermDraft({ ...draft, sources: [{ ...source, ppt_page_id: 'other' }] }, pages)).toThrow(/真实页和区块/);
    expect(() => validateTermDraft({ ...draft, inclusion: 'merged' }, pages)).toThrow(/收录状态/);
  });

  it('retains unlocatable historical sources only byte-for-byte and never sends unknown fields', () => {
    const historical = { ppt_page_id: 'old-page', deck_version: 1, region_id: 'old-region', quote: '历史原文' };
    const draft = { ...draftOfTerm(term()), sources: [historical, source] };
    expect(validateTermDraft(draft, pages, [historical]).sources).toEqual([historical, source]);
    expect(() => validateTermDraft({ ...draft, sources: [{ ...historical, quote: '改写历史' }, source] }, pages, [historical])).toThrow(/原样保留/);
    expect(() => validateTermDraft({ ...draft, explanation_review: 'confirmed' } as any, pages, [historical])).toThrow(/未知字段/);
  });

  it('creates with a freshly read course CAS, omits inclusion from TermWrite, verifies v1 and refreshes only through callback', async () => {
    const { editor, fetcher, onSaved } = setup();
    editor.beginNew(); editor.update({ name: '新术语', english: 'new', code: 'N1', aliases: ['别名'], explanation: '解释', sources: [source], inclusion: 'included' });
    const saved = { ...term(1), id: 'created-1', name: '新术语', english: 'new', code: 'N1', aliases: ['别名'], explanation: '解释', inclusion: 'candidate' as const };
    fetcher.mockResolvedValueOnce(ok(course(11))).mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved));
    await editor.save('course-1', pages);
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['http://persistent/api/courses/course-1', 'http://persistent/api/courses/course-1/terms', 'http://persistent/api/terms/created-1?version=1']);
    const init = fetcher.mock.calls[1][1];
    expect(init.headers['If-Match']).toBe('"11"');
    expect(Object.keys(JSON.parse(init.body)).sort()).toEqual(['aliases', 'code', 'english', 'explanation', 'name', 'sources']);
    expect(saved.inclusion).toBe('candidate'); expect(editor.message).toContain('课堂冻结包未改变'); expect(onSaved).toHaveBeenCalledWith(saved, expect.any(AbortSignal));
  });

  it('edits the current GET version with all seven TermPatch fields and requires pending professional review', async () => {
    const { editor, fetcher } = setup();
    const current = { ...term(4), explanation_review: 'confirmed' as const, inclusion: 'included' as const };
    await loaded(editor, fetcher, current); editor.update({ name: '编辑后', inclusion: 'ignored', aliases: ['新别名'] });
    const saved = { ...current, version: 5, name: '编辑后', inclusion: 'ignored' as const, aliases: ['新别名'], explanation_review: 'pending' as const, reviewed_by: null, reviewed_at: null };
    fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved)); await editor.save('course-1', pages);
    expect(fetcher.mock.calls[1][0]).toBe('http://persistent/api/terms/term-1');
    expect(fetcher.mock.calls[1][1].method).toBe('PATCH'); expect(fetcher.mock.calls[1][1].headers['If-Match']).toBe('"4"');
    expect(Object.keys(JSON.parse(fetcher.mock.calls[1][1].body)).sort()).toEqual(['aliases', 'code', 'english', 'explanation', 'inclusion', 'name', 'sources']);
    expect(editor.baseVersion).toBe(5); expect(editor.draft?.inclusion).toBe('ignored'); expect(editor.message).toContain('待审核');
  });

  it('reviews a freshly GET current saved version with only decision and verifies the exact reviewed version without changing sign state', async () => {
    const { editor, fetcher, onSaved } = setup();
    const current = { ...term(6), inclusion: 'included' as const };
    const saved = { ...current, version: 7, explanation_review: 'confirmed' as const, reviewed_by: 'teacher-010c', reviewed_at: '2026-11-05T01:00:00Z' };
    fetcher.mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved));
    await editor.review('term-1', 'confirmed');
    expect(fetcher.mock.calls.map(call => call[0])).toEqual(['http://persistent/api/terms/term-1', 'http://persistent/api/terms/term-1/review', 'http://persistent/api/terms/term-1?version=7']);
    expect(fetcher.mock.calls[1][1].headers['If-Match']).toBe('"6"'); expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({ decision: 'confirmed' });
    expect(editor.message).toContain('手语资源审核未改变'); expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('blocks review while a draft is dirty and blocks confirmation without explanation or sources', async () => {
    const { editor, fetcher } = setup(); await loaded(editor, fetcher); editor.update({ explanation: '未保存' });
    await editor.review('term-1', 'confirmed');
    expect(fetcher).toHaveBeenCalledTimes(1); expect(editor.error).toContain('先保存');
    editor.close(); const empty = { ...term(), explanation: '', sources: [] };
    fetcher.mockResolvedValueOnce(ok(empty)); await editor.review('term-1', 'confirmed');
    expect(fetcher).toHaveBeenCalledTimes(2); expect(editor.error).toContain('非空解释和真实来源');
  });

  it('accepts backend-sorted multi-source responses without changing original request bytes', async () => {
    const { editor, fetcher } = setup(); editor.beginNew(); editor.update({ name: '多来源', sources: [source2, source] });
    const saved = { ...term(1), id: 'multi', name: '多来源', english: '', code: '', aliases: [], explanation: '', sources: [source, source2] };
    fetcher.mockResolvedValueOnce(ok(course())).mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved));
    await editor.save('course-1', twoPages);
    expect(JSON.parse(fetcher.mock.calls[1][1].body).sources).toEqual([source2, source]);
    expect(fetcher.mock.calls[2][0]).toBe('http://persistent/api/terms/multi?version=1'); expect(editor.retry).toBeNull();
  });

  it('rejects actual source member, deck or quote changes even when array order is normalized', async () => {
    for (const changed of [{ ...source, quote: '被替换引文' }, { ...source, deck_version: 99 }, { ...source, ppt_page_id: 'other-page' }, { ...source, region_id: 'other-region' }]) {
      const { editor, fetcher } = setup(); await loaded(editor, fetcher); editor.update({ name: '来源变异' });
      const saved = { ...term(3), name: '来源变异' };
      fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok({ ...saved, sources: [changed] }));
      await editor.save('course-1', pages);
      expect(editor.needsVerification).toBe(true); expect(editor.error).toContain('GET 指定版本与写入响应不一致');
    }
  });

  it('compares sign resources by value across JSONB key order and binds review to the pre-review sign value', async () => {
    const { editor, fetcher } = setup();
    const current = term(2), reorderedSign = { review: 'pending' as const, resource_version: null, status: 'missing' as const, resource_id: null };
    const saved = { ...current, version: 3, explanation_review: 'confirmed' as const, sign_resource: reorderedSign };
    fetcher.mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok({ ...saved, sign_resource: current.sign_resource }));
    await editor.review('term-1', 'confirmed');
    expect(editor.retry).toBeNull(); expect(editor.message).toContain('专业解释审核已持久化并核对');
  });

  it('rejects actual sign changes in the review response, exact GET and professional decision', async () => {
    for (const stage of ['response', 'get', 'decision'] as const) {
      const { editor, fetcher } = setup(), current = term(2);
      const reviewed = { ...current, version: 3, explanation_review: stage === 'decision' ? 'rejected' as const : 'confirmed' as const };
      const response = stage === 'response' ? { ...reviewed, sign_resource: { ...current.sign_resource, status: 'available' as const, resource_id: 'changed' } } : reviewed;
      const exact = stage === 'get' ? { ...reviewed, sign_resource: { ...current.sign_resource, review: 'confirmed' as const } } : reviewed;
      fetcher.mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(ok(response)).mockResolvedValueOnce(ok(exact));
      await editor.review('term-1', 'confirmed');
      expect(editor.retry).not.toBeNull(); expect(editor.error).toContain(stage === 'response' ? '审核前的手语资源' : stage === 'decision' ? '审核或收录状态无效' : 'GET 指定版本与写入响应不一致');
      if (stage !== 'get') expect(fetcher).toHaveBeenCalledTimes(2);
    }
  });
});

describe('048B safe write recovery', () => {
  it('unknown create locks save/new/edit/review and replays the identical original request', async () => {
    const { editor, fetcher } = setup(); editor.beginNew(); editor.update({ name: '只能写一次', explanation: '草稿', sources: [source] });
    fetcher.mockResolvedValueOnce(ok(course(8))).mockRejectedValueOnce(new TypeError('response lost'));
    await editor.save('course-1', pages); const original = editor.retry!, draft = editor.draft;
    await editor.save('course-1', pages); editor.beginNew(); await editor.editCurrent('other'); await editor.review('other', 'rejected'); editor.close();
    expect(fetcher).toHaveBeenCalledTimes(2); expect(editor.retry).toBe(original); expect(editor.draft).toBe(draft);
    const saved = { ...term(1), id: 'new-id', name: '只能写一次', english: '', code: '', aliases: [], explanation: '草稿' };
    fetcher.mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved)); await editor.retryOriginal();
    expect(fetcher.mock.calls[2][0]).toBe(fetcher.mock.calls[1][0]);
    for (const key of ['method', 'body', 'headers']) expect(fetcher.mock.calls[2][1][key]).toEqual(fetcher.mock.calls[1][1][key]);
    expect(editor.retry).toBeNull();
  });

  it('direct list review with unknown result exposes a workspace retry and replays the identical request without opening a draft', async () => {
    const { editor, fetcher } = setup(); fetcher.mockResolvedValueOnce(ok(term(2))).mockRejectedValueOnce(new TypeError('review response lost'));
    await editor.review('term-1', 'confirmed');
    expect(editor.active).toBe(false); expect(editor.retry).not.toBeNull();
    const html = workspaceMarkup(editor); expect(html).toContain('使用原术语请求重试'); expect(html).not.toMatch(/disabled=""[^>]*>使用原术语请求重试/);
    const saved = { ...term(2), version: 3, explanation_review: 'confirmed' as const };
    fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved)); await editor.retryOriginal();
    expect(fetcher.mock.calls[2][1].body).toBe(fetcher.mock.calls[1][1].body); expect(fetcher.mock.calls[2][1].headers).toEqual(fetcher.mock.calls[1][1].headers);
    expect(editor.active).toBe(false); expect(editor.retry).toBeNull(); expect(fetcher.mock.calls.filter(call => call[1].method === 'POST')).toHaveLength(2);
  });

  it('direct list review with verification failure exposes read-only recovery and never writes again', async () => {
    const { editor, fetcher, onSaved } = setup(), current = term(2), saved = { ...current, version: 3, explanation_review: 'rejected' as const };
    fetcher.mockResolvedValueOnce(ok(current)).mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(failure(503, 'INJECTED'));
    await editor.review('term-1', 'rejected');
    expect(editor.active).toBe(false); expect(editor.needsVerification).toBe(true);
    const html = workspaceMarkup(editor); expect(html).toContain('重试术语核对'); expect(html).not.toMatch(/disabled=""[^>]*>重试术语核对/);
    fetcher.mockResolvedValueOnce(ok(saved)); await editor.retryOriginal();
    expect(editor.retry).toBeNull(); expect(onSaved).toHaveBeenCalledWith(saved, expect.any(AbortSignal));
    expect(fetcher.mock.calls.filter(call => call[1].method === 'POST')).toHaveLength(1);
    expect(fetcher.mock.calls.map(call => call[0]).slice(2)).toEqual(['http://persistent/api/terms/term-1?version=3', 'http://persistent/api/terms/term-1?version=3']);
  });

  it('unknown edit replays the original PATCH and verifies the returned content', async () => {
    const { editor, fetcher } = setup(); await loaded(editor, fetcher); editor.update({ name: '原 PATCH 重放' });
    fetcher.mockRejectedValueOnce(new TypeError('response lost')); await editor.save('course-1', pages);
    const saved = { ...term(3), name: '原 PATCH 重放', sources: [{ quote: source.quote, region_id: source.region_id, ppt_page_id: source.ppt_page_id, deck_version: source.deck_version }] };
    fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(ok(saved)); await editor.retryOriginal();
    expect(fetcher.mock.calls[2][1].body).toBe(fetcher.mock.calls[1][1].body);
    expect(fetcher.mock.calls[2][1].headers).toEqual(fetcher.mock.calls[1][1].headers);
    expect(editor.retry).toBeNull(); expect(editor.baseVersion).toBe(3); expect(editor.dirty).toBe(false);
  });

  it('consecutive exact-version verification failures keep one target and issue no further writes', async () => {
    const { editor, fetcher, onSaved } = setup(); await loaded(editor, fetcher); editor.update({ name: '连续核对失败' });
    const saved = { ...term(3), name: '连续核对失败' };
    fetcher.mockResolvedValueOnce(ok(saved)).mockResolvedValueOnce(failure(500, 'INJECTED')).mockResolvedValueOnce(failure(503, 'INJECTED'));
    await editor.save('course-1', pages); const original = editor.retry;
    await editor.retryOriginal(); await editor.save('course-1', pages); editor.beginNew(); await editor.review('term-1', 'rejected');
    expect(fetcher.mock.calls.filter(call => call[1].method === 'PATCH')).toHaveLength(1);
    expect(editor.retry).toBe(original); expect(editor.error).toContain('核对失败'); expect(onSaved).not.toHaveBeenCalled();
    fetcher.mockResolvedValueOnce(ok(saved)); await editor.retryOriginal();
    expect(fetcher.mock.calls.map(call => call[0]).slice(1)).toEqual(['http://persistent/api/terms/term-1', 'http://persistent/api/terms/term-1?version=3', 'http://persistent/api/terms/term-1?version=3', 'http://persistent/api/terms/term-1?version=3']);
    expect(editor.retry).toBeNull(); expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('real VERSION_CONFLICT retains the draft and baseline while reading latest once without replay', async () => {
    const { editor, fetcher } = setup(); await loaded(editor, fetcher); editor.update({ name: '冲突草稿' });
    fetcher.mockResolvedValueOnce(failure(409, 'VERSION_CONFLICT')).mockResolvedValueOnce(ok(term(5)));
    await editor.save('course-1', pages);
    expect(fetcher.mock.calls.filter(call => call[1].method === 'PATCH')).toHaveLength(1);
    expect(editor.draft?.name).toBe('冲突草稿'); expect(editor.baseVersion).toBe(2); expect(editor.latest?.version).toBe(5); expect(editor.retry).toBeNull(); expect(editor.error).toContain('最新术语 v5');
  });

  it('cancels old reads/writes, ignores stale completion and clears retry on scope disposal', async () => {
    const { editor, fetcher, view, controller } = setup(); await loaded(editor, fetcher); editor.update({ name: '旧作用域' });
    let signal: AbortSignal | undefined;
    fetcher.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => { signal = init.signal!; signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError'))); }));
    const pending = editor.save('course-1', pages); view.generation++; editor.dispose(); await pending;
    expect(signal?.aborted).toBe(true); expect(editor.retry).toBeNull();
    const other = setup(); controller.api = other.api; controller.classroomId = 'class-b'; await editor.retryOriginal();
    expect(other.fetcher).not.toHaveBeenCalled();
  });
});

describe('048B workspace presentation', () => {
  it('shows fixed candidate/pending defaults for create and enables inclusion only after saved edit', async () => {
    const { editor, fetcher } = setup(); editor.beginNew();
    const creating = workspaceMarkup(editor); expect(creating).toContain('候选 / 待审核'); expect(creating).not.toContain('aria-label="收录状态"');
    await loaded(editor, fetcher); const editing = workspaceMarkup(editor);
    expect(editing).toContain('aria-label="收录状态"'); expect(editing).toContain('value="included"');
  });

  it('keeps Mock read-only, marks higher concurrent list versions and makes merged entries read-only', () => {
    const mockApi = new ClassroomApi('teacher-demo');
    const controller = { api: mockApi, classroomId: 'class-demo', getSnapshot: () => ({ generation: 0 }) } as unknown as ClassroomController;
    const editor = new TermEditorSession(controller, () => {}, async () => {});
    const merged = { ...term(8), inclusion: 'merged' as const, merged_into_id: 'target' };
    const html = renderToStaticMarkup(<TermEditorPanel editor={editor} terms={[merged]} status="当前 1 项" pages={pages} courseId="course-1" enabled={false} verified={{ 'term-1': 6 }} refresh={() => {}}/>);
    expect(html).toContain('Mock 仅保留课堂冻结包只读展示'); expect(html).toContain('本次已核对 v6'); expect(html).toContain('更新的 v8'); expect(html).toContain('已合并（只读）');
    expect(html).not.toContain('确认专业解释 term-1'); expect(html).not.toContain('新建术语');
  });
});

describe('048F imported PPTX term sources', () => {
  it('distinguishes frozen/imported targets and disables queued, empty or unverified imports', () => {
    const { editor } = setup(); editor.beginNew(frozenTarget.key);
    const queued = importedTarget({ key: 'imported:task-q:pending:0', taskId: 'task-q', sourceFileId: 'file-q', deckId: '', deckVersion: 0, pages: [], available: false, unavailableReason: '任务 queued，尚未 ready' });
    const queuedHtml = importedMarkup(editor, queued);
    expect(queuedHtml).toContain('课堂冻结课件 · 课次 原课次（lesson-1） · deck deck-1 v4');
    expect(queuedHtml).toContain('本次导入课件 · 课次 原课次（lesson-1） · deck 待生成 v—');
    expect(queuedHtml).toContain('任务 queued，尚未 ready');
    expect(queuedHtml).toMatch(/<option value="imported:task-q:pending:0" disabled="">/);
    const empty = importedTarget({ available: false, pages: [], unavailableReason: '完整有序页为空或尚未核对' });
    expect(importedMarkup(editor, empty)).toContain('完整有序页为空或尚未核对');
    editor.selectSourceTarget(importedTarget().key); editor.update({ sources: [{ ...importedSource }] });
    const readyHtml = importedMarkup(editor);
    expect(readyHtml).toContain('新增本次导入课件来源'); expect(readyHtml).not.toContain('原导入目标已失效或改选');
    expect(readyHtml).toContain('第 2 页 · import-rhythm-2 · deck v1');
  });

  it('creates a candidate from the exact imported page 2 region and verifies v1', async () => {
    const { editor, fetcher } = setup(), target = importedTarget();
    editor.beginNew(target.key); editor.update({ name: '缓慢重复', english: 'repeat slowly', explanation: '以较慢节奏再次示范', sources: [{ ...importedSource, quote: '缓慢' }], inclusion: 'included' });
    const saved = { ...term(1), id: 'import-term', name: '缓慢重复', english: 'repeat slowly', code: '', aliases: [], explanation: '以较慢节奏再次示范', sources: [{ ...importedSource, quote: '缓慢' }], inclusion: 'candidate' as const };
    fetcher.mockResolvedValueOnce(ok(course())).mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved));
    await editor.save('course-1', twoPages, [frozenTarget, target]);
    const request = fetcher.mock.calls[1];
    expect(request[0]).toBe('http://persistent/api/courses/course-1/terms');
    expect(JSON.parse(request[1].body).sources).toEqual([{ ...importedSource, quote: '缓慢' }]);
    expect(JSON.parse(request[1].body).inclusion).toBeUndefined();
    expect(fetcher.mock.calls[2][0]).toBe('http://persistent/api/terms/import-term?version=1');
    expect(editor.draft?.sources[0]).toEqual({ ...importedSource, quote: '缓慢' }); expect(editor.retry).toBeNull();
  });

  it('rechecks the live target after a delayed course GET, blocks a changed task before POST and allows explicit resubmission after restoration', async () => {
    const { editor, fetcher } = setup(), original = importedTarget();
    let liveTargets = [frozenTarget, original], release!: () => void;
    const heldCourse = new Promise<Response>(resolve => { release = () => resolve(ok(course())); });
    fetcher.mockImplementationOnce(() => heldCourse);
    editor.beginNew(original.key); editor.update({ name: '延迟读取期间改选', explanation: '解释', sources: [{ ...importedSource }] });
    const draft = editor.draft;
    const saving = editor.save('course-1', importedPages, () => liveTargets);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    liveTargets = [frozenTarget, importedTarget({ key: 'imported:task-2:other-deck:1', taskId: 'task-2', deckId: 'other-deck' })];
    release(); await saving;
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(0);
    expect(editor.error).toContain('不会自动改绑另一课件'); expect(editor.retry).toBeNull(); expect(editor.busy).toBe(false);
    expect(editor.draft).toBe(draft); expect(editor.sourceTargetKey).toBe(original.key);

    liveTargets = [frozenTarget, original];
    const saved = { ...term(1), id: 'resubmitted-import', name: '延迟读取期间改选', english: '', code: '', aliases: [], explanation: '解释', sources: [{ ...importedSource }] };
    fetcher.mockResolvedValueOnce(ok(course())).mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved));
    await editor.save('course-1', importedPages, () => liveTargets);
    expect(fetcher.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1);
    expect(editor.retry).toBeNull(); expect(editor.message).toContain('指定版本 GET 核对');
  });

  it('uses the still-valid live target after a delayed course GET and completes one normal create', async () => {
    const { editor, fetcher } = setup(), target = importedTarget();
    let release!: () => void;
    const heldCourse = new Promise<Response>(resolve => { release = () => resolve(ok(course(12))); });
    const saved = { ...term(1), id: 'stable-import', name: '目标持续有效', english: '', code: '', aliases: [], explanation: '解释', sources: [{ ...importedSource }] };
    fetcher.mockImplementationOnce(() => heldCourse).mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved));
    editor.beginNew(target.key); editor.update({ name: '目标持续有效', explanation: '解释', sources: [{ ...importedSource }] });
    const readTargets = vi.fn(() => [frozenTarget, target]);
    const saving = editor.save('course-1', importedPages, readTargets);
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    release(); await saving;
    expect(readTargets).toHaveBeenCalledTimes(2); expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[1][1].method).toBe('POST'); expect(fetcher.mock.calls[1][1].headers['If-Match']).toBe('"12"');
    expect(JSON.parse(fetcher.mock.calls[1][1].body).sources).toEqual([importedSource]);
    expect(fetcher.mock.calls[2][0]).toBe('http://persistent/api/terms/stable-import?version=1'); expect(editor.retry).toBeNull();
  });

  it('validates imported quotes and page/region uniqueness against real imported regions', () => {
    const draft = { ...draftOfTerm(term()), sources: [{ ...importedSource }] };
    expect(validateTermDraft(draft, importedPages).sources).toEqual([importedSource]);
    expect(() => validateTermDraft({ ...draft, sources: [{ ...importedSource, quote: '不在区块' }] }, importedPages)).toThrow(/非空子串/);
    expect(() => validateTermDraft({ ...draft, sources: [{ ...importedSource, quote: '' }] }, importedPages)).toThrow(/非空子串/);
    expect(() => validateTermDraft({ ...draft, sources: [{ ...importedSource }, { ...importedSource, quote: '重复' }] }, importedPages)).toThrow(/不能重复/);
    expect(() => validateTermDraft({ ...draft, sources: [{ ...importedSource, region_id: 'missing' }] }, importedPages)).toThrow(/真实页和区块/);
  });

  it('retains frozen/history sources byte-for-byte and labels mixed deck scopes without offering imported freezing', async () => {
    const { editor, fetcher } = setup(); await loaded(editor, fetcher);
    editor.selectSourceTarget(importedTarget().key);
    editor.update({ sources: [{ ...source }, { ...importedSource }] });
    expect(validateTermDraft(editor.draft!, importedPages, [{ ...source }]).sources).toEqual([source, importedSource]);
    expect(() => validateTermDraft({ ...editor.draft!, sources: [{ ...source, quote: '改写冻结来源' }, importedSource] }, importedPages, [{ ...source }])).toThrow(/原样保留/);
    const html = importedMarkup(editor);
    expect(html).toContain('草稿包含多个课件来源'); expect(html).toContain('不表示可将整份草稿冻结至本次导入课件');
    expect(html).toContain('课堂冻结课件 · 课次 lesson-1 · deck deck-1 v4');
    expect(html).toContain('本次导入课件 · 课次 lesson-1 · deck import-deck v1');
    expect(html).toContain('按 048BR 规则原样保留');
  });

  it('never rebinds a draft after task replacement/invalidation and blocks every new save', async () => {
    const { editor, fetcher } = setup(), original = importedTarget();
    editor.beginNew(original.key); editor.update({ name: '保留原目标', explanation: '解释', sources: [{ ...importedSource }] });
    const draft = editor.draft;
    const replacement = importedTarget({ key: 'imported:task-2:other-deck:1', taskId: 'task-2', deckId: 'other-deck' });
    await editor.save('course-1', replacement.pages, [frozenTarget, replacement]);
    expect(editor.error).toContain('不会自动改绑另一课件'); expect(editor.sourceTargetKey).toBe(original.key); expect(editor.draft).toBe(draft);
    await editor.save('course-1', original.pages, [frozenTarget, importedTarget({ available: false, unavailableReason: '来源文件读取失效' })]);
    expect(editor.error).toContain('来源文件读取失效'); expect(fetcher).not.toHaveBeenCalled();
    editor.selectSourceTarget(frozenTarget.key);
    expect(editor.draft).toBe(draft); expect(editor.draft?.sources).toEqual([importedSource]);
    await editor.save('course-1', twoPages, [frozenTarget, importedTarget()]);
    expect(editor.error).toContain('真实页和区块'); expect(fetcher).not.toHaveBeenCalled();
    expect(importedMarkup(editor)).toContain('该新增来源不属于当前所选课件；可删除');
  });

  it('keeps the explicit source target and draft across panel remounts without changing sources', () => {
    const { editor } = setup(), target = importedTarget(); editor.beginNew(target.key);
    editor.update({ name: '跨标签草稿', sources: [{ ...importedSource }] });
    const draft = editor.draft;
    const first = importedMarkup(editor), second = importedMarkup(editor);
    expect(first).toContain('跨标签草稿'); expect(second).toContain('跨标签草稿');
    expect(editor.draft).toBe(draft); expect(editor.sourceTargetKey).toBe(target.key);
    editor.selectSourceTarget(frozenTarget.key); editor.selectSourceTarget(target.key);
    expect(editor.draft).toBe(draft); expect(editor.draft?.sources).toEqual([importedSource]);
  });

  it('rejects wrong classroom/course/lesson/deck scopes before any write', async () => {
    const { editor, fetcher } = setup(), target = importedTarget(); editor.beginNew(target.key);
    editor.update({ name: '作用域保护', sources: [{ ...importedSource }] });
    for (const invalid of [
      importedTarget({ classroomId: 'class-b' }), importedTarget({ courseId: 'course-2' }), importedTarget({ lessonId: 'lesson-2' }),
      importedTarget({ pages: [{ ...importedPages[0], deck_id: 'other-deck' }] }), importedTarget({ taskId: undefined }),
    ]) {
      await editor.save('course-1', importedPages, [frozenTarget, invalid]);
      expect(editor.error).toMatch(/作用域|页清单无效|缺少已核对任务/);
    }
    expect(fetcher).not.toHaveBeenCalled(); expect(editor.retry).toBeNull();
    (editor as any).controller.getSnapshot().snapshot.lesson_id = 'lesson-2';
    await editor.save('course-1', importedPages, [frozenTarget, target]);
    expect(fetcher).not.toHaveBeenCalled(); expect(editor.current()).toBe(false);
  });

  it('continues identical original-write and read-only verification recovery after the import target disappears', async () => {
    const { editor, fetcher } = setup(), target = importedTarget(); editor.beginNew(target.key);
    editor.update({ name: '待核对导入术语', explanation: '解释', sources: [{ ...importedSource }] });
    fetcher.mockResolvedValueOnce(ok(course())).mockRejectedValueOnce(new TypeError('response lost'));
    await editor.save('course-1', importedPages, [frozenTarget, target]);
    const original = editor.retry!, draft = editor.draft;
    expect(editor.sourceTargetKey).toBe(target.key); expect(editor.needsVerification).toBe(false);
    const saved = { ...term(1), id: 'recovered-import', name: '待核对导入术语', english: '', code: '', aliases: [], explanation: '解释', sources: [{ ...importedSource }] };
    fetcher.mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(failure(503, 'INJECTED')).mockResolvedValueOnce(ok(saved));
    await editor.retryOriginal();
    expect(editor.needsVerification).toBe(true); expect(editor.draft).toBe(draft); expect(editor.retry).toBe(original);
    expect(fetcher.mock.calls[2][1].body).toBe(fetcher.mock.calls[1][1].body);
    expect(fetcher.mock.calls[2][1].headers).toEqual(fetcher.mock.calls[1][1].headers);
    await editor.retryOriginal();
    expect(fetcher.mock.calls[4][0]).toBe('http://persistent/api/terms/recovered-import?version=1');
    expect(editor.retry).toBeNull(); expect(editor.draft?.sources).toEqual([importedSource]);
    expect(fetcher.mock.calls.filter(call => call[1].method === 'POST')).toHaveLength(2);
  });
});

it('preserves a B-source draft if preparation changes during the course GET, and keeps A frozen sources usable', async () => {
  const { controller, fetcher, changed, onSaved } = setup();
  let targetLesson = 'lesson-b';
  const editor = new TermEditorSession(controller, changed, onSaved, () => targetLesson);
  const target = importedTarget({ key: 'lesson-b-task', lessonId: 'lesson-b',
    pages: importedPages.map(page => ({ ...page, lesson_id: 'lesson-b' })) });
  editor.beginNew(target.key);
  editor.update({ name: '跨课次术语', sources: [importedSource] });
  const draft = editor.draft;
  let releaseCourse!: (response: Response) => void;
  fetcher.mockReturnValueOnce(new Promise<Response>(resolve => { releaseCourse = resolve; }));
  const saving = editor.save('course-1', twoPages, () => [frozenTarget, target]);
  targetLesson = 'lesson-c';
  releaseCourse(ok(course()));
  await saving;
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(editor.retry).toBeNull();
  expect(editor.sourceTargetKey).toBe(target.key);
  expect(editor.draft).toBe(draft);
  expect(editor.error).toContain('课次作用域');

  const saved = { ...term(1), name: draft!.name, english: '', code: '', aliases: [], explanation: '', sources: [importedSource] };
  targetLesson = 'lesson-b';
  fetcher.mockResolvedValueOnce(ok(course())).mockResolvedValueOnce(ok(saved, 201)).mockResolvedValueOnce(ok(saved));
  await editor.save('course-1', twoPages, [frozenTarget, target]);
  expect(onSaved).toHaveBeenCalledWith(saved, expect.any(AbortSignal));
  expect(fetcher.mock.calls[2][0]).toBe('http://persistent/api/courses/course-1/terms');

  editor.beginNew(frozenTarget.key);
  editor.update({ name: '冻结来源', sources: [source] });
  const frozenSave = { ...saved, name: '冻结来源', sources: [source] };
  fetcher.mockResolvedValueOnce(ok(course())).mockResolvedValueOnce(ok(frozenSave, 201)).mockResolvedValueOnce(ok(frozenSave));
  await editor.save('course-1', twoPages, [frozenTarget, target]);
  expect(onSaved).toHaveBeenLastCalledWith(frozenSave, expect.any(AbortSignal));
});

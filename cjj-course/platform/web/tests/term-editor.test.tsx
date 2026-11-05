import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClassroomApi, type ClassroomController, type ClassroomView, type Course, type Page, type Snapshot, type Term } from '../src/shared';
import { draftOfTerm, TermEditorSession, validateTermDraft } from '../src/teacher/term-editor';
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
  const view = { generation: 1, connection: 'connected', snapshot: { status: 'live' } as Snapshot, error: null } as ClassroomView;
  const controller = { getSnapshot: () => view, api, classroomId: 'class-a' } as unknown as ClassroomController;
  const changed = vi.fn(), onSaved = vi.fn(async (_verified: Term, _signal: AbortSignal) => {});
  const editor = new TermEditorSession(controller, changed, onSaved);
  return { api, view, controller, changed, onSaved, editor, fetcher };
}
async function loaded(editor: TermEditorSession, fetcher: ReturnType<typeof vi.fn>, current = term()) {
  fetcher.mockResolvedValueOnce(ok(current)); await editor.editCurrent(current.id);
}
const workspaceMarkup = (editor: TermEditorSession) => renderToStaticMarkup(<TermEditorPanel editor={editor} terms={[term()]} status="当前 1 项" pages={twoPages} courseId="course-1" enabled={true} verified={{}} refresh={() => {}}/>);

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

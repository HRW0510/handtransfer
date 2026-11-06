import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ClassroomApi, type Page, type Term, type TermSource } from '../src/shared';
import { TermCoveragePanel } from '../src/teacher/TermCoveragePanel';
import { coverageScope, coverageStatus, TermCoverageSession, type TermCoverageTarget } from '../src/teacher/term-coverage';

const entity = { version: 1, created_at: '', updated_at: '' };
const scope = {
  classroomId: 'classroom', courseId: 'course', lessonId: 'prep-lesson', taskId: 'import',
  deckId: 'deck', deckVersion: 2, sourceFileId: 'file',
};
const page = (page_number: number, blocks: Record<string, string>): Page => ({
  ...entity, id: `page-${page_number}`, page_number, lesson_id: scope.lessonId, deck_id: scope.deckId,
  deck_version: scope.deckVersion, source_file_id: scope.sourceFileId,
  text: Object.values(blocks).join('\n') + ' 仅页级文本',
  regions: Object.entries(blocks).map(([id, text]) => ({ id, text, kind: id, bbox: [0, 0, 1, 1] })),
});
const target: TermCoverageTarget = { ...scope, pages: [
  page(1, { title: '应用程序接口（aPi）和数据库；API、aPi', code: 'myAPI API_2 XAPI API2 C++17 C++、éAPI、API接口' }),
  page(2, { title: '数据库与队列；HTTP 请求；未知术语', notes: '边缘运行 / EDGE Runtime / edge runtime' }),
  page(3, { empty: '  ' }),
] };
const source = (pageNumber: number, region_id: string, quote: string): TermSource => ({
  ppt_page_id: `page-${pageNumber}`, deck_version: scope.deckVersion, region_id, quote,
});
const confirmedSign = { status: 'available', review: 'confirmed', resource_id: 'sign', resource_version: 1 } as const;
const term = (name: string, patch: Partial<Term> = {}): Term => ({
  ...entity, id: name, course_id: scope.courseId, name, english: '', code: '', aliases: [], explanation: '已审核的解释',
  sources: [], explanation_review: 'confirmed', inclusion: 'included', created_by: 'owner',
  reviewed_by: 'owner', reviewed_at: '', merged_into_id: null,
  sign_resource: { status: 'missing', review: 'pending', resource_id: null, resource_version: null }, ...patch,
});

function setup(currentTarget = target, mode: 'mock' | 'persistent-development' = 'persistent-development') {
  const fetcher = vi.fn<typeof fetch>();
  const api = new ClassroomApi('teacher-demo', '/api', fetcher, mode, scope.classroomId);
  const notify = vi.fn();
  const session = new TermCoverageSession(currentTarget, api, notify);
  const load = async (...items: Term[]) => {
    fetcher.mockResolvedValueOnce(Response.json({ items, next_cursor: null }));
    await session.check();
  };
  return { api, fetcher, notify, session, load };
}

it('matches the current course versions by literal name, English, code and alias with exact page and block evidence', async () => {
  const { session, load } = setup();
  const api = term('应用程序接口', { version: 2, english: 'API', aliases: ['API', '应用程序接口', ''] });
  await load(api, { ...api, version: 1, aliases: ['未知术语'] }, term('数据存储', { aliases: ['数据库'] }),
    term('编程语言', { code: 'C++' }), term('网络协议', { english: 'HTTP' }), term('仅页级文本'), term('aPiAPI'));

  const hits = session.candidates!;
  expect(hits.map(item => [item.name, item.term?.version])).toEqual([
    ['应用程序接口', 2], ['数据存储', 1], ['编程语言', 1], ['网络协议', 1],
  ]);
  expect(hits.map(item => item.evidence.map(hit => [hit.pageNumber, hit.region_id, hit.regionKind, hit.quote]))).toEqual([
    [[1, 'title', 'title', '应用程序接口'], [1, 'title', 'title', 'aPi'], [1, 'title', 'title', 'API'], [1, 'code', 'code', 'API']],
    [[1, 'title', 'title', '数据库'], [2, 'title', 'title', '数据库']],
    [[1, 'code', 'code', 'C++']],
    [[2, 'title', 'title', 'HTTP']],
  ]);
  for (const hit of hits.flatMap(item => item.evidence)) {
    expect(hit).toMatchObject({ automatic: true, manual: false, ppt_page_id: `page-${hit.pageNumber}`, deck_version: 2 });
  }
});

it('deduplicates exact evidence while preserving manual misses and grouping spelling variants', async () => {
  const { session, load, fetcher } = setup();
  expect(session.mark('page-2', 'title', '未知术语')).toContain('请先完成');
  await load(term('数据库'));
  expect(session.mark('page-1', 'title', '未知术语')).toContain('所选区块原文');
  expect(session.mark('page-2', 'notes', '未知术语')).toContain('所选区块原文');
  expect(session.mark('page-2', 'title', ' ')).toContain('所选区块原文');
  expect(session.mark('page-1', 'title', '数据库')).toBe('');
  expect(session.mark('page-2', 'title', '未知术语')).toBe('');
  expect(session.mark('page-2', 'title', '未知术语')).toBe('');
  session.mark('page-2', 'notes', 'EDGE Runtime');
  session.mark('page-2', 'notes', 'edge runtime');
  expect(session.candidates?.map(item => [item.name, item.evidence.length])).toEqual([
    ['数据库', 2], ['未知术语', 1], ['EDGE Runtime', 2],
  ]);
  expect(session.candidates?.[0].evidence[0]).toMatchObject({ automatic: true, manual: true });
  expect(session.candidates?.[1].evidence[0]).toMatchObject({ ...source(2, 'title', '未知术语'), automatic: false, manual: true });
  expect(coverageStatus(session.candidates?.[1].term, target)).toEqual({
    inclusion: '词库未收录', explanation: '解释待确认', sign: '暂无已确认手语资源', selectionReason: '课程中无对应术语版本',
  });
  session.removeMark(source(1, 'title', '数据库'));
  session.removeMark(source(2, 'title', '未知术语'));
  expect(session.candidates?.[0].evidence[0]).toMatchObject({ automatic: true, manual: false });
  expect(session.candidates?.some(item => item.name === '未知术语')).toBe(false);
  expect(fetcher.mock.calls).toHaveLength(1);
});

it('reclassifies manual marks after refreshing course terms', async () => {
  const { session, load } = setup();
  await load();
  expect(session.candidates).toEqual([]);
  session.mark('page-2', 'title', '未知术语');
  const added = term('新术语', { aliases: ['未知术语'], inclusion: 'candidate', explanation_review: 'pending' });
  await load(added);
  expect(session.candidates).toMatchObject([{ term: added, evidence: [{ quote: '未知术语', automatic: true, manual: true }] }]);
});

it('keeps raw line endings when a textarea supplies a normalized selection', async () => {
  const { session, load } = setup({ ...target, pages: [page(1, { title: '标题\r\n两行\r\n引文\r结尾' })] });
  await load();
  expect(session.mark('page-1', 'title', '两行\n引文\n结尾')).toBe('');
  expect(session.candidates?.[0].evidence[0].quote).toBe('两行\r\n引文\r结尾');
});

it('reports inclusion, explanation, confirmed sign resources and current-deck selection independently', () => {
  const name = '数据库';
  const ready = term(name, { sources: [source(2, 'title', name)] });
  expect(coverageStatus(ready, target)).toEqual({
    inclusion: '词库已收录', explanation: '解释已确认', sign: '暂无已确认手语资源', selectionReason: '',
  });
  const confirmed = { ...ready, sign_resource: confirmedSign };
  expect(coverageStatus(confirmed, target)).toMatchObject({ sign: '手语资源已确认', selectionReason: '' });
  expect(coverageStatus({ ...confirmed, explanation_review: 'pending' }, target)).toMatchObject({
    explanation: '解释待确认', sign: '手语资源已确认', selectionReason: '专业解释待审核',
  });
  expect(coverageStatus({ ...confirmed, explanation_review: 'rejected', inclusion: 'ignored' }, target)).toMatchObject({
    inclusion: '词库未收录', explanation: '解释已拒绝', sign: '手语资源已确认', selectionReason: '未收录',
  });
  expect(coverageStatus({ ...confirmed, sources: [] }, target)).toMatchObject({ selectionReason: '缺少真实来源' });
  for (const old of [
    { ...source(2, 'title', name), deck_version: 1 }, source(2, 'notes', name),
    source(2, 'title', '不在原文中'), source(4, 'title', name),
  ]) {
    expect(coverageStatus({ ...confirmed, sources: [...ready.sources, old] }, target)).toMatchObject({
      sign: '手语资源已确认', selectionReason: '来源与本次课件的页、版本、区块或原文不匹配',
    });
  }
  expect(coverageStatus({ ...confirmed, sign_resource: { ...confirmedSign, review: 'pending' } }, target).sign)
    .toBe('暂无已确认手语资源');
});

it('retries a failed course read with GET and rejects an unrelated term list without reusing old results', async () => {
  const { session, fetcher, load } = setup();
  await load(term('数据库'));
  fetcher.mockRejectedValueOnce(new TypeError('暂时不可用'));
  await session.check();
  expect(session.error).toBe('术语覆盖读取失败：网络请求失败，可重试读取');
  expect(session.busy).toBe(false);
  expect(session.candidates).toBeNull();
  await load(term('数据库', { course_id: 'another-course' }));
  expect(session.error).toContain('归属或版本无效');
  expect(session.candidates).toBeNull();
  await load(term('数据库'));
  expect(session.error).toBe('');
  expect(session.candidates?.map(item => item.name)).toEqual(['数据库']);
  expect(fetcher.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual(
    Array.from({ length: 4 }, () => ['/api/courses/course/terms?limit=100', 'GET']),
  );
});

it('includes later pages of the current course glossary', async () => {
  const { session, fetcher } = setup();
  fetcher.mockResolvedValueOnce(Response.json({ items: [term('数据库')], next_cursor: 'next' }))
    .mockResolvedValueOnce(Response.json({ items: [term('队列')], next_cursor: null }));
  await session.check();
  expect(session.candidates?.map(item => item.name)).toEqual(['数据库', '队列']);
  expect(fetcher.mock.calls[1][0]).toBe('/api/courses/course/terms?limit=100&cursor=next');
});

it.each(['courseId', 'lessonId', 'deckId', 'deckVersion', 'taskId', 'sourceFileId', 'classroomId'] as const)(
  'separates panel scopes when %s changes',
  field => expect(coverageScope({ ...target, [field]: field === 'deckVersion' ? 3 : 'other' })).not.toBe(coverageScope(target)),
);

it('aborts an invalidated read and ignores its delayed response after switching scope', async () => {
  const old = setup();
  let release!: (value: Response) => void;
  old.fetcher.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = old.session.check();
  expect(old.session.busy).toBe(true);
  await old.session.check();
  expect(old.fetcher.mock.calls).toHaveLength(1);
  const signal = old.fetcher.mock.calls[0][1]?.signal;
  old.session.dispose();
  expect(signal?.aborted).toBe(true);
  const newTarget = { ...target, deckVersion: 3, pages: target.pages.map(page => ({ ...page, deck_version: 3 })) };
  const current = setup(newTarget);
  await current.load(term('队列'));
  release(Response.json({ items: [term('数据库')], next_cursor: null }));
  await pending;
  expect(old.notify.mock.calls).toHaveLength(1);
  expect(old.session.candidates).toBeNull();
  expect(current.session.candidates?.map(item => item.name)).toEqual(['队列']);
});

it('handles blank pages and rejects a page from an unverified deck before reading terms', async () => {
  const blank = setup({ ...target, pages: [target.pages[2]] });
  await blank.load(term('数据库'));
  expect(blank.session.candidates).toEqual([]);
  const mismatched = setup({ ...target, deckVersion: 8 });
  await mismatched.session.check();
  expect(mismatched.fetcher).not.toHaveBeenCalled();
  expect(mismatched.session.error).toContain('课件页与备课目标不匹配');
});

it('renders the matching boundary and the read-only workflow, gated on verified persistent teacher scope', async () => {
  const mock = setup(target, 'mock');
  const persistent = setup();
  const render = (api = persistent.api, currentTarget: TermCoverageTarget | null = target) =>
    renderToStaticMarkup(<TermCoveragePanel api={api} target={currentTarget}/>);
  expect(render()).toContain('检查术语覆盖</button>');
  expect(render()).toContain('名称、英文、代码和别名');
  expect(render()).toContain('伙伴的实际识别覆盖待接入');
  expect(render()).toContain('录入、收录和确认解释请使用「课程术语」');
  expect(render(persistent.api, null)).toContain('请先解析课件并核对来源与页清单');
  expect(render(mock.api)).not.toContain('检查术语覆盖</button>');
  await mock.session.check();
  expect(mock.fetcher).not.toHaveBeenCalled();
});

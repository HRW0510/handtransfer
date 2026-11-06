import { expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClassroomApi, type Classroom, type ClassroomController, type ClassroomView, type ClientMode, type Course, type Lesson, type Page, type Snapshot, type Term, type TermPack } from '../src/shared';
import { ClassroomCreateSession } from '../src/teacher/classroom-create';
import { ClassroomCreatePanel } from '../src/teacher/ClassroomCreatePanel';
import { PptxImportSession } from '../src/teacher/pptx-import';
import { PreparationSession } from '../src/teacher/preparation';

const id = '4c39da91-67d0-4c18-844b-8357efd9f443';
const stamp = '2026-11-06T01:00:00Z';
const entity = { version: 1, created_at: stamp, updated_at: stamp };
const lesson: Lesson = { ...entity, id: 'lesson', course_id: 'course', version: 8, title: '课次', planned_minutes: 45 };
const course: Course = { ...entity, id: 'course', owner_teacher_id: 'teacher-010c', title: '课程' };
const pages: Page[] = [1, 2].map(page_number => ({
  ...entity, id: `import-${page_number}`, page_number, lesson_id: lesson.id,
  deck_id: 'imported', deck_version: 3, source_file_id: 'file', text: '中文',
  regions: [{ id: 'region', kind: 'text', text: '中文引文', bbox: [0, 0, 1, 1] }],
}));
const room: Classroom = {
  ...entity, id, version: 0, teacher_id: 'teacher-010c', lesson_id: lesson.id, status: 'not_started',
  current_ppt_page_id: pages[1].id, term_pack_id: 'pack', deck_id: 'imported', deck_version: 3,
  started_at: null, ended_at: null, active_quiz_id: null, active_quiz_version: null, active_publication_id: null,
};
const snapshot: Snapshot = {
  ...room, classroom_id: id, course_id: course.id, last_seq: 0, server_time: stamp,
  active_quiz: null, captions: [], term_usage: [],
};
const deck = { deck_id: room.deck_id, deck_version: room.deck_version, items: pages, next_cursor: null };
const pack = { ...entity, id: 'pack', classroom_id: id, lesson_id: lesson.id, frozen_at: stamp, entries: [] };
const response = (value: unknown, status = 200) => Response.json(value, { status });
const failure = (status: number, code: string) => response({ error: { code, message: code, request_id: 'r', details: {} } }, status);
const term: Term = {
  ...entity, id: 'term-z', version: 3, course_id: course.id, name: '术语甲', english: '', code: '', aliases: [],
  explanation: '已核对解释', inclusion: 'included', explanation_review: 'confirmed',
  sign_resource: { status: 'missing', resource_id: null, resource_version: null, review: 'pending' },
  sources: pages.map(page => ({ ppt_page_id: page.id, deck_version: page.deck_version, region_id: 'region', quote: '引文' })),
  created_by: 'teacher-010c', reviewed_by: 'teacher-010c', reviewed_at: stamp, merged_into_id: null,
};
const entry = (selected: Term): TermPack['entries'][number] => ({
  term_id: selected.id, term_version: selected.version, explanation: selected.explanation, explanation_review: selected.explanation_review,
  sign_resource: selected.sign_resource, sources: [...selected.sources].reverse(),
});
const termSnapshot = { ...snapshot, term_usage: [{ term_id: term.id, state: 'unseen' }] };
const termPack = { ...pack, entries: [entry(term)] };

function setup(mode: ClientMode = 'persistent-development', user: 'teacher-demo' | 'student-demo' = 'teacher-demo') {
  const fetcher = vi.fn<typeof fetch>();
  const api = new ClassroomApi(user, '/api', fetcher, mode, 'source');
  const view: ClassroomView = {
    generation: 1, connection: 'connected', snapshot: { ...snapshot, classroom_id: 'source', current_ppt_page_id: 'old-page' },
  } as ClassroomView;
  const scope = { classroomId: 'source', api, getSnapshot: () => view };
  const controller = scope as unknown as ClassroomController;
  const notify = vi.fn(), imported = new PptxImportSession(controller, vi.fn());
  imported.task = { ...entity, id: 'task', lesson_id: lesson.id, file_id: 'file', status: 'ready', deck_id: deck.deck_id,
    deck_version: deck.deck_version, ppt_page_ids: pages.map(page => page.id), error_code: null };
  imported.source = { ...entity, id: 'file', lesson_id: lesson.id, filename: 'sample.pptx', media_type: 'application/zip', size_bytes: 1, sha256: 'a'.repeat(64) };
  imported.pages = pages;
  const session = new ClassroomCreateSession(controller, notify);
  const select = () => { session.selectPage(pages, pages[1].id); session.confirmSelection(pages, true); };
  const posts = () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
  const verify = (frozenDeck: unknown = deck, frozenPack: unknown = pack, readSnapshot: unknown = snapshot) =>
    fetcher.mockResolvedValueOnce(response(readSnapshot)).mockResolvedValueOnce(response(frozenDeck)).mockResolvedValueOnce(response(frozenPack));
  const load = async (...items: Term[]) => {
    fetcher.mockResolvedValueOnce(response({ items, next_cursor: null }));
    await session.loadTerms(course, imported);
  };
  const chooseTerms = (...selected: Term[]) => {
    session.selectPage(pages, pages[1].id);
    selected.forEach(term => session.selectTerm(pages, term.id, term.version, true));
    session.confirmSelection(pages, true);
  };
  return { session, imported, fetcher, view, scope, notify, select, posts, verify, load, chooseTerms };
}

it('gates creation on persistent teacher, course owner, sync and verified ready import', async () => {
  for (const state of [setup('mock'), setup('persistent-development', 'student-demo')]) {
    state.select(); await state.session.create(course, state.imported);
    expect(state.fetcher).not.toHaveBeenCalled();
  }
  const { session, imported, fetcher, view, select } = setup();
  select();
  await session.create({ ...course, owner_teacher_id: 'another' }, imported);
  view.connection = 'recovering'; await session.create(course, imported);
  view.connection = 'connected';
  imported.task = { ...imported.task!, status: 'processing' }; await session.create(course, imported);
  imported.task.status = 'ready';
  imported.readNeeded = true; await session.create(course, imported);
  imported.readNeeded = false;
  imported.pages = null; await session.create(course, imported);
  expect(fetcher).not.toHaveBeenCalled();
});

function setupPreparation() {
  const state = setup();
  const sourceLesson = { ...lesson, id: 'source-lesson', version: 2 };
  state.view.snapshot = { ...state.view.snapshot!, lesson_id: sourceLesson.id };
  const session = new PreparationSession(state.scope as unknown as ClassroomController, vi.fn());
  const listed = [sourceLesson, lesson];
  const select = (target: Lesson, confirm = () => true, termPending = () => false) =>
    session.select(target.id, listed, course, termPending, confirm);
  return { ...state, session, sourceLesson, listed, select };
}

it.each([{ id: 'wrong-id' }, { course_id: 'foreign-course' }, { version: 0 }])(
  'defaults to the source and rejects an invalid target GET (%j)', async patch => {
    const { session, sourceLesson, fetcher, select } = setupPreparation();
    expect(session.lessonId).toBe(sourceLesson.id);
    fetcher.mockResolvedValueOnce(response({ ...lesson, ...patch }));
    await select(lesson);
    expect(session.lessonId).toBe(sourceLesson.id);
    expect(session.error).toContain('备课目标未切换');
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/lessons/lesson']);
  },
);

it('rejects unlisted and cross-course rows before reading a target', async () => {
  const { session, listed, sourceLesson, fetcher, select } = setupPreparation();
  await select({ ...lesson, id: 'unlisted' });
  expect(session.error).toContain('课次列表');
  listed[1] = { ...lesson, course_id: 'foreign-course' };
  await select(lesson);
  expect(session.error).toContain('课程归属');
  expect(session.lessonId).toBe(sourceLesson.id);
  expect(fetcher).not.toHaveBeenCalled();
});

it('requires discard consent and isolates stale target and task reads', async () => {
  const { session, sourceLesson, listed, fetcher, select } = setupPreparation();
  const file = new File(['pptx'], 'unsubmitted.pptx');
  session.imported.selectFile(file);
  session.creation.selectPage(pages.map(page => ({ ...page, lesson_id: sourceLesson.id })), pages[0].id);
  fetcher.mockResolvedValueOnce(response(lesson));
  const decline = vi.fn(() => false);
  await select(lesson, decline);
  expect(decline).toHaveBeenCalledOnce();
  expect(session.imported.file).toBe(file);
  expect(session.creation.hasUnsubmittedSelection).toBe(true);

  const other = { ...lesson, id: 'third-lesson' };
  listed.push(other);
  let resolveTask!: (response: Response) => void, resolveLesson!: (response: Response) => void;
  const slowTask = new Promise<Response>(resolve => { resolveTask = resolve; });
  const slowLesson = new Promise<Response>(resolve => { resolveLesson = resolve; });
  const previousImport = session.imported;
  fetcher.mockReturnValueOnce(slowTask).mockReturnValueOnce(slowLesson).mockResolvedValueOnce(response(lesson));
  const restoring = previousImport.restore('slow-task');
  const selecting = select(other);
  await select(lesson);
  resolveLesson(response(other));
  resolveTask(response({ ...entity, id: 'slow-task', lesson_id: sourceLesson.id, file_id: 'old-file', status: 'failed',
    deck_id: null, deck_version: null, ppt_page_ids: [], error_code: 'INVALID_ZIP' }));
  await Promise.all([restoring, selecting]);
  expect(session.lessonId).toBe(lesson.id);
  expect(session.imported).not.toBe(previousImport);
  expect(session.imported.file).toBeNull();
  expect(session.imported.task).toBeNull();
  expect(session.creation.hasUnsubmittedSelection).toBe(false);
  expect(previousImport.task).toBeNull();
});

it('blocks switching through an unknown upload, replays its exact B request and recovers a trusted task with GET only', async () => {
  const { session, sourceLesson, fetcher, select, posts, imported: readyFixture } = setupPreparation();
  fetcher.mockResolvedValueOnce(response(lesson));
  await select(lesson);
  const { imported } = session;
  fetcher.mockResolvedValueOnce(response({ ...readyFixture.task!, id: 'wrong-task', lesson_id: sourceLesson.id }));
  await imported.restore('wrong-task');
  expect(imported.task).toBeNull();
  expect(imported.error).toContain('课次归属');
  expect(session.locked).toBe(false);
  imported.selectFile(new File(['pptx'], 'target.pptx'));
  fetcher.mockResolvedValueOnce(response({ ...lesson, course_id: 'foreign' }));
  await imported.upload();
  expect(posts()).toHaveLength(0);
  fetcher.mockResolvedValueOnce(response(lesson)).mockRejectedValueOnce(new TypeError('lost'));
  await imported.upload();
  await select(sourceLesson);
  expect(session.lessonId).toBe(lesson.id);
  expect(session.locked).toBe(true);
  const request = imported.pendingUpload;
  expect(request).toMatchObject({ lessonId: lesson.id, path: '/lessons/lesson/ppt-imports', classroomId: 'source', ifMatch: '"8"' });
  const queued = { ...readyFixture.task!, status: 'queued', ppt_page_ids: [] };
  fetcher.mockResolvedValueOnce(response(queued, 202)).mockResolvedValueOnce(failure(503, 'READ_FAILED'));
  await imported.retryOriginalUpload();
  expect(imported.pendingUpload).toBeNull();
  expect(posts()).toHaveLength(2);
  expect(posts()[1][0]).toBe(posts()[0][0]);
  expect(posts()[1][1]?.headers).toEqual(posts()[0][1]?.headers);
  for (const [, init] of posts()) {
    const posted = (init?.body as FormData).get('file') as File;
    expect(posted.name).toBe(request?.fileName);
    expect(await posted.text()).toBe('pptx');
  }
  await select(sourceLesson);
  expect(session.lessonId).toBe(lesson.id);
  expect(session.locked).toBe(true);
  const ready = { ...readyFixture.task!, version: queued.version + 1 };
  fetcher.mockResolvedValueOnce(response(ready)).mockResolvedValueOnce(response(readyFixture.source))
    .mockResolvedValueOnce(response({ items: pages, next_cursor: null }));
  await imported.refresh();
  expect(session.locked).toBe(false);
  expect(posts()).toHaveLength(2);
  expect(imported.verifiedSource?.lessonId).toBe(lesson.id);
  expect(fetcher.mock.calls.at(-1)?.[0]).toContain('/api/lessons/lesson/ppt-pages?deck_id=imported&deck_version=3');
});

it('pins cross-lesson creation until the original write and exact frozen source are verified', async () => {
  const { session, sourceLesson, fetcher, select, posts, imported: fixture, verify, view } = setupPreparation();
  fetcher.mockResolvedValueOnce(response(lesson));
  await select(lesson);
  const { creation, imported } = session;
  Object.assign(imported, { pages, source: fixture.source, task: fixture.task });
  creation.selectPage(pages, pages[1].id);
  creation.confirmSelection(pages, true);
  fetcher.mockResolvedValueOnce(response(lesson)).mockRejectedValueOnce(new TypeError('lost'));
  await creation.create(course, imported);
  expect(session.locked).toBe(true);
  await select(sourceLesson);
  expect(session.lessonId).toBe(lesson.id);
  fetcher.mockResolvedValueOnce(response(room, 201));
  verify({ ...deck, items: pages.map(page => ({ ...page, source_file_id: 'wrong' })) });
  await creation.replay();
  expect(posts()).toHaveLength(2);
  const [firstPath, firstRequest] = posts()[0], [replayPath, replayRequest] = posts()[1];
  expect(replayPath).toBe(firstPath);
  expect(replayRequest).toMatchObject({ method: 'POST', body: firstRequest?.body, headers: firstRequest?.headers });
  expect(session.locked).toBe(true);
  expect(creation.replayNeeded).toBe(false);
  await select(sourceLesson);
  expect(session.lessonId).toBe(lesson.id);
  verify();
  await creation.retryVerification();
  expect(session.locked).toBe(false);
  expect(creation.verified).toBe(true);
  expect(view.snapshot?.lesson_id).toBe(sourceLesson.id);
  expect(posts()).toHaveLength(2);
});

it('requires explicit real initial page and empty pack, posts only five fields with fresh lesson CAS', async () => {
  const { session, imported, fetcher, posts, verify } = setup();
  session.selectPage(pages, 'old-page'); session.confirmSelection(pages, true);
  await session.create(course, imported);
  session.selectPage(pages, pages[1].id); await session.create(course, imported);
  expect(fetcher).not.toHaveBeenCalled();
  session.confirmSelection(pages, true);
  fetcher.mockResolvedValueOnce(response(lesson)).mockResolvedValueOnce(response(room, 201)); verify();
  await session.create(course, imported);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/lessons/lesson', '/api/lessons/lesson/classrooms',
    `/api/classrooms/${id}/snapshot`, `/api/classrooms/${id}/deck`, `/api/classrooms/${id}/term-pack`,
  ]);
  const [, init] = posts()[0];
  expect(init?.headers).toMatchObject({ 'If-Match': '"8"', 'X-Development-User': 'teacher-010c', 'X-CSRF-Token': 'development-placeholder' });
  expect(JSON.parse(String(init?.body))).toEqual({ teacher_id: 'teacher-010c', ppt_page_id: pages[1].id, deck_id: 'imported', deck_version: 3, term_refs: [] });
  expect(session.verified).toBe(true);
  expect(session.choice(pages)).toBeNull();
});

it.each([{ id: 'different' }, { course_id: 'different' }, { version: 0 }])('checks the latest lesson before sending any POST (%j)', async patch => {
  const { session, imported, fetcher, select, posts } = setup();
  select(); fetcher.mockResolvedValueOnce(response({ ...lesson, ...patch }));
  await session.create(course, imported);
  expect(posts()).toHaveLength(0);
  expect(session.error).toContain('创建准备失败');
});

it('keeps the original write across panel remounts and treats replay rejection as unresolved', async () => {
  const { session, imported, fetcher, select, posts, verify } = setup();
  select(); fetcher.mockResolvedValueOnce(response(lesson)).mockRejectedValueOnce(new TypeError('lost'));
  await session.create(course, imported);
  const renderPanel = () => renderToStaticMarkup(<ClassroomCreatePanel session={session} imported={imported} course={course} lesson={lesson} enabled/>);
  expect(renderPanel()).toContain('使用原请求与幂等键重试创建');
  session.selectPage(pages, pages[0].id); session.confirmSelection(pages, false);
  await session.create(course, imported);
  expect(session.choice(pages)).toMatchObject({ pageId: pages[1].id, confirmed: true });
  expect(posts()).toHaveLength(1);
  fetcher.mockResolvedValueOnce(failure(403, 'FORBIDDEN'));
  await session.replay();
  expect(renderPanel()).toContain('使用原请求与幂等键重试创建');
  fetcher.mockResolvedValueOnce(response(room, 201)); verify();
  await session.replay();
  expect(posts()).toHaveLength(3);
  const write = ([url, init]: typeof fetcher.mock.calls[number]) => ({ url, body: init?.body, headers: init?.headers });
  expect(posts().map(write)).toEqual([write(posts()[0]), write(posts()[0]), write(posts()[0])]);
  expect(session.verified).toBe(true);
});

it('keeps a known UUID through repeated failed or mismatched reads and retries only those GETs', async () => {
  const { session, imported, fetcher, select, posts, verify } = setup();
  select(); fetcher.mockResolvedValueOnce(response(lesson)).mockResolvedValueOnce(response(room, 201))
    .mockResolvedValueOnce(response(snapshot)).mockResolvedValueOnce(failure(503, 'READ_FAILED')).mockResolvedValueOnce(response(pack));
  await session.create(course, imported);
  expect(session.classroom?.id).toBe(id);
  for (const [readDeck, readPack, readSnapshot] of [
    [{ ...deck, items: [...pages].reverse() }, pack, snapshot],
    [deck, { ...pack, entries: [{}] }, snapshot],
    [deck, pack, { ...snapshot, version: 1, last_seq: 1 }],
  ]) {
    verify(readDeck, readPack, readSnapshot); await session.retryVerification();
    expect(session.classroom?.id).toBe(id); expect(session.locked).toBe(true); expect(session.replayNeeded).toBe(false);
    await session.create(course, imported); await session.replay();
  }
  verify(); await session.retryVerification();
  expect(session.verified).toBe(true); expect(posts()).toHaveLength(1);
  expect(fetcher.mock.calls.slice(2).map(([url]) => url)).toEqual(Array.from({ length: 5 }, () => [
    `/api/classrooms/${id}/snapshot`, `/api/classrooms/${id}/deck`, `/api/classrooms/${id}/term-pack`,
  ]).flat());
});

it('shows actual 409 lesson version, keeps selection and requires a fresh explicit request', async () => {
  const { session, imported, fetcher, select, posts, verify } = setup();
  select(); fetcher.mockResolvedValueOnce(response(lesson)).mockResolvedValueOnce(failure(409, 'VERSION_CONFLICT'))
    .mockResolvedValueOnce(response({ ...lesson, version: 9 }));
  await session.create(course, imported); await session.replay();
  expect(session.latestLesson?.version).toBe(9);
  expect(session.choice(pages)).toMatchObject({ pageId: pages[1].id, confirmed: true });
  expect(posts()).toHaveLength(1);
  fetcher.mockResolvedValueOnce(response({ ...lesson, version: 10 })).mockResolvedValueOnce(response(room, 201)); verify();
  await session.create(course, imported);
  const headers = posts().map(([, init]) => new Headers(init?.headers));
  expect(headers.map(value => value.get('If-Match'))).toEqual(['"8"', '"10"']);
  expect(headers[0].get('Idempotency-Key')).not.toBe(headers[1].get('Idempotency-Key'));
});

it.each(['classroom', 'lesson', 'identity'])('aborts and ignores an in-flight receipt after %s switch', async kind => {
  const { session, imported, fetcher, view, scope, notify, select } = setup();
  let finish: (value: Response) => void = () => {};
  let signal: AbortSignal | null | undefined;
  select(); fetcher.mockResolvedValueOnce(response(lesson)).mockImplementationOnce((_, init) => {
    signal = init?.signal;
    return new Promise(resolve => { finish = resolve; });
  });
  const operation = session.create(course, imported);
  await vi.waitFor(() => expect(signal).toBeDefined());
  if (kind === 'classroom') scope.classroomId = 'elsewhere';
  if (kind === 'lesson') view.snapshot = { ...snapshot, lesson_id: 'other' };
  if (kind === 'identity') scope.api = new ClassroomApi('student-demo', '/api', fetcher, 'persistent-development', 'source');
  session.dispose();
  const notifications = notify.mock.calls.length;
  finish(response(room, 201)); await operation; await session.replay();
  expect(signal?.aborted).toBe(true); expect(session.classroom).toBeUndefined();
  expect(notify).toHaveBeenCalledTimes(notifications); expect(fetcher).toHaveBeenCalledTimes(2);
});

it('manually paginates and deduplicates; only reviewed terms with all sources in this deck can be chosen', async () => {
  const { session, imported, fetcher } = setup();
  const source = term.sources[0];
  const old = { ...source, ppt_page_id: 'other-deck-page-1' }; // Same page number, deck version, region and quote.
  const invalid: Partial<Term>[] = [
    { inclusion: 'candidate' }, { explanation_review: 'pending' }, { explanation_review: 'rejected' },
    { sources: [] }, { sources: [old] }, { sources: [source, old] },
    { sources: [{ ...source, deck_version: 2 }] }, { sources: [{ ...source, region_id: 'unknown' }] },
    { sources: [{ ...source, quote: '不在原文' }] }, { sources: [{ ...source, quote: '  ' }] },
  ];
  const others = invalid.map((patch, index) => ({ ...term, ...patch, id: `invalid-${index}` }));
  expect(session.termOptions(pages)).toBeNull();
  fetcher.mockResolvedValueOnce(failure(503, 'LIST_UNAVAILABLE'));
  await session.loadTerms(course, imported);
  expect(session.termListError).toContain('LIST_UNAVAILABLE');
  fetcher.mockResolvedValueOnce(response({ items: [{ ...term, version: 2 }, ...others], next_cursor: 'next' }))
    .mockResolvedValueOnce(response({ items: [term, term], next_cursor: null }));
  await session.loadTerms(course, imported);
  expect(session.termListError).toBe('');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/courses/course/terms?limit=100', '/api/courses/course/terms?limit=100', '/api/courses/course/terms?limit=100&cursor=next',
  ]);
  expect(session.termOptions(pages)?.filter(option => !option.reason).map(option => option.term)).toEqual([term]);
  expect(session.choice(pages)).toBeNull();
  others.forEach(item => session.selectTerm(pages, item.id, item.version, true));
  session.selectTerm(pages, term.id, 2, true);
  expect(session.choice(pages)).toBeNull();
});

it('retains a selected version on refresh and invalidates confirmation on explicit replacement, page change and removal', async () => {
  const { session, imported, load, chooseTerms } = setup();
  await load(term);
  chooseTerms(term);
  const latest = { ...term, version: 4, explanation: '新解释' };
  await load(latest);
  expect(session.choice(pages)).toMatchObject({ confirmed: true, terms: [term] });
  const panel = renderToStaticMarkup(<ClassroomCreatePanel session={session} imported={imported} course={course} enabled/>);
  expect(panel).toContain('列表版本为 v4，仍保留已选 v3');
  session.selectTerm(pages, latest.id, latest.version, true);
  expect(session.choice(pages)).toMatchObject({ confirmed: false, terms: [latest] });
  session.confirmSelection(pages, true);
  session.selectPage(pages, pages[0].id);
  expect(session.choice(pages)).toMatchObject({ confirmed: false, terms: [latest], pageId: pages[0].id });
  session.confirmSelection(pages, true);
  session.selectTerm(pages, latest.id, latest.version, false);
  expect(session.choice(pages)).toMatchObject({ confirmed: false, terms: [] });
});

it('preflights exact selected versions after a list update and accepts reordered frozen entries, fields and sources', async () => {
  const { session, imported, fetcher, load, chooseTerms, posts, verify } = setup();
  const other = { ...term, id: 'term-a', version: 5, name: '术语乙' };
  await load(term, other);
  chooseTerms(term, other);
  await load({ ...term, version: 4 }, other);
  fetcher.mockResolvedValueOnce(response(term)).mockResolvedValueOnce(response(other))
    .mockResolvedValueOnce(response(lesson)).mockResolvedValueOnce(response(room, 201));
  const { sources, ...termFields } = entry(term);
  verify(deck, { ...pack, entries: [entry(other), { sources, ...termFields }] },
    { ...termSnapshot, term_usage: [{ term_id: other.id, state: 'unseen' }, ...termSnapshot.term_usage] });
  await session.create(course, imported);
  expect(fetcher.mock.calls.slice(2, 6).map(([url]) => url)).toEqual([
    '/api/terms/term-z?version=3', '/api/terms/term-a?version=5', '/api/lessons/lesson', '/api/lessons/lesson/classrooms',
  ]);
  expect(JSON.parse(String(posts()[0][1]?.body)).term_refs).toEqual([
    { term_id: term.id, term_version: 3 }, { term_id: other.id, term_version: 5 },
  ]);
  expect(session.verified).toBe(true);
  expect(session.frozenTerms).toEqual([term, other]);
});

it('blocks wrong-version exact reads and invalidated import targets; preserves selection for explicit retry', async () => {
  const { session, imported, fetcher, load, chooseTerms, posts, verify } = setup();
  await load(term); chooseTerms(term);
  fetcher.mockResolvedValueOnce(response({ ...term, version: 4 }));
  await session.create(course, imported);
  expect(session.error).toContain('与原选择不匹配');
  let release!: (response: Response) => void;
  fetcher.mockResolvedValueOnce(response(term)).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const preparing = session.create(course, imported);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  imported.pages = null;
  release(response(lesson)); await preparing;
  expect(session.error).toContain('导入课件或术语选择已变化');
  expect(posts()).toHaveLength(0);
  imported.pages = [...pages];
  expect(session.choice(imported.pages)).toMatchObject({ confirmed: true, terms: [term] });
  fetcher.mockResolvedValueOnce(response(term)).mockResolvedValueOnce(response(lesson)).mockResolvedValueOnce(response(room, 201));
  verify(deck, termPack, termSnapshot);
  await session.create(course, imported);
  expect(posts()).toHaveLength(1);
  expect(session.verified).toBe(true);
});

it('preserves selected version through 409, explicit resubmit, unknown write and original-key replay', async () => {
  const { session, imported, fetcher, load, chooseTerms, posts, verify } = setup();
  await load(term); chooseTerms(term);
  fetcher.mockResolvedValueOnce(response(term)).mockResolvedValueOnce(response(lesson))
    .mockResolvedValueOnce(failure(409, 'VERSION_CONFLICT')).mockResolvedValueOnce(response({ ...lesson, version: 9 }));
  await session.create(course, imported);
  expect(session.latestLesson?.version).toBe(9);
  expect(session.choice(pages)?.terms).toEqual([term]);
  await load({ ...term, version: 4 });
  fetcher.mockResolvedValueOnce(response(term)).mockResolvedValueOnce(response({ ...lesson, version: 9 })).mockRejectedValueOnce(new TypeError('lost'));
  await session.create(course, imported);
  expect(session.replayNeeded).toBe(true);
  const readsBeforeReplay = fetcher.mock.calls.length;
  fetcher.mockResolvedValueOnce(response(room, 201)); verify(deck, termPack, termSnapshot);
  await session.replay();
  expect(fetcher.mock.calls[readsBeforeReplay][0]).toBe('/api/lessons/lesson/classrooms');
  expect(posts().map(([, init]) => new Headers(init?.headers).get('If-Match'))).toEqual(['"8"', '"9"', '"9"']);
  expect(posts()[2][1]).toMatchObject({ body: posts()[1][1]?.body, headers: posts()[1][1]?.headers });
  expect(session.frozenTerms).toEqual([term]);
});

it('holds the known UUID and retries only GET for mismatched frozen term fields or initial usage', async () => {
  const { session, imported, fetcher, load, chooseTerms, posts, verify } = setup();
  await load(term); chooseTerms(term);
  const good = entry(term);
  const changes = [
    { term_id: 'other' }, { term_version: 4 }, { explanation: '不同解释' }, { explanation_review: 'pending' },
    { sign_resource: { ...good.sign_resource, review: 'confirmed' } },
    { sign_resource: { ...good.sign_resource, status: 'available', resource_id: 'r', resource_version: 2 } },
    { sources: good.sources.slice(1) }, { sources: [{ ...good.sources[0], quote: '不同引文' }, good.sources[1]] },
  ];
  fetcher.mockResolvedValueOnce(response(term)).mockResolvedValueOnce(response(lesson)).mockResolvedValueOnce(response(room, 201));
  verify(deck, termPack, { ...termSnapshot, term_usage: [{ term_id: term.id, state: 'seen' }] });
  await session.create(course, imported);
  expect(session.error).toContain('初始术语使用状态');
  for (const change of changes) {
    verify(deck, { ...pack, entries: [{ ...good, ...change }] }, termSnapshot);
    await session.retryVerification();
    expect(session.error).toContain('冻结术语包');
    expect(session.classroom?.id).toBe(id);
    expect(session.replayNeeded).toBe(false);
    expect(session.locked).toBe(true);
  }
  verify(deck, termPack, termSnapshot);
  await session.retryVerification();
  expect(session.verified).toBe(true);
  expect(posts()).toHaveLength(1);
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ClassroomApi, type ClassroomController, type ClassroomView, type FileMetadata, type ImportTask, type Lesson, type Page, type Snapshot } from '../src/shared';
import { PptxImportSession, validatePptxFile } from '../src/teacher/pptx-import';
import { PptxImportPanel } from '../src/teacher/PptxImportPanel';

const ok = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const failure = (status: number, code = 'TEMPORARILY_UNAVAILABLE') => ok({ error: { code, message: `injected ${status}`, request_id: 'r', details: {} } }, status);
const lesson: Lesson = { id: 'lesson-1', course_id: 'course-1', version: 2, title: '课次', planned_minutes: 45, created_at: '', updated_at: '' };
const file = () => new File(['PK\u0003\u0004pptx'], '中文课件.PPTX', { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' });
const task = (patch: Partial<ImportTask> = {}): ImportTask => ({ id: 'task-1', version: 1, created_at: '', updated_at: '', lesson_id: 'lesson-1', file_id: 'file-1', status: 'queued', deck_id: 'deck-new', deck_version: 2, ppt_page_ids: [], error_code: null, ...patch });
const source: FileMetadata = { id: 'file-1', version: 1, created_at: '', updated_at: '', lesson_id: 'lesson-1', filename: '中文课件.PPTX', media_type: file().type, size_bytes: 8, sha256: 'a'.repeat(64) };
const page = (number: number, id = `page-${number}`): Page => ({ id, version: 1, created_at: '', updated_at: '', lesson_id: 'lesson-1', deck_id: 'deck-new', deck_version: 2, page_number: number, text: number === 2 ? '' : `第${number}页中文`, source_file_id: 'file-1', regions: number === 2 ? [] : [{ id: 'r1', kind: 'text', text: `第${number}页中文`, bbox: [0, 0, 0.5, 0.5] }] });
const sessions: PptxImportSession[] = [];
function setup(fetcher = vi.fn()) {
  const api = new ClassroomApi('teacher-demo', 'http://persistent/api', fetcher as unknown as typeof fetch, 'persistent-development', 'class-a');
  const view = { generation: 1, connection: 'connected', snapshot: { lesson_id: 'lesson-1', course_id: 'course-1', status: 'live' } as Snapshot } as ClassroomView;
  const controller = { getSnapshot: () => view, api, classroomId: 'class-a' } as unknown as ClassroomController;
  const editor = new PptxImportSession(controller, vi.fn(), { pollInterval: 100_000, pollLimit: 3 }); sessions.push(editor);
  return { api, view, controller, editor, fetcher };
}
const calls = (fetcher: ReturnType<typeof vi.fn>, method?: string) => fetcher.mock.calls.filter(([, init]) => !method || (init.method ?? 'GET') === method);
afterEach(() => { sessions.splice(0).forEach(session => session.dispose()); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('048D PPTX multipart upload and recovery', () => {
  it('validates extension, empty input and the development byte limit before any request', async () => {
    const { editor, fetcher } = setup();
    const limit = 40 * 1024 * 1024;
    const atLimit = new File([new Uint8Array(limit)], 'at-limit.pptx');
    expect(validatePptxFile(atLimit)).toBe(atLimit);
    const overLimit = new File([atLimit, 'x'], 'large.pptx');
    for (const candidate of [null, new File(['x'], 'deck.pdf'), new File([], 'empty.pptx'), overLimit]) {
      expect(() => validatePptxFile(candidate)).toThrow(); editor.selectFile(candidate); await editor.upload();
    }
    expect(fetcher).not.toHaveBeenCalled(); expect(editor.pendingUpload).toBeNull();
  });

  it('sends one file part with fresh lesson CAS and verifies ready source plus ordered full pages', async () => {
    const { editor, fetcher } = setup();
    const ready = task({ version: 3, status: 'ready', ppt_page_ids: ['page-1', 'page-2'] });
    fetcher.mockResolvedValueOnce(ok(lesson)).mockResolvedValueOnce(ok(task(), 202)).mockResolvedValueOnce(ok(ready))
      .mockResolvedValueOnce(ok(source)).mockResolvedValueOnce(ok({ items: [page(1)], next_cursor: '页/+=' }))
      .mockResolvedValueOnce(ok({ items: [page(2)], next_cursor: null }));
    editor.selectFile(file()); await editor.upload();
    expect(calls(fetcher, 'POST')).toHaveLength(1);
    const [url, init] = calls(fetcher, 'POST')[0];
    expect(url).toBe('http://persistent/api/lessons/lesson-1/ppt-imports');
    expect(init.headers).toMatchObject({ 'If-Match': '"2"', 'X-Development-User': 'teacher-010c', 'X-CSRF-Token': 'development-placeholder' });
    expect(init.headers).not.toHaveProperty('Content-Type'); expect(init.body).toBeInstanceOf(FormData);
    const parts = [...(init.body as FormData).entries()]; expect(parts.map(([key]) => key)).toEqual(['file']);
    expect((parts[0][1] as File).name).toBe('中文课件.PPTX'); expect((parts[0][1] as File).type).toBe(file().type);
    expect(await (parts[0][1] as File).arrayBuffer()).toEqual(await file().arrayBuffer());
    expect(fetcher.mock.calls[0][0]).toBe('http://persistent/api/lessons/lesson-1');
    const pageUrls = calls(fetcher).filter(([url]) => String(url).includes('/ppt-pages?')).map(([url]) => String(url));
    expect(pageUrls).toHaveLength(2); expect(new URL(pageUrls[0]).searchParams.get('limit')).toBe('100');
    expect(new URL(pageUrls[1]).searchParams.get('cursor')).toBe('页/+=');
    expect(editor.pendingUpload).toBeNull(); expect(editor.source).toEqual(source); expect(editor.pages?.map(p => p.id)).toEqual(['page-1', 'page-2']);
    expect(editor.message).toContain('2 页有序内容核对完成'); expect(editor.message).toContain('不会改变当前课堂冻结课件');
  });

  it('replays only the original upload after unknown result, then consecutive GET failures add no POST', async () => {
    const { editor, fetcher } = setup();
    fetcher.mockResolvedValueOnce(ok(lesson)).mockRejectedValueOnce(new TypeError('response lost'));
    editor.selectFile(file()); await editor.upload();
    const original = editor.pendingUpload!;
    editor.selectFile(new File(['other'], 'other.pptx')); await editor.upload(); await editor.restore('other-task');
    expect(editor.pendingUpload).toBe(original); expect(calls(fetcher, 'POST')).toHaveLength(1);
    const replayed = Object.fromEntries(Object.entries(task()).reverse()) as unknown as ImportTask;
    fetcher.mockResolvedValueOnce(ok(replayed, 202)).mockResolvedValueOnce(ok(task()));
    await editor.retryOriginalUpload();
    expect(editor.task?.id).toBe('task-1'); expect(editor.pendingUpload).toBeNull();
    const writes = calls(fetcher, 'POST');
    expect(writes).toHaveLength(2); expect(writes[0][0]).toBe(writes[1][0]);
    expect(writes[0][1].headers).toEqual(writes[1][1].headers);
    for (const [, init] of writes) {
      const part = (init.body as FormData).get('file') as File;
      expect(part.name).toBe(original.fileName); expect(part.type).toBe(original.mediaType); expect(part.size).toBe(original.sizeBytes);
    }
    fetcher.mockResolvedValueOnce(failure(503)); await editor.refresh();
    expect(editor.task?.id).toBe('task-1'); expect(editor.readNeeded).toBe(true); expect(editor.error).toContain('恢复只发送 GET');
    fetcher.mockResolvedValueOnce(failure(500)); await editor.refresh();
    expect(calls(fetcher, 'POST')).toHaveLength(2); expect(editor.task?.id).toBe('task-1');
  });

  it('allows processing to regress to a higher-version queued, ignores stale ready and stops at the poll bound', async () => {
    vi.useFakeTimers(); const { editor, fetcher } = setup();
    fetcher.mockResolvedValueOnce(ok(task())); await editor.restore('task-1');
    fetcher.mockResolvedValueOnce(ok(task({ version: 2, status: 'processing', updated_at: '2026-11-05T00:00:01Z' }))); await vi.advanceTimersByTimeAsync(100_000);
    expect(editor.task).toMatchObject({ status: 'processing', version: 2 });
    fetcher.mockResolvedValueOnce(ok(task({ version: 2, status: 'failed', error_code: 'INVALID_ZIP' }))); await editor.refresh();
    expect(editor.task).toMatchObject({ status: 'processing', version: 2 }); expect(editor.error).toContain('同版本任务');
    fetcher.mockResolvedValueOnce(ok(task({ version: 3 }))); await editor.refresh();
    expect(editor.task).toMatchObject({ status: 'queued', version: 3 });
    fetcher.mockResolvedValueOnce(ok(task({ version: 2, status: 'ready', ppt_page_ids: ['page-stale'] }))); await editor.refresh();
    expect(editor.task).toMatchObject({ status: 'queued', version: 3 }); expect(editor.message).toContain('已忽略');
    expect(calls(fetcher).filter(([url]) => String(url).includes('/files/') || String(url).includes('/ppt-pages'))).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100_000); // queued v3, the same response is accepted
    expect(editor.error).toContain('自动轮询已达 3 次上限');
  });

  it('rejects foreign-lesson tasks before loading any source or page', async () => {
    const { editor, fetcher } = setup(); fetcher.mockResolvedValueOnce(ok(task({ lesson_id: 'lesson-other' })));
    await editor.restore('task-1');
    expect(editor.task).toBeNull(); expect(editor.readNeeded).toBe(true); expect(editor.error).toContain('课次归属');
    expect(calls(fetcher)).toHaveLength(1);
    editor.updateManualTaskId('a-different-unsubmitted-id');
    fetcher.mockResolvedValueOnce(ok(task())); await editor.refresh();
    expect(editor.task?.id).toBe('task-1'); expect(calls(fetcher)).toHaveLength(2);
    expect(calls(fetcher)[1][0]).toBe('http://persistent/api/ppt-imports/task-1'); expect(calls(fetcher, 'POST')).toHaveLength(0);
  });

  it('shows failed backend codes and permits an explicit later operation', async () => {
    const { editor, fetcher } = setup(); fetcher.mockResolvedValueOnce(ok(task({ version: 4, status: 'failed', error_code: 'INVALID_ZIP' })));
    await editor.restore('task-1');
    expect(editor.task?.error_code).toBe('INVALID_ZIP'); expect(editor.pendingUpload).toBeNull(); expect(editor.readNeeded).toBe(false);
    const html = renderToStaticMarkup(<PptxImportPanel editor={editor} lesson={lesson} enabled={true}/>);
    expect(html).toContain('后端错误码：INVALID_ZIP'); expect(html).toContain('上传并创建解析任务');
  });

  it('keeps ready pages unverified on source/order mismatch and recovers with GET only', async () => {
    const { editor, fetcher } = setup(); const ready = task({ version: 3, status: 'ready', ppt_page_ids: ['page-1'] });
    fetcher.mockResolvedValueOnce(ok(task({ version: 3, status: 'ready', ppt_page_ids: [] })));
    await editor.restore('task-1'); expect(editor.error).toContain('页清单为空'); expect(editor.task).toBeNull();
    expect(calls(fetcher).filter(([url]) => String(url).includes('/files/') || String(url).includes('/ppt-pages'))).toHaveLength(0);
    fetcher.mockResolvedValueOnce(ok(ready)).mockResolvedValueOnce(ok(source))
      .mockResolvedValueOnce(ok({ items: [{ ...page(1), source_file_id: 'wrong' }], next_cursor: null }));
    await editor.restore('task-1');
    expect(editor.pages).toBeNull(); expect(editor.readNeeded).toBe(true); expect(editor.error).toContain('来源');
    const postCount = calls(fetcher, 'POST').length;
    fetcher.mockResolvedValueOnce(ok(ready)).mockResolvedValueOnce(ok(source)).mockResolvedValueOnce(ok({ items: [page(1)], next_cursor: null }));
    await editor.refresh(); expect(editor.pages).toHaveLength(1); expect(calls(fetcher, 'POST')).toHaveLength(postCount);
  });

  it('surfaces a real CAS conflict with the latest lesson and never automatically rebases', async () => {
    const { editor, fetcher } = setup();
    fetcher.mockResolvedValueOnce(ok(lesson)).mockResolvedValueOnce(failure(409, 'VERSION_CONFLICT')).mockResolvedValueOnce(ok({ ...lesson, version: 5 }));
    editor.selectFile(file()); await editor.upload();
    expect(calls(fetcher, 'POST')).toHaveLength(1); expect(calls(fetcher, 'POST')[0][1].headers['If-Match']).toBe('"2"');
    expect(editor.pendingUpload).toBeNull(); expect(editor.latestLesson?.version).toBe(5); expect(editor.error).toContain('未自动换版本重发');
    const html = renderToStaticMarkup(<PptxImportPanel editor={editor} lesson={lesson} enabled={true}/>);
    expect(html).toContain('冲突后读取到最新课次：lesson-1 · v5');
  });

  it('cancels old reads and isolates a classroom or identity switch', async () => {
    const { editor, fetcher, view, controller } = setup();
    let signal: AbortSignal | undefined;
    fetcher.mockImplementationOnce((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      signal = init.signal!; signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')));
    }));
    const pending = editor.restore('task-1'); view.generation++; controller.classroomId = 'class-b'; editor.dispose(); await pending;
    expect(signal?.aborted).toBe(true); expect(editor.current()).toBe(false);
    await editor.refresh(); await editor.retryOriginalUpload(); expect(calls(fetcher)).toHaveLength(1);
  });

  it('exposes a term-source target only for the fully verified ready task in the same lesson', () => {
    const { editor, view } = setup();
    expect(editor.verifiedSource).toBeNull();
    editor.task = task({ version: 3, status: 'ready', ppt_page_ids: ['page-1', 'page-2'] });
    editor.source = source; editor.pages = [page(1), page(2)];
    expect(editor.verifiedSource).toEqual({ taskId: 'task-1', lessonId: 'lesson-1', deckId: 'deck-new', deckVersion: 2, sourceFileId: 'file-1', pages: [page(1), page(2)] });
    editor.readNeeded = true; expect(editor.verifiedSource).toBeNull(); editor.readNeeded = false;
    editor.pages = []; expect(editor.verifiedSource).toBeNull(); editor.pages = [page(1), page(2)];
    editor.source = { ...source, lesson_id: 'lesson-other' }; expect(editor.verifiedSource).toBeNull(); editor.source = source;
    editor.pages = [page(1), { ...page(2), source_file_id: 'other-file' }]; expect(editor.verifiedSource).toBeNull();
    editor.pages = [page(1), page(2)]; view.snapshot!.lesson_id = 'lesson-other';
    expect(editor.verifiedSource).toBeNull();
  });

  it('renders Mock read-only, distinct frozen/import scopes, blank pages and verified blocks', () => {
    const { editor } = setup();
    const mockApi = new ClassroomApi('teacher-demo');
    const mockController = { api: mockApi, classroomId: 'class-demo', getSnapshot: () => ({ generation: 0, snapshot: { lesson_id: 'lesson-1' } }) } as unknown as ClassroomController;
    const mock = new PptxImportSession(mockController, () => {}); sessions.push(mock);
    const readonly = renderToStaticMarkup(<PptxImportPanel editor={mock} lesson={lesson} enabled={false}/>);
    expect(readonly).toContain('Mock 或非 owner / 未就绪课堂不提供 PPTX 上传'); expect(readonly).toContain('当前课堂冻结课件'); expect(readonly).toContain('本次导入课件');
    editor.task = task({ version: 3, status: 'ready', ppt_page_ids: ['page-2'] }); editor.source = source; editor.pages = [page(2)];
    const html = renderToStaticMarkup(<PptxImportPanel editor={editor} lesson={lesson} enabled={true}/>);
    expect(html).toContain('本页为空白页或无可提取内容。'); expect(html).toContain('本页没有可定位的文字区块'); expect(html).toContain('data-testid="pptx-verified-preview"');
  });
});

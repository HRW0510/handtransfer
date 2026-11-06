import { describe, expect, it, vi } from 'vitest';
import { ApiError, ClassroomApi, ClassroomController, NetworkError,
  type BusinessEvent, type ClassroomView, type Deck, type Snapshot, type WriteRequest } from '../src/shared';
import { TeacherOperations } from '../src/teacher/operations';

const cid = 'classroom', stamp = '2026-11-06T12:00:00Z';
const original: Snapshot = {
  classroom_id: cid, course_id: 'course', lesson_id: 'lesson', deck_id: 'deck', deck_version: 1,
  current_ppt_page_id: 'first', term_pack_id: 'pack', status: 'live', started_at: stamp,
  ended_at: null, server_time: stamp, last_seq: 4, version: 4, active_quiz: null,
  active_quiz_id: null, active_quiz_version: null, active_publication_id: null, captions: [], term_usage: [],
};
const deck: Deck = { deck_id: 'deck', deck_version: 1, next_cursor: null, items: ['first', 'target'].map((id, i) => ({
  id, lesson_id: 'lesson', deck_id: 'deck', deck_version: 1, page_number: i + 1, text: id,
  version: 1, source_file_id: 'file', regions: [], created_at: stamp, updated_at: stamp,
})) };
function append(seq: number): Extract<BusinessEvent, { type: 'caption_appended' }> {
  return { classroom_id: cid, event_id: `event-${seq}`, seq, version: seq, type: 'caption_appended',
    occurred_at: stamp, payload: { term_usage: [], caption: {
      id: `caption-${seq}`, version: 1, classroom_id: cid, text: '课堂字幕', ppt_page_id: 'first',
      created_at: stamp, updated_at: stamp, term_refs: [], text_version: 1,
      sign: { status: 'text_only', source_text_version: 1, error_code: null, resource_id: null, resource_version: null },
    } } };
}
const appended = [append(5), append(6)];
const latest = { ...original, version: 6, last_seq: 6, captions: appended.map(e => e.payload.caption) };
const evidence = { batch: { snapshot: null as Snapshot | null, events: appended as unknown[] }, snapshot: latest };
const conflict = (code = 'VERSION_CONFLICT', verified = true) => new ApiError(409, {
  code, message: code, request_id: 'request-id', details: {},
}, verified);

function setup(mode: 'mock' | 'persistent-development' = 'persistent-development') {
  const api = new ClassroomApi('teacher-demo', '/api/classroom/v1', fetch, mode, cid);
  const view: ClassroomView = { generation: 1, connection: 'connected', snapshot: original, error: null };
  const execute = vi.fn(async (_request: WriteRequest) => ({}));
  const readConflictEvidence = vi.fn(async (_afterSeq: number) => evidence);
  const controller = { api, classroomId: cid, getSnapshot: () => view, execute, readConflictEvidence } as unknown as ClassroomController;
  const operations = new TeacherOperations(controller, vi.fn());
  return { operations, execute, readConflictEvidence, view, controller };
}

describe('one-shot C page recovery', () => {
  it('uses the original cursor and changes only CAS and idempotency key after continuous appends', async () => {
    const { operations, execute, readConflictEvidence } = setup();
    execute.mockRejectedValueOnce(conflict());
    await operations.turnPage('target', original, deck);
    expect(readConflictEvidence).toHaveBeenCalledExactlyOnceWith(4);
    expect(execute).toHaveBeenCalledTimes(2);
    const [[first], [second]] = execute.mock.calls;
    expect(first.ifMatch).toBe('"4"');
    expect(second).toEqual({ ...first, ifMatch: '"6"', idempotencyKey: second.idempotencyKey });
    expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
    expect(operations.message).toContain('持久化开发后端接受');
  });

  it.each([
    ['另一教师标签翻页', { ...appended[0], type: 'page_changed', payload: { ppt_page_id: 'target', term_usage: [] } }],
    ['小测发布', { ...appended[0], type: 'quiz_published', payload: { publication_id: 'p', term_usage: [], quiz: {
      id: 'quiz', version: 1, lesson_id: 'lesson', title: '跟练', instruction: '', content: '',
      code: '', steps: [], ppt_page_ids: [], created_at: stamp, updated_at: stamp,
    } } }],
    ['结课', { ...appended[0], type: 'classroom_ended', payload: { status: 'ended', ended_at: stamp, term_usage: [] } }],
    ['事件缺口', append(7)],
    ['不同课堂事件', { ...appended[0], classroom_id: 'other' }],
    ['事件顺序错误', appended[1]],
  ])('保留人工确认 %s', async (_case, event) => {
    const { operations, execute, readConflictEvidence } = setup();
    execute.mockRejectedValueOnce(conflict());
    readConflictEvidence.mockResolvedValueOnce({ ...evidence, batch: { snapshot: null, events: [event, appended[1]] } });
    await operations.turnPage('target', original, deck);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(operations.message).toContain('请核对后手动操作');
  });

  it.each([
    { snapshot: { ...latest, version: 3, last_seq: 3 } },
    { snapshot: { ...latest, version: 7, last_seq: 7 } },
    { snapshot: { ...latest, current_ppt_page_id: 'target' } },
    { snapshot: { ...latest, deck_version: 2 } },
    { snapshot: { ...latest, captions: [latest.captions[0]] } },
    { batch: { snapshot: latest, events: [] } },
  ])('requires a matching snapshot and complete event proof %#', async override => {
    const { operations, execute, readConflictEvidence } = setup();
    execute.mockRejectedValueOnce(conflict());
    readConflictEvidence.mockResolvedValueOnce({ ...evidence, ...override });
    await operations.turnPage('target', original, deck);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(operations.message).toContain('请核对后手动操作');
  });

  it.each([conflict('VERSION_CONFLICT', false), conflict('IDEMPOTENCY_CONFLICT')])(
    'does not read evidence for unverified or other conflicts', async error => {
      const { operations, execute, readConflictEvidence } = setup();
      execute.mockRejectedValueOnce(error);
      await operations.turnPage('target', original, deck);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(readConflictEvidence).not.toHaveBeenCalled();
    },
  );

  it('falls back on read failure and stops after a second 409', async () => {
    const failed = setup();
    failed.execute.mockRejectedValueOnce(conflict());
    failed.readConflictEvidence.mockRejectedValueOnce(new NetworkError());
    await failed.operations.turnPage('target', original, deck);
    expect(failed.execute).toHaveBeenCalledTimes(1);
    expect(failed.operations.retry).toBeNull();
    expect(failed.operations.message).toContain('请核对后手动操作');
    const second = setup();
    second.execute.mockRejectedValue(conflict());
    await second.operations.turnPage('target', original, deck);
    expect(second.execute).toHaveBeenCalledTimes(2);
    expect(second.readConflictEvidence).toHaveBeenCalledTimes(1);
    expect(second.operations.message).toContain('请核对后手动操作');
  });

  it.each(['first', 'second'] as const)('preserves the exact %s request when its result is unknown', async where => {
    const { operations, execute, readConflictEvidence } = setup();
    if (where === 'second') execute.mockRejectedValueOnce(conflict());
    execute.mockRejectedValueOnce(new NetworkError());
    await operations.turnPage('target', original, deck);
    const lost = execute.mock.calls.at(-1)![0];
    expect(operations.retry).toBe(lost);
    execute.mockRejectedValueOnce(conflict());
    await operations.retryOriginal();
    expect(execute.mock.calls.at(-1)![0]).toBe(lost);
    expect(execute).toHaveBeenCalledTimes(where === 'first' ? 2 : 3);
    expect(readConflictEvidence).toHaveBeenCalledTimes(where === 'first' ? 0 : 1);
    expect(operations.message).toContain('请核对后手动操作');
  });

  it('does not write after switching classroom or identity while proving the conflict', async () => {
    const { operations, execute, readConflictEvidence, view, controller } = setup();
    execute.mockRejectedValueOnce(conflict());
    readConflictEvidence.mockImplementationOnce(async () => {
      view.generation++;
      controller.classroomId = 'other';
      controller.api = new ClassroomApi('student-demo', '/api/classroom/v1', fetch, 'persistent-development', 'other');
      return evidence;
    });
    await operations.turnPage('target', original, deck);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('cancels evidence reads with the controller session before the follow-up snapshot', async () => {
    let signal: AbortSignal | undefined, release!: () => void;
    const snapshot = vi.fn(async () => original);
    const events = vi.fn(async (_cid: string, _after: number, current: AbortSignal) => {
      signal = current;
      await new Promise<void>(resolve => { release = resolve; });
      return evidence.batch;
    });
    const controller = new ClassroomController(60_000, () => ({ snapshot, events }));
    controller.connect(cid, 'teacher-demo', 'persistent-development');
    const reading = controller.readConflictEvidence(original.version);
    controller.disconnect();
    release();
    await expect(reading).rejects.toThrow('课堂会话已取消');
    expect(signal?.aborted).toBe(true);
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it('keeps Mock, other commands and invalid frozen targets on the manual path', async () => {
    const mock = setup('mock'), persistent = setup();
    mock.execute.mockRejectedValueOnce(conflict());
    await mock.operations.turnPage('target', original, deck);
    persistent.execute.mockRejectedValue(conflict());
    await persistent.operations.turnPage('missing', original, deck);
    const api = persistent.controller.api!;
    for (const action of ['start', 'end', 'quizzes/publish'] as const) {
      const request = action === 'quizzes/publish' ? api.prepare(cid, action, { quiz_id: 'quiz', quiz_version: 1 }, 4)
        : api.prepare(cid, action, {}, 4);
      await persistent.operations.send(request);
    }
    expect(mock.execute).toHaveBeenCalledTimes(1);
    expect(persistent.execute).toHaveBeenCalledTimes(4);
    expect(mock.readConflictEvidence).not.toHaveBeenCalled();
    expect(persistent.readConflictEvidence).not.toHaveBeenCalled();
  });

  it('verifies HTTP error provenance and treats an unreadable successful page response as unknown', async () => {
    const body = { error: conflict().detail };
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(body, { status: 409 }))
      .mockResolvedValueOnce(Response.json(body, { status: 409, headers: { 'X-Request-ID': 'request-id' } }))
      .mockResolvedValueOnce(new Response('broken JSON', { status: 200 }))
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(new Response('Gateway Timeout', { status: 504 }));
    const api = new ClassroomApi('teacher-demo', '/api/classroom/v1', fetcher, 'persistent-development', cid);
    const write = api.prepare(cid, 'page', { ppt_page_id: 'target' }, 4);
    await expect(api.execute(write)).rejects.toMatchObject({ verified: false });
    await expect(api.execute(write)).rejects.toMatchObject({ verified: true });
    for (let i = 0; i < 3; i++) await expect(api.execute(write)).rejects.toBeInstanceOf(NetworkError);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClassroomApi, ClassroomController, NetworkError, clientMode, developmentUser, isClassroomUuid, requestIdentity } from '../src/shared';

const ok = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
const asFetch = (fn: ReturnType<typeof vi.fn>) => fn as unknown as typeof fetch;
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('046 persistent-development API adapter', () => {
  it('sends only the approved development identity and placeholder CSRF on writes', async () => {
    const fetcher = vi.fn().mockImplementation(async () => ok({}));
    const api = new ClassroomApi('teacher-demo', 'http://persistent/api', asFetch(fetcher), 'persistent-development', 'class-demo');
    await api.snapshot('class-demo');
    await api.execute(api.prepare('class-demo', 'start', {}, 0));
    const readHeaders = fetcher.mock.calls[0][1].headers;
    const writeHeaders = fetcher.mock.calls[1][1].headers;
    expect(readHeaders).toEqual({ 'X-Development-User': 'teacher-010c' });
    expect(writeHeaders).toMatchObject({ 'X-Development-User': 'teacher-010c', 'X-CSRF-Token': 'development-placeholder', 'Content-Type': 'application/json', 'If-Match': '"0"' });
    expect(writeHeaders).not.toHaveProperty('X-Mock-User');
    expect(JSON.stringify(writeHeaders)).not.toContain('teacher-demo');
  });

  it('keeps Mock headers unchanged and never maps student-peer to an approved persistent identity', async () => {
    const fetcher = vi.fn().mockResolvedValue(ok({}));
    const api = new ClassroomApi('student-peer', 'http://mock/api', asFetch(fetcher));
    await api.execute(api.prepare('class-demo', 'feedback', { type: 'other', text: 'mock' }, 1));
    const headers = fetcher.mock.calls[0][1].headers;
    expect(headers).toMatchObject({ 'X-Mock-User': 'student-peer' });
    expect(headers).not.toHaveProperty('X-Development-User');
    expect(headers).not.toHaveProperty('X-CSRF-Token');
    expect(() => new ClassroomApi('student-peer', '', fetch, 'persistent-development')).toThrow(/student-peer/);
    expect(developmentUser('student-demo')).toBe('student-010c');
    expect(requestIdentity('teacher-demo', 'persistent-development')).toEqual({ header: 'X-Development-User', value: 'teacher-010c' });
  });

  it('shows a 401 from the selected backend and never falls back to Mock', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '生产身份未接入', request_id: 'r', details: {} } }), { status: 401, headers: { 'Content-Type': 'application/json' } }));
    const api = new ClassroomApi('student-demo', 'http://production/api', asFetch(fetcher), 'persistent-development');
    await expect(api.snapshot('class-demo')).rejects.toMatchObject({ status: 401 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe('http://production/api/classrooms/class-demo/snapshot');
    expect(fetcher.mock.calls[0][1].headers).toEqual({ 'X-Development-User': 'student-010c' });
  });

  it('rejects mock simulation commands in persistent mode', () => {
    const api = new ClassroomApi('teacher-demo', '', fetch, 'persistent-development');
    expect(() => api.prepare('class-demo', 'simulate/caption', { text: 'not production' }, 1)).toThrow(/只允许发送到 Mock/);
  });

  it('retries the identical target-bound request and refuses another mode, identity, base or classroom', async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new TypeError('offline')).mockResolvedValue(ok({}));
    const api = new ClassroomApi('teacher-demo', 'http://one/api', asFetch(fetcher), 'persistent-development', 'class-demo');
    const request = api.prepare('class-demo', 'start', {}, 0);
    await expect(api.execute(request)).rejects.toBeInstanceOf(NetworkError);
    await api.execute(request);
    expect(fetcher.mock.calls[0]).toEqual(fetcher.mock.calls[1]);
    expect(request).toMatchObject({ mode: 'persistent-development', base: 'http://one/api', classroomId: 'class-demo', identity: { header: 'X-Development-User', value: 'teacher-010c' } });
    expect(Object.isFrozen(request)).toBe(true);
    for (const other of [
      new ClassroomApi('teacher-demo', 'http://one/api', asFetch(fetcher), 'mock', 'class-demo'),
      new ClassroomApi('student-demo', 'http://one/api', asFetch(fetcher), 'persistent-development', 'class-demo'),
      new ClassroomApi('teacher-demo', 'http://two/api', asFetch(fetcher), 'persistent-development', 'class-demo'),
      new ClassroomApi('teacher-demo', 'http://one/api', asFetch(fetcher), 'persistent-development', 'other-class'),
    ]) await expect(other.execute(request)).rejects.toThrow(/已切换/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('requires a real UUID only in persistent mode and rejects unknown modes', () => {
    expect(isClassroomUuid('21efcdf0-7852-410c-8506-9caace9ffc86')).toBe(true);
    for (const value of ['', 'class-demo', 'class-empty', 'not-a-uuid', '21efcdf0-7852-410c-8506-9caace9ffc8']) expect(isClassroomUuid(value)).toBe(false);
    expect(clientMode(undefined)).toBe('mock');
    expect(clientMode('persistent-development')).toBe('persistent-development');
    expect(() => clientMode('production')).toThrow(/未知课堂后端模式/);
  });

  it.each(['quizzes', 'feedback'] as const)('reads every %s page with an independently encoded cursor', async method => {
    const cursor = 'next /+&=中文';
    const fetcher = vi.fn()
      .mockResolvedValueOnce(ok({ items: [{ id: `${method}-1` }], next_cursor: cursor }))
      .mockResolvedValueOnce(ok({ items: [{ id: `${method}-2` }], next_cursor: null }));
    const api = new ClassroomApi('student-demo', 'http://persistent/api', asFetch(fetcher), 'persistent-development');
    const result = await api[method]('class-demo');
    expect(result.items.map(x => x.id)).toEqual([`${method}-1`, `${method}-2`]);
    const second = new URL(fetcher.mock.calls[1][0]);
    expect(second.pathname).toBe(`/api/classrooms/class-demo/${method}`);
    expect(second.searchParams.get('cursor')).toBe(cursor);
    expect(second.searchParams.get('limit')).toBe('100');
    expect(result.next_cursor).toBeNull();
  });

  it('detects repeated cursors instead of looping forever', async () => {
    const fetcher = vi.fn().mockImplementation(async () => ok({ items: [], next_cursor: 'same-cursor' }));
    const api = new ClassroomApi('student-demo', '', asFetch(fetcher), 'persistent-development');
    await expect(api.feedback('class-demo')).rejects.toThrow(/游标重复/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('aborts between pages and does not issue another request', async () => {
    const abort = new AbortController();
    const fetcher = vi.fn().mockImplementation(async () => { abort.abort(); return ok({ items: [], next_cursor: 'next' }); });
    const api = new ClassroomApi('student-demo', '', asFetch(fetcher), 'persistent-development');
    await expect(api.quizzes('class-demo', abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('reports the visible page-count bound rather than silently returning partial data', async () => {
    const fetcher = vi.fn().mockImplementation(async () => ok({ items: [{ id: '1' }, { id: '2' }], next_cursor: 'more' }));
    const api = new ClassroomApi('student-demo', '', asFetch(fetcher), 'persistent-development');
    await expect(api.feedback('class-demo', undefined, { maxItems: 3 })).rejects.toThrow(/可见上限 3 条/);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps the two modes and their response data separate', async () => {
    const mockFetch = vi.fn().mockResolvedValue(ok({ source: 'mock' }));
    const persistentFetch = vi.fn().mockResolvedValue(ok({ source: 'persistent' }));
    const mock = new ClassroomApi('student-peer', 'http://mock/api', asFetch(mockFetch));
    const persistent = new ClassroomApi('student-demo', 'http://persistent/api', asFetch(persistentFetch), 'persistent-development');
    await expect(mock.read<{ source: string }>('/scope')).resolves.toEqual({ source: 'mock' });
    await expect(persistent.read<{ source: string }>('/scope')).resolves.toEqual({ source: 'persistent' });
    expect(mockFetch.mock.calls[0][0]).toBe('http://mock/api/scope');
    expect(persistentFetch.mock.calls[0][0]).toBe('http://persistent/api/scope');
    expect(mockFetch.mock.calls[0][1].headers).toEqual({ 'X-Mock-User': 'student-peer' });
    expect(persistentFetch.mock.calls[0][1].headers).toEqual({ 'X-Development-User': 'student-010c' });
  });
});

describe('046 controller target lifecycle', () => {
  it('cannot replay an old feedback PATCH after a classroom switch', async () => {
    const never = () => new Promise<never>(() => {});
    const c = new ClassroomController(1000, () => ({ snapshot: never, events: never }));
    c.connect('class-demo', 'teacher-demo', 'persistent-development');
    const old = c.api!.prepareResolution('feedback-1', 'old target', 1);
    c.connect('class-empty', 'teacher-demo', 'persistent-development');
    await expect(c.execute(old)).rejects.toThrow(/已切换/);
    c.disconnect();
  });

  it('invalidates old writes when the development identity changes', async () => {
    const never = () => new Promise<never>(() => {});
    const c = new ClassroomController(1000, () => ({ snapshot: never, events: never }));
    c.connect('class-demo', 'teacher-demo', 'persistent-development');
    const old = c.api!.prepare('class-demo', 'start', {}, 0);
    c.connect('class-demo', 'student-demo', 'persistent-development');
    await expect(c.execute(old)).rejects.toThrow(/已切换/);
    c.disconnect();
  });
});

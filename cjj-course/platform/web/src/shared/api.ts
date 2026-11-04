import type { ApiErrorBody, Commands, ControlResult, Course, Deck, Feedback, Lesson, List, MockUser, Quiz, TermPack } from './types';

export class ApiError extends Error {
  constructor(readonly status: number, readonly detail: ApiErrorBody['error']) { super(`${detail.message}（${detail.code}）`); }
}
export class NetworkError extends Error { constructor() { super('网络请求失败；写入结果可能未知，请使用原请求重试'); } }
export interface WriteRequest {
  readonly method: 'POST' | 'PATCH'; readonly path: string; readonly body: string;
  readonly ifMatch: string; readonly idempotencyKey: string; readonly user: MockUser;
}
export class ClassroomApi {
  constructor(readonly user: MockUser, readonly base = '/api/classroom/v1', private fetcher: typeof fetch = fetch) {}
  path(cid: string, action: string) { return `/classrooms/${encodeURIComponent(cid)}/${action}`; }
  private async request<T>(path: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    let response: Response;
    // Call unbound: browser-native fetch must not receive ClassroomApi as `this`.
    const fetcher = this.fetcher;
    try { response = await fetcher(this.base + path, { ...init, signal, cache: 'no-store', credentials: 'omit' }); }
    catch (e) { if (signal?.aborted) throw e; throw new NetworkError(); }
    let value: any;
    try { value = await response.json(); } catch { throw new ApiError(response.status, { code: 'INVALID_RESPONSE', message: '服务端未返回有效 JSON', request_id: '', details: {} }); }
    if (!response.ok) throw new ApiError(response.status, value?.error ?? { code: 'HTTP_ERROR', message: '课堂请求失败', request_id: '', details: {} });
    return value as T;
  }
  read<T>(path: string, signal?: AbortSignal) { return this.request<T>(path, { headers: { 'X-Mock-User': this.user } }, signal); }
  snapshot(cid: string, signal?: AbortSignal) { return this.read<unknown>(this.path(cid, 'snapshot'), signal); }
  events(cid: string, after: number, signal?: AbortSignal) { return this.read<unknown>(this.path(cid, `events?after_seq=${after}`), signal); }
  course(id: string, signal?: AbortSignal) { return this.read<Course>(`/courses/${encodeURIComponent(id)}`, signal); }
  lesson(id: string, signal?: AbortSignal) { return this.read<Lesson>(`/lessons/${encodeURIComponent(id)}`, signal); }
  deck(cid: string, signal?: AbortSignal) { return this.read<Deck>(this.path(cid, 'deck'), signal); }
  termPack(cid: string, signal?: AbortSignal) { return this.read<TermPack>(this.path(cid, 'term-pack'), signal); }
  quizzes(cid: string, signal?: AbortSignal) { return this.read<List<Quiz>>(this.path(cid, 'quizzes'), signal); }
  feedback(cid: string, signal?: AbortSignal) { return this.read<List<Feedback>>(this.path(cid, 'feedback'), signal); }
  prepare<K extends keyof Commands>(cid: string, action: K, body: Commands[K], version: number): WriteRequest {
    return Object.freeze({ method: 'POST', path: this.path(cid, action), body: JSON.stringify(body), ifMatch: `"${version}"`, idempotencyKey: crypto.randomUUID(), user: this.user });
  }
  prepareResolution(fid: string, resolution: string, version: number): WriteRequest {
    return Object.freeze({ method: 'PATCH', path: `/feedback/${encodeURIComponent(fid)}`, body: JSON.stringify({ status: 'resolved', resolution }), ifMatch: `"${version}"`, idempotencyKey: crypto.randomUUID(), user: this.user });
  }
  execute<T = ControlResult | Feedback>(request: WriteRequest, signal?: AbortSignal) {
    return this.request<T>(request.path, { method: request.method, body: request.body, headers: {
      'Content-Type': 'application/json', 'X-Mock-User': request.user,
      'If-Match': request.ifMatch, 'Idempotency-Key': request.idempotencyKey,
    } }, signal);
  }
}

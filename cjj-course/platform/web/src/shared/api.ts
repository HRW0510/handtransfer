import type { ApiErrorBody, Commands, ControlResult, Course, CoursePatchBody, CreateClassroom, Deck, Feedback, FileMetadata, ImportTask, Lesson, LessonPatchBody, LessonWriteBody, List, MockUser, Page, Quiz, QuizContentBody, Term, TermPack, TermPatchBody, TermWriteBody } from './types.ts';

export type ClientMode = 'mock' | 'persistent-development';
export type DevelopmentUser = 'teacher-010c' | 'student-010c';
export type RequestIdentity = { readonly header: 'X-Mock-User' | 'X-Development-User'; readonly value: MockUser | DevelopmentUser };

export function clientMode(value: string | undefined): ClientMode {
  if (!value || value === 'mock') return 'mock';
  if (value === 'persistent-development') return value;
  throw new Error(`未知课堂后端模式：${value}；仅支持 mock 或 persistent-development`);
}
export function developmentUser(user: MockUser): DevelopmentUser {
  if (user === 'teacher-demo') return 'teacher-010c';
  if (user === 'student-demo') return 'student-010c';
  throw new Error('持久化开发模式没有 student-peer 身份；请选择 student-010c 或 teacher-010c');
}
export function requestIdentity(user: MockUser, mode: ClientMode): RequestIdentity {
  return mode === 'mock' ? { header: 'X-Mock-User', value: user } : { header: 'X-Development-User', value: developmentUser(user) };
}
export const isClassroomUuid = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

export class ApiError extends Error {
  constructor(readonly status: number, readonly detail: ApiErrorBody['error'], readonly verified = false) { super(`${detail.message}（${detail.code}）`); }
}
export class NetworkError extends Error { constructor() { super('网络请求失败；写入结果可能未知，请使用原请求重试'); } }
export interface WriteRequest {
  readonly method: 'POST' | 'PATCH'; readonly path: string; readonly body: string;
  readonly ifMatch: string; readonly idempotencyKey: string; readonly user: MockUser;
  readonly mode: ClientMode; readonly base: string; readonly identity: RequestIdentity;
  /** Empty only for standalone API users; controller-owned APIs always bind a classroom. */
  readonly classroomId: string;
}
export interface PageOptions { /** A visible safety bound, never silent truncation. */ maxItems?: number }
/** Multipart uploads deliberately do not extend the JSON WriteRequest contract. */
export interface PptxUploadRequest {
  readonly method: 'POST'; readonly path: string; readonly file: File; readonly fileName: string;
  readonly mediaType: string; readonly sizeBytes: number; readonly lessonId: string;
  readonly ifMatch: string; readonly idempotencyKey: string; readonly user: MockUser;
  readonly mode: ClientMode; readonly base: string; readonly identity: RequestIdentity; readonly classroomId: string;
}

export class ClassroomApi {
  readonly identity: RequestIdentity;
  constructor(readonly user: MockUser, readonly base = '/api/classroom/v1', private fetcher: typeof fetch = fetch,
    readonly mode: ClientMode = 'mock', readonly classroomId = '') {
    this.identity = Object.freeze(requestIdentity(user, mode));
  }
  path(cid: string, action: string) { return `/classrooms/${encodeURIComponent(cid)}/${action}`; }
  private async fetchResponse(path: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    // Call unbound: browser-native fetch must not receive ClassroomApi as `this`.
    const fetcher = this.fetcher;
    try { return await fetcher(this.base + path, { ...init, signal, cache: 'no-store', credentials: 'omit' }); }
    catch (e) { if (signal?.aborted) throw e; throw new NetworkError(); }
  }
  private async request<T>(path: string, init: RequestInit, signal?: AbortSignal, expectedStatus?: number): Promise<T> {
    const response = await this.fetchResponse(path, init, signal);
    let value: any;
    const pageWrite = this.mode === 'persistent-development' && init.method === 'POST' &&
      path === this.path(this.classroomId, 'page');
    if (pageWrite && !signal?.aborted && (response.status === 408 || response.status >= 500)) throw new NetworkError();
    try { value = await response.json(); } catch (error) {
      if (pageWrite && !signal?.aborted && (response.ok || !(error instanceof SyntaxError))) throw new NetworkError();
      throw new ApiError(response.status, { code: 'INVALID_RESPONSE', message: '服务端未返回有效 JSON', request_id: '', details: {} });
    }
    if (!response.ok) {
      const detail = value?.error;
      const verified = typeof detail?.code === 'string' && typeof detail.message === 'string' &&
        typeof detail.request_id === 'string' && !!detail.request_id && detail.request_id === response.headers.get('X-Request-ID') &&
        !!detail.details && typeof detail.details === 'object' && !Array.isArray(detail.details);
      throw new ApiError(response.status, detail ?? { code: 'HTTP_ERROR', message: '课堂请求失败', request_id: '', details: {} }, verified);
    }
    if (pageWrite && (response.status !== 200 || value?.classroom_id !== this.classroomId ||
        !Number.isSafeInteger(value.version) || value.version !== value.last_seq)) throw new NetworkError();
    if (expectedStatus !== undefined && response.status !== expectedStatus) throw new ApiError(response.status, { code: 'INVALID_RESPONSE', message: `服务端未返回预期的 HTTP ${expectedStatus}`, request_id: '', details: {} });
    return value as T;
  }
  private headers(identity = this.identity) { return { [identity.header]: identity.value }; }
  read<T>(path: string, signal?: AbortSignal) { return this.request<T>(path, { headers: this.headers() }, signal); }
  private async all<T>(path: string, signal?: AbortSignal, options: PageOptions = {}): Promise<List<T>> {
    const maxItems = options.maxItems ?? 1000;
    if (!Number.isSafeInteger(maxItems) || maxItems < 1) throw new Error('分页数量上限必须是正整数');
    const items: T[] = [], cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      if (signal?.aborted) throw new DOMException('分页读取已取消', 'AbortError');
      const query = new URLSearchParams({ limit: '100' });
      if (cursor !== null) query.set('cursor', cursor);
      const page = await this.read<List<T>>(`${path}${path.includes('?') ? '&' : '?'}${query}`, signal);
      if (!page || !Array.isArray(page.items) || !(page.next_cursor === null || typeof page.next_cursor === 'string' && page.next_cursor.length > 0)) throw new Error('分页响应格式异常');
      items.push(...page.items);
      if (items.length > maxItems) throw new Error(`分页结果超过可见上限 ${maxItems} 条；已停止读取，请缩小范围，未将部分结果冒充全量`);
      if (signal?.aborted) throw new DOMException('分页读取已取消', 'AbortError');
      cursor = page.next_cursor;
      if (cursor !== null) {
        if (cursors.has(cursor)) throw new Error(`分页游标重复，已停止读取：${cursor}`);
        cursors.add(cursor);
      }
    } while (cursor !== null);
    return { items, next_cursor: null };
  }
  snapshot(cid: string, signal?: AbortSignal) { return this.read<unknown>(this.path(cid, 'snapshot'), signal); }
  events(cid: string, after: number, signal?: AbortSignal) { return this.read<unknown>(this.path(cid, `events?after_seq=${after}`), signal); }
  course(id: string, signal?: AbortSignal) { return this.read<Course>(`/courses/${encodeURIComponent(id)}`, signal); }
  prepareCourseEdit(courseId: string, body: CoursePatchBody, courseVersion: number): WriteRequest {
    return this.contentWrite('PATCH', `/courses/${encodeURIComponent(courseId)}`, body, courseVersion);
  }
  lessons(courseId: string, signal?: AbortSignal, options?: PageOptions) {
    return this.all<Lesson>(`/courses/${encodeURIComponent(courseId)}/lessons`, signal, options);
  }
  prepareLessonCreate(courseId: string, body: LessonWriteBody, courseVersion: number): WriteRequest {
    return this.contentWrite('POST', `/courses/${encodeURIComponent(courseId)}/lessons`, body, courseVersion);
  }
  lesson(id: string, signal?: AbortSignal) { return this.read<Lesson>(`/lessons/${encodeURIComponent(id)}`, signal); }
  prepareClassroomCreate(lessonId: string, body: CreateClassroom, lessonVersion: number) {
    return this.contentWrite('POST', `/lessons/${encodeURIComponent(lessonId)}/classrooms`, body, lessonVersion);
  }
  prepareLessonEdit(lessonId: string, body: LessonPatchBody, lessonVersion: number): WriteRequest {
    return this.contentWrite('PATCH', `/lessons/${encodeURIComponent(lessonId)}`, body, lessonVersion);
  }
  quiz(id: string, version?: number, signal?: AbortSignal) {
    const suffix = version === undefined ? '' : `?version=${encodeURIComponent(version)}`;
    return this.read<Quiz>(`/quizzes/${encodeURIComponent(id)}${suffix}`, signal);
  }
  private contentWrite(method: 'POST' | 'PATCH', path: string, body: unknown, version: number): WriteRequest {
    return Object.freeze({ method, path, body: JSON.stringify(body), ifMatch: `"${version}"`, idempotencyKey: crypto.randomUUID(), user: this.user,
      mode: this.mode, base: this.base, identity: this.identity, classroomId: this.classroomId });
  }
  prepareQuizCreate(lessonId: string, body: QuizContentBody, lessonVersion: number) {
    return this.contentWrite('POST', `/lessons/${encodeURIComponent(lessonId)}/quizzes`, body, lessonVersion);
  }
  prepareQuizEdit(quizId: string, body: QuizContentBody, quizVersion: number) {
    return this.contentWrite('PATCH', `/quizzes/${encodeURIComponent(quizId)}`, body, quizVersion);
  }
  terms(courseId: string, signal?: AbortSignal, options?: PageOptions) {
    return this.all<Term>(`/courses/${encodeURIComponent(courseId)}/terms`, signal, options);
  }
  term(id: string, version?: number, signal?: AbortSignal) {
    const suffix = version === undefined ? '' : `?version=${encodeURIComponent(version)}`;
    return this.read<Term>(`/terms/${encodeURIComponent(id)}${suffix}`, signal);
  }
  prepareTermCreate(courseId: string, body: TermWriteBody, courseVersion: number): WriteRequest {
    return this.contentWrite('POST', `/courses/${encodeURIComponent(courseId)}/terms`, body, courseVersion);
  }
  prepareTermEdit(termId: string, body: TermPatchBody, termVersion: number): WriteRequest {
    return this.contentWrite('PATCH', `/terms/${encodeURIComponent(termId)}`, body, termVersion);
  }
  prepareTermReview(termId: string, decision: 'confirmed' | 'rejected', termVersion: number): WriteRequest {
    return this.contentWrite('POST', `/terms/${encodeURIComponent(termId)}/review`, { decision }, termVersion);
  }
  preparePptxUpload(lessonId: string, file: File, lessonVersion: number): PptxUploadRequest {
    if (this.mode !== 'persistent-development') throw new Error('PPTX 导入只允许持久化开发模式');
    const fileName = file.name, mediaType = (file.type || 'application/octet-stream').toLowerCase();
    return Object.freeze({ method: 'POST', path: `/lessons/${encodeURIComponent(lessonId)}/ppt-imports`, file,
      fileName, mediaType, sizeBytes: file.size, lessonId, ifMatch: `"${lessonVersion}"`, idempotencyKey: crypto.randomUUID(),
      user: this.user, mode: this.mode, base: this.base, identity: this.identity, classroomId: this.classroomId });
  }
  ownsPptxUpload(request: PptxUploadRequest) {
    return request.mode === this.mode && request.base === this.base && request.user === this.user &&
      request.identity.header === this.identity.header && request.identity.value === this.identity.value &&
      request.classroomId === this.classroomId && request.path === `/lessons/${encodeURIComponent(request.lessonId)}/ppt-imports` &&
      request.file.name === request.fileName && request.file.size === request.sizeBytes &&
      (request.file.type || 'application/octet-stream').toLowerCase() === request.mediaType;
  }
  executePptxUpload(request: PptxUploadRequest, signal?: AbortSignal) {
    if (!this.ownsPptxUpload(request)) return Promise.reject(new Error('上传请求的模式、身份、课次或课堂已切换，请重新操作'));
    const body = new FormData(); body.append('file', request.file, request.fileName);
    return this.request<ImportTask>(request.path, { method: 'POST', body, headers: {
      ...this.headers(request.identity), 'X-CSRF-Token': 'development-placeholder',
      'If-Match': request.ifMatch, 'Idempotency-Key': request.idempotencyKey,
    } }, signal, 202);
  }
  importTask(id: string, signal?: AbortSignal) { return this.read<ImportTask>(`/ppt-imports/${encodeURIComponent(id)}`, signal); }
  fileMetadata(id: string, signal?: AbortSignal) { return this.read<FileMetadata>(`/files/${encodeURIComponent(id)}`, signal); }
  importedPages(lessonId: string, deckId: string, deckVersion: number, signal?: AbortSignal, options: PageOptions = { maxItems: 100 }) {
    const query = new URLSearchParams({ deck_id: deckId, deck_version: String(deckVersion) });
    return this.all<Page>(`/lessons/${encodeURIComponent(lessonId)}/ppt-pages?${query}`, signal, options);
  }
  deck(cid: string, signal?: AbortSignal) { return this.read<Deck>(this.path(cid, 'deck'), signal); }
  async pageImage(cid: string, pageId: string, signal?: AbortSignal): Promise<Blob | null> {
    if (this.mode !== 'persistent-development' || (this.classroomId && cid !== this.classroomId)) return null;
    const response = await this.fetchResponse(this.path(cid, `ppt-pages/${encodeURIComponent(pageId)}/image`), {
      headers: { ...this.headers(), Accept: 'image/png' }, mode: 'same-origin', redirect: 'error',
    }, signal);
    if (response.status !== 200 || response.headers.get('Content-Type')?.trim().toLowerCase() !== 'image/png') return null;
    const blob = await response.blob();
    const signature = await blob.slice(0, 8).arrayBuffer();
    return signature.byteLength === 8 && new DataView(signature).getBigUint64(0) === 0x89504e470d0a1a0an ? blob : null;
  }
  termPack(cid: string, signal?: AbortSignal) { return this.read<TermPack>(this.path(cid, 'term-pack'), signal); }
  quizzes(cid: string, signal?: AbortSignal, options?: PageOptions) { return this.all<Quiz>(this.path(cid, 'quizzes'), signal, options); }
  feedback(cid: string, signal?: AbortSignal, options?: PageOptions) { return this.all<Feedback>(this.path(cid, 'feedback'), signal, options); }
  prepare<K extends keyof Commands>(cid: string, action: K, body: Commands[K], version: number): WriteRequest {
    if (this.mode === 'persistent-development' && String(action).startsWith('simulate/')) throw new Error('模拟驱动请求只允许发送到 Mock，禁止发送到持久化开发后端');
    return Object.freeze({ method: 'POST', path: this.path(cid, action), body: JSON.stringify(body), ifMatch: `"${version}"`, idempotencyKey: crypto.randomUUID(), user: this.user,
      mode: this.mode, base: this.base, identity: this.identity, classroomId: cid });
  }
  prepareResolution(fid: string, resolution: string, version: number, cid = this.classroomId): WriteRequest {
    return Object.freeze({ method: 'PATCH', path: `/feedback/${encodeURIComponent(fid)}`, body: JSON.stringify({ status: 'resolved', resolution }), ifMatch: `"${version}"`, idempotencyKey: crypto.randomUUID(), user: this.user,
      mode: this.mode, base: this.base, identity: this.identity, classroomId: cid });
  }
  owns(request: WriteRequest) {
    return request.mode === this.mode && request.base === this.base && request.user === this.user &&
      request.identity.header === this.identity.header && request.identity.value === this.identity.value &&
      (!this.classroomId || request.classroomId === this.classroomId);
  }
  execute<T = ControlResult | Feedback>(request: WriteRequest, signal?: AbortSignal, expectedStatus?: number) {
    if (!this.owns(request)) return Promise.reject(new Error('写请求的模式、身份、目标或课堂已切换，请重新操作'));
    return this.request<T>(request.path, { method: request.method, body: request.body, headers: {
      'Content-Type': 'application/json', ...this.headers(request.identity),
      ...(request.mode === 'persistent-development' ? { 'X-CSRF-Token': 'development-placeholder' } : {}),
      'If-Match': request.ifMatch, 'Idempotency-Key': request.idempotencyKey,
    } }, signal, expectedStatus);
  }
}

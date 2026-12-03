import { ApiError, NetworkError, type ClassroomApi, type ClassroomController, type Lesson, type Quiz, type QuizContentBody, type WriteRequest } from '../shared';

export type QuizDraft = QuizContentBody;
export const emptyQuizDraft = (): QuizDraft => ({ title: '', instruction: '', content: '', code: '', steps: [{ id: crypto.randomUUID(), text: '' }], ppt_page_ids: [] });
export const draftOf = (quiz: Quiz): QuizDraft => ({ title: quiz.title, instruction: quiz.instruction, content: quiz.content, code: quiz.code,
  steps: quiz.steps.map(step => ({ ...step })), ppt_page_ids: [...quiz.ppt_page_ids] });
const bodyOf = (quiz: Quiz) => JSON.stringify(draftOf(quiz));

type VerificationTarget = { id: string; version: number; lessonId: string; body: string };
type PendingSave = { stage: 'unknown'; request: WriteRequest }
  | { stage: 'verification'; request: WriteRequest; target: VerificationTarget };

// Only recognized backend rejections can clear an initial attempt. On a replay,
// authorization and request validation can fail before the idempotency lookup.
const initialRejections: Partial<Record<number, readonly string[]>> = {
  400: ['BAD_REQUEST'], 401: ['UNAUTHENTICATED'], 403: ['FORBIDDEN', 'CSRF_FAILED'],
  404: ['NOT_FOUND'], 409: ['IDEMPOTENCY_CONFLICT', 'INVALID_STATE'], 415: ['UNSUPPORTED_MEDIA'],
  422: ['VALIDATION_ERROR', 'INVALID_REFERENCE'], 428: ['PRECONDITION_REQUIRED'],
};

function verificationTarget(quiz: Quiz, request: WriteRequest): VerificationTarget {
  if (!quiz || typeof quiz.id !== 'string' || !quiz.id.trim() || typeof quiz.lesson_id !== 'string' || !quiz.lesson_id.trim()
    || !Number.isSafeInteger(quiz.version) || quiz.version < 1
    || (request.method === 'POST'
      ? request.path !== `/lessons/${encodeURIComponent(quiz.lesson_id)}/quizzes` || quiz.version !== 1
      : request.path !== `/quizzes/${encodeURIComponent(quiz.id)}` || quiz.version !== Number(request.ifMatch.slice(1, -1)) + 1)
    || !Array.isArray(quiz.ppt_page_ids) || quiz.ppt_page_ids.some(id => typeof id !== 'string' || !id.trim())) {
    throw new Error('写入响应的小测目标或版本无效');
  }
  const { title, instruction, content, code, steps, ppt_page_ids } = quiz;
  const body = validateQuizDraft({ title, instruction, content, code, steps, ppt_page_ids }, ppt_page_ids);
  return { id: quiz.id, version: quiz.version, lessonId: quiz.lesson_id, body: JSON.stringify(body) };
}

/** Strictly emits the six QuizWrite/QuizPatch fields; unknown fields never reach the backend. */
export function validateQuizDraft(value: QuizDraft, pageIds: string[]): QuizContentBody {
  const allowed = ['title', 'instruction', 'content', 'code', 'steps', 'ppt_page_ids'];
  if (!value || typeof value !== 'object' || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('小测包含未知字段，请重新打开草稿');
  if (typeof value.title !== 'string' || !value.title.trim()) throw new Error('请填写非空小测标题');
  for (const key of ['instruction', 'content', 'code'] as const) if (typeof value[key] !== 'string') throw new Error('小测说明、正文和代码必须是文本');
  if (!Array.isArray(value.steps)) throw new Error('跟练步骤格式错误');
  const ids = new Set<string>();
  for (const step of value.steps) {
    if (!step || typeof step.id !== 'string' || !step.id.trim() || typeof step.text !== 'string' || Object.keys(step).some(key => key !== 'id' && key !== 'text')) throw new Error('跟练步骤格式错误');
    if (ids.has(step.id)) throw new Error(`跟练步骤 ID 重复：${step.id}`);
    ids.add(step.id);
  }
  if (!Array.isArray(value.ppt_page_ids) || new Set(value.ppt_page_ids).size !== value.ppt_page_ids.length || value.ppt_page_ids.some(id => !pageIds.includes(id))) throw new Error('关联页必须来自当前冻结课件，且不能重复');
  return { title: value.title, instruction: value.instruction, content: value.content, code: value.code,
    steps: value.steps.map(step => ({ id: step.id, text: step.text })), ppt_page_ids: [...value.ppt_page_ids] };
}

export function currentQuizVersion(quizzes: Quiz[], id: string) {
  return quizzes.filter(q => q.id === id).reduce((version, q) => Math.max(version, q.version), 0);
}

/** Content writes deliberately use API.execute: controller.execute remains restricted to classroom controls. */
export class QuizEditorSession {
  private generation: number;
  private api?: ClassroomApi;
  private cid: string;
  private disposed = false;
  private sequence = 0;
  private abort?: AbortController;
  private touched = false;
  private savedBody = '';
  private pending: PendingSave | null = null;
  busy = false;
  active = false;
  loading = false;
  draft: QuizDraft | null = null;
  quizId = '';
  baseVersion: number | null = null;
  get retry() { return this.pending?.request ?? null; }
  get needsVerification() { return this.pending?.stage === 'verification'; }
  message = '';
  error = '';
  latest: Quiz | Lesson | null = null;
  constructor(private controller: ClassroomController, private changed: () => void,
    private onSaved: (quiz: Quiz, signal: AbortSignal) => Promise<void>) {
    this.generation = controller.getSnapshot().generation;
    this.api = controller.api;
    this.cid = controller.classroomId;
  }
  current() { return !this.disposed && this.generation === this.controller.getSnapshot().generation && this.api === this.controller.api && this.cid === this.controller.classroomId; }
  get dirty() { return this.active && this.touched && !!this.draft && JSON.stringify(this.draft) !== this.savedBody; }
  private notify() { if (this.current()) this.changed(); }
  private begin() {
    this.abort?.abort();
    const abort = new AbortController(); this.abort = abort;
    return { sequence: ++this.sequence, signal: abort.signal };
  }
  private valid(sequence: number, signal: AbortSignal) { return this.current() && sequence === this.sequence && !signal.aborted; }
  private blockPending() {
    if (!this.retry) return false;
    this.message = this.needsVerification ? '写入已返回，请重试保存核对' : '结果待核对，请使用原请求重试';
    this.notify();
    return true;
  }
  activate() { this.disposed = false; }
  dispose() { this.disposed = true; ++this.sequence; this.abort?.abort(); this.pending = null; }
  close() {
    if (this.blockPending()) return;
    ++this.sequence; this.abort?.abort(); this.active = false; this.loading = false; this.busy = false; this.draft = null; this.touched = false; this.latest = null; this.message = ''; this.error = ''; this.notify();
  }
  beginNew() {
    if (this.blockPending()) return;
    this.begin(); this.active = true; this.loading = false; this.busy = false; this.quizId = ''; this.baseVersion = null; this.latest = null;
    this.draft = emptyQuizDraft(); this.savedBody = JSON.stringify(this.draft); this.touched = false; this.message = ''; this.error = ''; this.notify();
  }
  update(patch: Partial<QuizDraft>) {
    if (this.blockPending()) return;
    if (this.draft && !this.busy) { this.draft = { ...this.draft, ...patch }; this.touched = true; this.error = ''; this.notify(); }
  }
  async editCurrent(id: string) {
    if (this.blockPending() || !this.api || this.api.mode !== 'persistent-development' || this.api.user !== 'teacher-demo') return;
    const { sequence, signal } = this.begin();
    this.active = true; this.loading = true; this.busy = false; this.quizId = id; this.baseVersion = null; this.latest = null; this.message = ''; this.error = ''; this.draft = null; this.notify();
    try {
      // Always load current, even when the selected list row is an older immutable version.
      const quiz = await this.api.quiz(id, undefined, signal);
      if (!this.valid(sequence, signal)) return;
      if (quiz.id !== id) throw new Error('服务端返回的小测 ID 与编辑目标不一致');
      this.draft = draftOf(quiz); this.savedBody = bodyOf(quiz); this.baseVersion = quiz.version; this.touched = false;
      this.message = `已读取当前已保存版本 v${quiz.version}；历史选择未作为覆盖基准。`;
    } catch (error) { if (this.valid(sequence, signal)) this.error = `读取当前小测失败：${(error as Error).message}`; }
    finally { if (this.valid(sequence, signal)) { this.loading = false; this.notify(); } }
  }
  confirmDiscard() { return !this.blockPending() && (!this.dirty || window.confirm('当前小测草稿尚未保存，确定放弃未保存修改？')); }
  async save(lessonId: string, pageIds: string[]) {
    if (this.blockPending() || !this.current() || this.busy || !this.draft || !this.api || this.api.mode !== 'persistent-development' || this.api.user !== 'teacher-demo') return;
    let body: QuizContentBody;
    try { body = validateQuizDraft(this.draft, pageIds); }
    catch (error) { this.error = (error as Error).message; this.notify(); return; }
    const { sequence, signal } = this.begin();
    this.busy = true; this.error = ''; this.message = '正在准备内容保存请求…'; this.notify();
    let request: WriteRequest;
    try {
      if (this.quizId) request = this.api.prepareQuizEdit(this.quizId, body, this.baseVersion!);
      else {
        // Every new create gets a newly read parent CAS version; retries never enter this branch.
        const lesson = await this.api.lesson(lessonId, signal);
        if (!this.valid(sequence, signal)) return;
        if (lesson.id !== lessonId) throw new Error('课次读取结果与保存目标不一致');
        request = this.api.prepareQuizCreate(lessonId, body, lesson.version);
      }
      if (!this.api.owns(request)) throw new Error('写请求的课堂作用域不一致');
    } catch (error) {
      if (!this.valid(sequence, signal)) return;
      this.message = ''; this.error = `保存准备失败：${(error as Error).message}`; this.busy = false; this.notify();
      return;
    }
    this.pending = { stage: 'unknown', request };
    await this.perform(this.pending, sequence, signal, false);
  }
  async retryOriginal() {
    if (!this.current() || this.busy || !this.pending) return;
    const pending = this.pending, { sequence, signal } = this.begin();
    this.busy = true; this.error = ''; this.message = this.needsVerification ? '正在重试保存核对…' : '正在使用完整原请求重试…'; this.notify();
    await this.perform(pending, sequence, signal, true);
  }
  private async perform(pending: PendingSave, sequence: number, signal: AbortSignal, replay: boolean) {
    const api = this.api!;
    try {
      if (pending.stage === 'unknown') {
        const result = await api.execute<Quiz>(pending.request, signal);
        if (!this.valid(sequence, signal)) return;
        pending = { stage: 'verification', request: pending.request, target: verificationTarget(result, pending.request) };
        this.pending = pending;
      }
      const target = pending.target;
      this.message = '内容请求已返回，正在 GET 指定版本核对…'; this.notify();
      const saved = await api.quiz(target.id, target.version, signal);
      if (!this.valid(sequence, signal)) return;
      if (saved.id !== target.id || saved.version !== target.version || saved.lesson_id !== target.lessonId || bodyOf(saved) !== target.body) throw new Error('GET 指定版本与写入响应不一致；不能宣称保存已验证');
      this.message = '指定版本已核对，正在刷新教师 C/D 已保存小测列表…'; this.notify();
      await this.onSaved(saved, signal);
      if (!this.valid(sequence, signal)) return;
      this.active = true; this.quizId = saved.id; this.baseVersion = saved.version; this.draft = draftOf(saved); this.savedBody = bodyOf(saved);
      this.touched = false; this.pending = null; this.latest = saved; this.error = ''; this.message = `小测 v${saved.version} 已持久化并通过指定版本 GET 核对；尚未自动发布。`;
    } catch (error) {
      if (!this.valid(sequence, signal)) return;
      this.message = '';
      if (pending.stage === 'verification') {
        this.error = `写入已返回，核对未完成（核对失败）：${(error as Error).message}。草稿与保存目标已保留，请重试保存核对。`;
      } else if (error instanceof ApiError && error.status === 409 && error.detail.code === 'VERSION_CONFLICT') {
        // CAS runs only after a replay miss, so this proves the original did not commit.
        this.pending = null; this.latest = null;
        this.error = `保存冲突（409）：${error.message}。未自动覆盖或重发；草稿保留，请人工核对最新版本。`;
        try {
          const latest = this.quizId ? await api.quiz(this.quizId, undefined, signal) : await api.lesson(decodeURIComponent(pending.request.path.split('/')[2]), signal);
          if (this.valid(sequence, signal)) {
            this.latest = latest;
            this.error += ` 已读取最新${this.quizId ? '小测' : '课次'} v${latest.version}供核对。`;
          }
        } catch (readError) { if (this.valid(sequence, signal)) this.error += ` 最新版本读取失败：${(readError as Error).message}`; }
      } else if (!replay && error instanceof ApiError && initialRejections[error.status]?.includes(error.detail.code)) {
        this.pending = null;
        this.error = `保存请求被拒绝：${error.message}。草稿已保留，可修正后重新保存。`;
      } else {
        const invalidSuccess = error instanceof ApiError && error.status >= 200 && error.status < 300 && error.detail.code === 'INVALID_RESPONSE';
        const reason = error instanceof NetworkError ? '网络失败，' : invalidSuccess ? '成功响应无法解析，' : '';
        this.error = `${reason}写入结果未知：${(error as Error).message}。草稿与完整原请求已保留。`;
      }
    } finally { if (this.valid(sequence, signal)) { this.busy = false; this.notify(); } }
  }
}

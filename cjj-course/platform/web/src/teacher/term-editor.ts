import { ApiError, NetworkError, type ClassroomApi, type ClassroomController, type Course, type Page, type Term, type TermContentBody, type TermSource, type WriteRequest } from '../shared';

export type TermDraft = TermContentBody;
export type TermSourceTargets = TermSourceTarget[] | (() => TermSourceTarget[]);
export interface TermSourceTarget {
  key: string; kind: 'frozen' | 'imported'; classroomId: string; courseId: string;
  lessonId: string; lessonTitle: string; deckId: string; deckVersion: number;
  pages: Page[]; available: boolean; unavailableReason?: string; taskId?: string; sourceFileId?: string;
}
export const emptyTermDraft = (): TermDraft => ({ name: '', english: '', code: '', aliases: [], explanation: '', sources: [], inclusion: 'candidate' });
export const draftOfTerm = (term: Term): TermDraft => ({ name: term.name, english: term.english, code: term.code, aliases: [...term.aliases], explanation: term.explanation,
  sources: term.sources.map(source => ({ ...source })), inclusion: term.inclusion });
const canonicalContent = (content: TermContentBody): TermContentBody => ({ name: content.name, english: content.english, code: content.code,
  aliases: [...content.aliases], explanation: content.explanation,
  sources: content.sources.map(source => ({ ppt_page_id: source.ppt_page_id, deck_version: source.deck_version, region_id: source.region_id, quote: source.quote }))
    .sort((a, b) => a.ppt_page_id.localeCompare(b.ppt_page_id) || a.region_id.localeCompare(b.region_id)), inclusion: content.inclusion });
const canonicalSign = (sign: Term['sign_resource']) => ({ status: sign.status, resource_id: sign.resource_id, resource_version: sign.resource_version, review: sign.review });
const signOf = (term: Term) => JSON.stringify(canonicalSign(term.sign_resource));
const contentOf = (term: Term): TermContentBody => canonicalContent(draftOfTerm(term));
const bodyOf = (term: Term) => JSON.stringify(contentOf(term));
const sourceKey = (source: TermSource) => `${source.ppt_page_id}\0${source.region_id}`;

type Operation = 'create' | 'edit' | 'review';
type VerificationTarget = { id: string; version: number; courseId: string; operation: Operation; body: string; review: Term['explanation_review']; sign: string };
type PendingSave = { stage: 'unknown'; request: WriteRequest; operation: Operation; baseContent?: TermContentBody; baseSign?: string }
  | { stage: 'verification'; request: WriteRequest; operation: Operation; target: VerificationTarget };

const initialRejections: Partial<Record<number, readonly string[]>> = {
  400: ['BAD_REQUEST'], 401: ['UNAUTHENTICATED'], 403: ['FORBIDDEN', 'CSRF_FAILED'],
  404: ['NOT_FOUND'], 409: ['IDEMPOTENCY_CONFLICT', 'INVALID_STATE'], 415: ['UNSUPPORTED_MEDIA'],
  422: ['VALIDATION_ERROR', 'INVALID_REFERENCE'], 428: ['PRECONDITION_REQUIRED'],
};

/** Current-deck edits are selected from real regions. Historical sources are retained byte-for-byte. */
export function validateTermDraft(value: TermDraft, pages: Page[], preserved: TermSource[] = []): TermContentBody {
  const allowed = ['name', 'english', 'code', 'aliases', 'explanation', 'sources', 'inclusion'];
  if (!value || typeof value !== 'object' || Object.keys(value).some(key => !allowed.includes(key))) throw new Error('术语草稿包含未知字段');
  if (typeof value.name !== 'string' || !value.name.trim()) throw new Error('请填写非空术语名称');
  for (const key of ['english', 'code', 'explanation'] as const) if (typeof value[key] !== 'string') throw new Error('英文、编码和解释必须是文本');
  if (!Array.isArray(value.aliases) || value.aliases.some(alias => typeof alias !== 'string')) throw new Error('别名必须是文本数组');
  if (!['candidate', 'included', 'ignored'].includes(value.inclusion)) throw new Error('收录状态仅允许候选、收录或忽略');
  if (!Array.isArray(value.sources)) throw new Error('来源格式错误');
  const pairs = new Set<string>(), historical = new Set(preserved.map(source => JSON.stringify(source)));
  const sources = value.sources.map(source => {
    if (!source || typeof source !== 'object' || Object.keys(source).some(key => !['ppt_page_id', 'deck_version', 'region_id', 'quote'].includes(key))) throw new Error('来源包含未知字段');
    if (typeof source.ppt_page_id !== 'string' || !source.ppt_page_id || typeof source.region_id !== 'string' || !source.region_id || typeof source.quote !== 'string' || !Number.isSafeInteger(source.deck_version) || source.deck_version < 1) throw new Error('来源页、deck 版本、区块或引文格式错误');
    const key = sourceKey(source);
    if (pairs.has(key)) throw new Error('同一页与区块组合不能重复');
    pairs.add(key);
    const page = pages.find(item => item.id === source.ppt_page_id && item.deck_version === source.deck_version);
    const region = page?.regions.find(item => item.id === source.region_id);
    if (!region) {
      if (!historical.has(JSON.stringify(source))) throw new Error('来源必须选自当前冻结课件的真实页和区块；历史来源只能原样保留');
    } else if (!source.quote.trim() || !region.text.includes(source.quote)) throw new Error('引文必须是所选区块原文的非空子串');
    return { ppt_page_id: source.ppt_page_id, deck_version: source.deck_version, region_id: source.region_id, quote: source.quote };
  });
  return { name: value.name, english: value.english, code: value.code, aliases: [...value.aliases], explanation: value.explanation, sources, inclusion: value.inclusion };
}

function verificationTarget(term: Term, request: WriteRequest, operation: Operation, baseContent?: TermContentBody, baseSign?: string): VerificationTarget {
  if (!term || typeof term.id !== 'string' || !term.id || typeof term.course_id !== 'string' || !term.course_id
    || !Number.isSafeInteger(term.version) || term.version < 1 || !Array.isArray(term.sources) || !Array.isArray(term.aliases)) throw new Error('写入响应的术语目标或版本无效');
  const baseVersion = Number(request.ifMatch.slice(1, -1));
  const validPath = operation === 'create' ? request.path === `/courses/${encodeURIComponent(term.course_id)}/terms` && term.version === 1
    : operation === 'edit' ? request.path === `/terms/${encodeURIComponent(term.id)}` && term.version === baseVersion + 1
      : request.path === `/terms/${encodeURIComponent(term.id)}/review` && term.version === baseVersion + 1;
  if (!validPath) throw new Error('写入响应与术语保存目标不一致');
  const expected = operation === 'create' ? { ...JSON.parse(request.body), inclusion: 'candidate' } : operation === 'edit' ? JSON.parse(request.body) : baseContent;
  if (!expected || JSON.stringify(contentOf(term)) !== JSON.stringify(canonicalContent(expected))) throw new Error('写入响应的术语内容与请求基线不一致');
  const review = operation === 'review' ? JSON.parse(request.body).decision : 'pending';
  if (term.explanation_review !== review || term.inclusion === 'merged' && operation !== 'review') throw new Error('写入响应的审核或收录状态无效');
  const sign = signOf(term);
  if (operation === 'review' && sign !== baseSign) throw new Error('专业审核改变了审核前的手语资源字段值');
  return { id: term.id, version: term.version, courseId: term.course_id, operation, body: JSON.stringify(contentOf(term)), review, sign };
}

export class TermEditorSession {
  private generation: number;
  private api?: ClassroomApi;
  private cid: string;
  private courseId: string;
  private lessonId: string;
  private disposed = false;
  private sequence = 0;
  private abort?: AbortController;
  private touched = false;
  private savedBody = '';
  private preserved: TermSource[] = [];
  private pending: PendingSave | null = null;
  busy = false;
  active = false;
  loading = false;
  draft: TermDraft | null = null;
  termId = '';
  sourceTargetKey = '';
  baseVersion: number | null = null;
  latest: Term | Course | null = null;
  message = '';
  error = '';
  get retry() { return this.pending?.request ?? null; }
  get needsVerification() { return this.pending?.stage === 'verification'; }
  get dirty() { return this.active && this.touched && !!this.draft && JSON.stringify(canonicalContent(this.draft)) !== this.savedBody; }
  constructor(private controller: ClassroomController, private changed: () => void,
    private onSaved: (term: Term, signal: AbortSignal) => Promise<void>,
    private preparationLessonId = () => controller.getSnapshot().snapshot?.lesson_id ?? '') {
    const snapshot = controller.getSnapshot().snapshot;
    this.generation = controller.getSnapshot().generation; this.api = controller.api; this.cid = controller.classroomId;
    this.courseId = snapshot?.course_id ?? ''; this.lessonId = snapshot?.lesson_id ?? '';
  }
  current() {
    const snapshot = this.controller.getSnapshot().snapshot;
    return !this.disposed && this.generation === this.controller.getSnapshot().generation && this.api === this.controller.api && this.cid === this.controller.classroomId &&
      this.courseId === (snapshot?.course_id ?? '') && this.lessonId === (snapshot?.lesson_id ?? '');
  }
  get classroomId() { return this.cid; }
  isPreservedSource(source: TermSource) { return this.preserved.some(item => JSON.stringify(item) === JSON.stringify(source)); }
  private notify() { if (this.current()) this.changed(); }
  private begin() { this.abort?.abort(); const abort = new AbortController(); this.abort = abort; return { sequence: ++this.sequence, signal: abort.signal }; }
  private valid(sequence: number, signal: AbortSignal) { return this.current() && sequence === this.sequence && !signal.aborted; }
  private allowed() { return this.api?.mode === 'persistent-development' && this.api.user === 'teacher-demo'; }
  private blockPending() {
    if (!this.retry) return false;
    this.message = this.needsVerification ? '写入已返回，请重试术语核对' : '结果待核对，请使用原术语请求重试'; this.notify(); return true;
  }
  activate() { this.disposed = false; }
  dispose() { this.disposed = true; ++this.sequence; this.abort?.abort(); this.pending = null; }
  close() {
    if (this.blockPending()) return;
    ++this.sequence; this.abort?.abort(); this.active = false; this.loading = false; this.busy = false; this.draft = null; this.preserved = [];
    this.touched = false; this.latest = null; this.sourceTargetKey = ''; this.message = ''; this.error = ''; this.notify();
  }
  beginNew(defaultTargetKey = '') {
    if (this.blockPending()) return;
    this.begin(); this.active = true; this.loading = false; this.busy = false; this.termId = ''; this.baseVersion = null; this.latest = null; this.preserved = [];
    this.sourceTargetKey = defaultTargetKey; this.draft = emptyTermDraft(); this.savedBody = JSON.stringify(this.draft); this.touched = false; this.message = ''; this.error = ''; this.notify();
  }
  selectSourceTarget(key: string) {
    if (this.blockPending() || !this.active || this.busy || this.loading) return;
    this.sourceTargetKey = key; this.error = ''; this.message = '来源目标已由教师明确切换；已有来源不会被自动改绑到另一课件。'; this.notify();
  }
  private resolveSourceTarget(targets: TermSourceTarget[], courseId: string) {
    const target = targets.find(item => item.key === this.sourceTargetKey) ?? (!this.sourceTargetKey ? targets.find(item => item.kind === 'frozen' && item.available) : undefined);
    if (!target) throw new Error('草稿原来源目标已失效或导入任务已改选；不会自动改绑另一课件。请明确选择可用来源后再保存');
    if (!target.available) throw new Error(`来源目标当前不可用：${target.unavailableReason ?? '课件尚未核对完成'}；草稿与原目标保持不变`);
    const lessonId = target.kind === 'frozen' ? this.lessonId : this.preparationLessonId();
    if (target.classroomId !== this.cid || target.courseId !== courseId || (this.courseId && courseId !== this.courseId) ||
      (lessonId && target.lessonId !== lessonId)) {
      throw new Error('来源目标的课堂、课程或课次作用域与当前教师会话不符');
    }
    if (!target.deckId || !Number.isSafeInteger(target.deckVersion) || target.deckVersion < 1 || !target.pages.length ||
        target.pages.some(page => page.lesson_id !== target.lessonId || page.deck_id !== target.deckId || page.deck_version !== target.deckVersion ||
          (target.kind === 'imported' && page.source_file_id !== target.sourceFileId))) {
      throw new Error('来源目标的课次、deck 版本或页清单无效');
    }
    if (target.kind === 'imported' && (!target.taskId || !target.sourceFileId)) throw new Error('导入来源缺少已核对任务或来源文件');
    this.sourceTargetKey = target.key;
    return target;
  }
  update(patch: Partial<TermDraft>) {
    if (this.blockPending()) return;
    if (this.draft && !this.busy) { this.draft = { ...this.draft, ...patch }; this.touched = true; this.error = ''; this.notify(); }
  }
  async editCurrent(id: string, defaultTargetKey = '') {
    if (this.blockPending() || !this.allowed() || !this.api) return;
    const { sequence, signal } = this.begin();
    this.active = true; this.loading = true; this.busy = false; this.termId = id; this.sourceTargetKey = defaultTargetKey; this.baseVersion = null; this.latest = null; this.message = ''; this.error = ''; this.draft = null; this.notify();
    try {
      const term = await this.api.term(id, undefined, signal);
      if (!this.valid(sequence, signal)) return;
      if (term.id !== id) throw new Error('服务端返回的术语 ID 与编辑目标不一致');
      if (term.inclusion === 'merged') throw new Error('已合并条目只读，不能编辑或审核');
      this.draft = draftOfTerm(term); this.preserved = term.sources.map(source => ({ ...source })); this.savedBody = bodyOf(term); this.baseVersion = term.version; this.touched = false;
      this.message = `已读取当前术语 v${term.version}；保存将追加版本并把专业解释审核重置为待审核。`;
    } catch (error) { if (this.valid(sequence, signal)) this.error = `读取当前术语失败：${(error as Error).message}`; }
    finally { if (this.valid(sequence, signal)) { this.loading = false; this.notify(); } }
  }
  confirmDiscard() { return !this.blockPending() && (!this.dirty || window.confirm('当前术语草稿尚未保存，确定放弃未保存修改？')); }
  async save(courseId: string, pages: Page[], sourceTargets?: TermSourceTargets) {
    if (this.blockPending() || !this.current() || this.busy || !this.draft || !this.api || !this.allowed()) return;
    const readSourceTargets = () => typeof sourceTargets === 'function' ? sourceTargets() : sourceTargets;
    const prepareBody = () => {
      const targets = readSourceTargets();
      const target = targets ? this.resolveSourceTarget(targets, courseId) : null;
      return validateTermDraft(this.draft!, target?.pages ?? pages, this.preserved);
    };
    let body: TermContentBody;
    try { body = prepareBody(); }
    catch (error) { this.error = (error as Error).message; this.notify(); return; }
    const { sequence, signal } = this.begin(); this.busy = true; this.error = ''; this.message = '正在准备术语保存请求…'; this.notify();
    let request: WriteRequest, operation: Operation = this.termId ? 'edit' : 'create';
    try {
      if (this.termId) request = this.api.prepareTermEdit(this.termId, body, this.baseVersion!);
      else {
        const course = await this.api.course(courseId, signal);
        if (!this.valid(sequence, signal)) return;
        if (course.id !== courseId) throw new Error('课程读取结果与保存目标不一致');
        // The import session may have changed while the course GET was in flight.
        // Re-read the live provider before this becomes a recoverable write request.
        body = prepareBody();
        const { inclusion: _ignored, ...createBody } = body;
        request = this.api.prepareTermCreate(courseId, createBody, course.version);
      }
      if (!this.api.owns(request)) throw new Error('写请求的课堂作用域不一致');
    } catch (error) {
      if (!this.valid(sequence, signal)) return;
      this.message = ''; this.error = `保存准备失败：${(error as Error).message}`; this.busy = false; this.notify(); return;
    }
    this.pending = { stage: 'unknown', request, operation };
    await this.perform(this.pending, sequence, signal, false);
  }
  async review(id: string, decision: 'confirmed' | 'rejected') {
    if (this.blockPending() || !this.current() || this.busy || !this.api || !this.allowed()) return;
    if (this.dirty) { this.error = '草稿尚未保存；请先保存，再审核已保存版本。'; this.notify(); return; }
    const { sequence, signal } = this.begin(); this.busy = true; this.error = ''; this.message = '正在 GET 当前已保存术语版本作为审核基线…'; this.notify();
    try {
      const current = await this.api.term(id, undefined, signal);
      if (!this.valid(sequence, signal)) return;
      if (current.id !== id) throw new Error('审核目标 ID 不一致');
      if (current.inclusion === 'merged') throw new Error('已合并条目只读，不能审核');
      if (decision === 'confirmed' && (!current.explanation.trim() || !current.sources.length)) throw new Error('确认专业解释前必须有非空解释和真实来源');
      const request = this.api.prepareTermReview(id, decision, current.version);
      this.pending = { stage: 'unknown', request, operation: 'review', baseContent: contentOf(current), baseSign: signOf(current) };
      await this.perform(this.pending, sequence, signal, false);
    } catch (error) {
      if (!this.valid(sequence, signal)) return;
      if (!this.pending) { this.busy = false; this.message = ''; this.error = `审核准备失败：${(error as Error).message}`; this.notify(); }
    }
  }
  async retryOriginal() {
    if (!this.current() || this.busy || !this.pending) return;
    const pending = this.pending, { sequence, signal } = this.begin(); this.busy = true; this.error = '';
    this.message = this.needsVerification ? '正在重试术语核对…' : '正在使用完整原术语请求重试…'; this.notify();
    await this.perform(pending, sequence, signal, true);
  }
  private async perform(pending: PendingSave, sequence: number, signal: AbortSignal, replay: boolean) {
    const api = this.api!;
    try {
      if (pending.stage === 'unknown') {
        const result = await api.execute<Term>(pending.request, signal);
        if (!this.valid(sequence, signal)) return;
        const baseContent = 'baseContent' in pending ? pending.baseContent : undefined;
        const baseSign = 'baseSign' in pending ? pending.baseSign : undefined;
        pending = { stage: 'verification', request: pending.request, operation: pending.operation,
          target: verificationTarget(result, pending.request, pending.operation, baseContent, baseSign) };
        this.pending = pending;
      }
      const target = pending.target;
      this.message = '术语请求已返回，正在 GET 指定版本核对…'; this.notify();
      const saved = await api.term(target.id, target.version, signal);
      if (!this.valid(sequence, signal)) return;
      if (saved.id !== target.id || saved.version !== target.version || saved.course_id !== target.courseId || bodyOf(saved) !== target.body
        || saved.explanation_review !== target.review || signOf(saved) !== target.sign) throw new Error('GET 指定版本与写入响应不一致；不能宣称保存已验证');
      this.message = '指定版本已核对，正在刷新课程当前术语列表…'; this.notify();
      await this.onSaved(saved, signal);
      if (!this.valid(sequence, signal)) return;
      if (target.operation !== 'review' || this.active && this.termId === saved.id) {
        this.active = true; this.termId = saved.id; this.draft = draftOfTerm(saved); this.savedBody = bodyOf(saved); this.preserved = saved.sources.map(source => ({ ...source })); this.touched = false;
      }
      this.baseVersion = this.active && this.termId === saved.id ? saved.version : this.baseVersion;
      this.pending = null; this.latest = saved; this.error = '';
      this.message = target.operation === 'review' ? `术语 v${saved.version} 的专业解释审核已持久化并核对；手语资源审核未改变。`
        : `术语 v${saved.version} 已持久化并通过指定版本 GET 核对；专业解释现为待审核。课堂冻结包未改变。`;
    } catch (error) {
      if (!this.valid(sequence, signal)) return;
      this.message = '';
      if (pending.stage === 'verification') this.error = `写入已返回，核对未完成（核对失败）：${(error as Error).message}。草稿与保存目标已保留，请重试术语核对。`;
      else if (error instanceof ApiError && error.status === 409 && error.detail.code === 'VERSION_CONFLICT') {
        this.pending = null; this.latest = null;
        this.error = `保存冲突（409）：${error.message}。未自动覆盖或重发；草稿保留，请人工核对最新版本。`;
        try {
          const latest = pending.operation === 'create' ? await api.course(decodeURIComponent(pending.request.path.split('/')[2]), signal) : await api.term(pending.request.path.split('/')[2], undefined, signal);
          if (this.valid(sequence, signal)) { this.latest = latest; this.error += ` 已读取最新${pending.operation === 'create' ? '课程' : '术语'} v${latest.version}供核对。`; }
        } catch (readError) { if (this.valid(sequence, signal)) this.error += ` 最新版本读取失败：${(readError as Error).message}`; }
      } else if (!replay && error instanceof ApiError && initialRejections[error.status]?.includes(error.detail.code)) {
        this.pending = null; this.error = `请求被拒绝：${error.message}。草稿已保留，可修正后重试。`;
      } else {
        const invalidSuccess = error instanceof ApiError && error.status >= 200 && error.status < 300 && error.detail.code === 'INVALID_RESPONSE';
        const reason = error instanceof NetworkError ? '网络失败，' : invalidSuccess ? '成功响应无法解析，' : '';
        this.error = `${reason}写入结果未知：${(error as Error).message}。草稿与完整原请求已保留。`;
      }
    } finally { if (this.valid(sequence, signal)) { this.busy = false; this.notify(); } }
  }
}

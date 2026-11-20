import { ApiError, NetworkError, type ClassroomApi, type ClassroomController, type FileMetadata, type ImportTask, type Lesson, type Page, type PptxUploadRequest } from '../shared';
import { validLesson } from './course-lesson-editor';

export const PPTX_MAX_FILE_MIB = 40;
const PPTX_MAX_FILE_BYTES = PPTX_MAX_FILE_MIB * 1024 * 1024;
export const PPTX_POLL_LIMIT = 120;
const statuses = new Set(['queued', 'processing', 'ready', 'failed']);
const initialRejections: Partial<Record<number, readonly string[]>> = {
  400: ['BAD_REQUEST'], 401: ['UNAUTHENTICATED'], 403: ['FORBIDDEN', 'CSRF_FAILED'],
  404: ['NOT_FOUND'], 409: ['IDEMPOTENCY_CONFLICT', 'INVALID_STATE'], 413: ['PAYLOAD_TOO_LARGE', 'FILE_TOO_LARGE', 'BODY_TOO_LARGE'],
  415: ['UNSUPPORTED_MEDIA'], 422: ['VALIDATION_ERROR', 'INVALID_REFERENCE'], 428: ['PRECONDITION_REQUIRED'],
};
export function validatePptxFile(file: File | null) {
  if (!file) throw new Error('请选择要上传的 PPTX 文件');
  if (!/\.pptx$/i.test(file.name)) throw new Error('仅接受扩展名为 .pptx 的文件');
  if (file.size === 0) throw new Error('不能上传空文件');
  if (file.size > PPTX_MAX_FILE_BYTES) throw new Error(`文件上限为 ${PPTX_MAX_FILE_MIB} MiB，当前文件 ${file.size} 字节`);
  return file;
}
function validTask(value: ImportTask, id: string, lessonId: string) {
  if (!value || typeof value.id !== 'string' || !value.id || !!id && value.id !== id || value.lesson_id !== lessonId || !Number.isSafeInteger(value.version) || value.version < 1 ||
      !statuses.has(value.status) || typeof value.file_id !== 'string' || !value.file_id || !Array.isArray(value.ppt_page_ids) ||
      value.ppt_page_ids.some(pageId => typeof pageId !== 'string' || !pageId) || new Set(value.ppt_page_ids).size !== value.ppt_page_ids.length ||
      !(value.deck_id === null || typeof value.deck_id === 'string' && !!value.deck_id) ||
      !(value.deck_version === null || Number.isSafeInteger(value.deck_version) && value.deck_version >= 1) ||
      !(value.error_code === null || typeof value.error_code === 'string')) throw new Error('导入任务的 ID、课次归属或响应格式无效');
  if (value.status === 'ready' && (!value.deck_id || value.deck_version === null)) throw new Error('ready 任务缺少 deck ID 或版本');
  if (value.status === 'ready' && value.ppt_page_ids.length === 0) throw new Error('ready 任务的页清单为空，不能展示已核对预览');
  if (value.status === 'failed' && !value.error_code) throw new Error('failed 任务缺少后端错误码');
  return value;
}
function validFile(value: FileMetadata, task: ImportTask) {
  if (!value || value.id !== task.file_id || value.lesson_id !== task.lesson_id || !Number.isSafeInteger(value.version) || value.version < 1 ||
      typeof value.filename !== 'string' || typeof value.media_type !== 'string' || !Number.isSafeInteger(value.size_bytes) || value.size_bytes < 0 ||
      !/^[a-f0-9]{64}$/.test(value.sha256)) throw new Error('来源文件与任务的 ID、课次或元数据不匹配');
  return value;
}
function validPages(items: Page[], task: ImportTask, file: FileMetadata) {
  if (!task.deck_id || task.deck_version === null || items.length === 0 || items.length > 100) throw new Error('课件页目标无效，或 ready 页清单为空 / 超出上限');
  const ids = new Set<string>();
  items.forEach((page, index) => {
    if (!page || typeof page.id !== 'string' || !page.id || ids.has(page.id) || page.id !== task.ppt_page_ids[index] ||
        page.lesson_id !== task.lesson_id || page.deck_id !== task.deck_id || page.deck_version !== task.deck_version ||
        page.source_file_id !== file.id || page.page_number !== index + 1 || !Number.isSafeInteger(page.version) || page.version < 1 ||
        typeof page.text !== 'string' || !Array.isArray(page.regions) || page.regions.some(region => !region || typeof region.id !== 'string' ||
          typeof region.kind !== 'string' || typeof region.text !== 'string' || !Array.isArray(region.bbox) || region.bbox.length !== 4 || region.bbox.some(n => typeof n !== 'number' || !Number.isFinite(n)))) {
      throw new Error(`课件第 ${index + 1} 页的 ID、页序、课次、deck、来源或区块不匹配`);
    }
    ids.add(page.id);
  });
  if (ids.size !== task.ppt_page_ids.length) throw new Error('课件完整分页与 ready 任务的页 ID 列表不一致');
  return items;
}
export class PptxImportSession {
  private generation: number; private api?: ClassroomApi; private cid: string; private sourceLessonId: string; private courseId: string;
  readonly lessonId: string;
  private pollInterval: number;
  private pollLimit: number;
  private disposed = false; private sequence = 0; private abort?: AbortController; private timer?: ReturnType<typeof setTimeout>; private polls = 0;
  private verifyingUpload = false;
  private submittedFile: File | null = null;
  file: File | null = null; pendingUpload: PptxUploadRequest | null = null; task: ImportTask | null = null;
  source: FileMetadata | null = null; pages: Page[] | null = null; latestLesson: Lesson | null = null; manualTaskId = '';
  /** Last explicitly submitted query target; editing the input never changes it. */
  recoveryTaskId = '';
  busy = false; message = ''; error = ''; readNeeded = false;
  constructor(private controller: ClassroomController, private changed: () => void,
    { lessonId, pollInterval = 1000, pollLimit = PPTX_POLL_LIMIT }: { lessonId?: string; pollInterval?: number; pollLimit?: number } = {}) {
    const view = controller.getSnapshot();
    this.generation = view.generation; this.api = controller.api;
    this.cid = controller.classroomId; this.sourceLessonId = view.snapshot?.lesson_id ?? ''; this.courseId = view.snapshot?.course_id ?? '';
    this.lessonId = lessonId ?? this.sourceLessonId;
    this.pollInterval = pollInterval; this.pollLimit = pollLimit;
  }
  current() {
    const view = this.controller.getSnapshot();
    return !this.disposed && this.generation === view.generation && this.api === this.controller.api && this.cid === this.controller.classroomId &&
      this.sourceLessonId === (view.snapshot?.lesson_id ?? '') && this.courseId === (view.snapshot?.course_id ?? '');
  }
  private notify() { if (this.current()) this.changed(); }
  private allowed() { return this.api?.mode === 'persistent-development' && this.api.user === 'teacher-demo'; }
  get locked() { return !!this.pendingUpload; }
  get blocksTargetChange() { return this.locked || this.verifyingUpload; }
  get hasUnsubmittedFile() { return !!this.file && this.file !== this.submittedFile; }
  get needsRecovery() { return this.locked || this.readNeeded; }
  /** Only the fully verified 048DR ready projection may become a term-source target. */
  get verifiedSource() {
    const task = this.task;
    if (!this.current() || this.readNeeded || task?.status !== 'ready' || task.lesson_id !== this.lessonId || !task.deck_id || task.deck_version === null ||
        !this.source || !this.pages?.length || this.pages.length !== task.ppt_page_ids.length ||
        this.source.id !== task.file_id || this.source.lesson_id !== this.lessonId ||
        this.pages.some((page, index) => page.id !== task.ppt_page_ids[index] || page.lesson_id !== this.lessonId || page.deck_id !== task.deck_id || page.deck_version !== task.deck_version || page.source_file_id !== task.file_id)) return null;
    return { taskId: task.id, lessonId: this.lessonId, deckId: task.deck_id, deckVersion: task.deck_version, sourceFileId: this.source.id, pages: this.pages };
  }
  private begin() { this.abort?.abort(); clearTimeout(this.timer); this.timer = undefined; const abort = new AbortController(); this.abort = abort; return { sequence: ++this.sequence, signal: abort.signal }; }
  private valid(sequence: number, signal: AbortSignal) { return this.current() && sequence === this.sequence && !signal.aborted; }
  activate() { this.disposed = false; }
  dispose() { this.disposed = true; ++this.sequence; clearTimeout(this.timer); this.abort?.abort(); this.pendingUpload = null; }
  selectFile(file: File | null) {
    if (!this.current() || this.blocksTargetChange || this.busy) { this.message = '写入结果待核对，不能换文件或发起新上传'; this.notify(); return; }
    this.file = file; this.error = ''; this.message = file ? `已选择 ${file.name} · ${file.size} 字节；上传前会读取最新课次版本。` : ''; this.notify();
  }
  async upload() {
    if (!this.current() || this.busy || this.blocksTargetChange || !this.api || !this.allowed()) return;
    let file: File;
    try { file = validatePptxFile(this.file); } catch (error) { this.error = (error as Error).message; this.notify(); return; }
    const { sequence, signal } = this.begin(); this.busy = true; this.error = ''; this.readNeeded = false; this.message = '正在读取最新课次版本…'; this.notify();
    let request: PptxUploadRequest;
    try {
      const lesson = await this.api.lesson(this.lessonId, signal);
      if (!this.valid(sequence, signal)) return;
      validLesson(lesson, this.lessonId, this.courseId);
      request = this.api.preparePptxUpload(this.lessonId, file, lesson.version); this.pendingUpload = request;
      this.task = null; this.source = null; this.pages = null; this.recoveryTaskId = ''; this.polls = 0;
      this.message = `课次 v${lesson.version} 已核对，正在上传 ${file.name}…`; this.notify();
    } catch (error) { if (this.valid(sequence, signal)) { this.busy = false; this.error = `上传准备失败：${(error as Error).message}`; this.notify(); } return; }
    await this.performUpload(request, sequence, signal, false);
  }
  async retryOriginalUpload() {
    if (!this.current() || this.busy || !this.pendingUpload) return;
    const request = this.pendingUpload, { sequence, signal } = this.begin(); this.busy = true; this.error = ''; this.message = '正在使用原文件、原课次 CAS 和原幂等键重放上传…'; this.notify();
    await this.performUpload(request, sequence, signal, true);
  }
  private async performUpload(request: PptxUploadRequest, sequence: number, signal: AbortSignal, replay: boolean) {
    const api = this.api!;
    try {
      const result = validTask(await api.executePptxUpload(request, signal), '', this.lessonId);
      if (!this.valid(sequence, signal)) return;
      this.acceptTask(result); this.pendingUpload = null; this.readNeeded = true;
      this.verifyingUpload = true; this.submittedFile = request.file;
      this.message = `上传已由后端接收（HTTP 202），任务 ${result.id} 已入队；正在核对 worker 状态，尚未宣告 ready。`; this.error = ''; this.notify();
      await this.readTask(sequence, signal);
    } catch (error) {
      if (!this.valid(sequence, signal)) return; this.message = '';
      if (error instanceof ApiError && error.status === 409 && error.detail.code === 'VERSION_CONFLICT') {
        this.pendingUpload = null; this.error = `课次版本冲突（409）：${error.message}。未自动换版本重发；请核对最新课次后明确发起新上传。`;
        try {
          const latest = await api.lesson(this.lessonId, signal);
          if (this.valid(sequence, signal)) {
            validLesson(latest, this.lessonId, this.courseId);
            this.latestLesson = latest; this.error += ` 最新课次为 v${latest.version}。`;
          }
        }
        catch (readError) { if (this.valid(sequence, signal)) this.error += ` 最新课次读取失败：${(readError as Error).message}`; }
      } else if (!replay && error instanceof ApiError && initialRejections[error.status]?.includes(error.detail.code)) {
        this.pendingUpload = null; this.error = `上传请求被拒绝：${error.message}。可以核对文件后明确重新上传。`;
      } else {
        const reason = error instanceof NetworkError ? '网络失败，' : '';
        this.error = `${reason}上传结果未知：${(error as Error).message}。已锁定换文件和新上传，只能重放同一文件、元数据、CAS 与幂等键。`;
      }
    } finally { if (this.valid(sequence, signal)) { this.busy = false; this.notify(); } }
  }
  private acceptTask(value: ImportTask) {
    const previous = this.task;
    if (previous) {
      if (value.version < previous.version) return 'stale';
      if (value.file_id !== previous.file_id || value.deck_id !== previous.deck_id || value.deck_version !== previous.deck_version) throw new Error('同一任务的来源文件或 deck 引用发生变化');
      if (value.version === previous.version) {
        // queue.py increments version for every worker state transition, including retry to queued.
        // Idempotent JSONB replay may reorder object keys; compare every field by key, not wire order.
        const canonical = (item: ImportTask) => Object.keys(item).sort().map(key => [key, item[key as keyof ImportTask]]);
        if (JSON.stringify(canonical(value)) !== JSON.stringify(canonical(previous))) throw new Error('同版本任务的状态、时间或字段内容不一致');
        return 'same';
      }
    }
    this.task = value; this.source = null; this.pages = null; return 'changed';
  }
  updateManualTaskId(value: string) { if (!this.current() || this.blocksTargetChange || this.busy) return; this.manualTaskId = value; this.error = ''; this.notify(); }
  async restore(id = this.manualTaskId.trim()) {
    if (!this.current() || this.busy || this.blocksTargetChange || !this.api || !this.allowed()) return;
    if (!id) { this.error = '请输入当前课次的已知任务 ID'; this.notify(); return; }
    this.manualTaskId = id; this.recoveryTaskId = id; const { sequence, signal } = this.begin(); this.busy = true; this.error = ''; this.message = `正在按任务 ID ${id} 恢复…`;
    this.task = null; this.source = null; this.pages = null; this.readNeeded = true; this.polls = 0; this.notify(); await this.readTask(sequence, signal);
  }
  async refresh() {
    if (!this.current() || this.busy || this.locked || !(this.task || this.recoveryTaskId)) return;
    const { sequence, signal } = this.begin(); this.busy = true; this.error = ''; this.message = '正在刷新任务与课件…'; this.notify(); await this.readTask(sequence, signal);
  }
  private schedule(sequence: number, signal: AbortSignal) {
    if (!this.valid(sequence, signal) || this.task?.status !== 'queued' && this.task?.status !== 'processing') return;
    if (this.polls >= this.pollLimit) { this.readNeeded = true; this.error = `自动轮询已达 ${this.pollLimit} 次上限；任务 ID 已保留，可手动刷新。请确认本地 worker 已启动。`; this.notify(); return; }
    this.timer = setTimeout(() => { if (!this.valid(sequence, signal)) return; this.busy = true; this.notify(); void this.readTask(sequence, signal).finally(() => { if (this.valid(sequence, signal)) { this.busy = false; this.notify(); } }); }, this.pollInterval);
  }
  private async readTask(sequence: number, signal: AbortSignal) {
    try {
      const id = this.task?.id ?? this.recoveryTaskId;
      if (!id) throw new Error('缺少已明确提交的任务查询 ID');
      const value = validTask(await this.api!.importTask(id, signal), id, this.lessonId);
      if (!this.valid(sequence, signal)) return;
      this.polls++; const change = this.acceptTask(value);
      if (change === 'stale') { this.message = `已忽略任务 ${id} 的低版本响应 v${value.version}；保留当前 v${this.task!.version}。`; this.notify(); this.schedule(sequence, signal); return; }
      this.manualTaskId = value.id; this.recoveryTaskId = value.id; this.readNeeded = true;
      if (value.status === 'failed') {
        this.verifyingUpload = false; this.readNeeded = false; this.error = `解析失败：${value.error_code}。任务与源文件保留供核对，可明确选择新文件重新上传。`; this.message = `任务 ${value.id} · failed`; this.notify(); return;
      }
      if (value.status === 'ready') {
        if (change === 'changed' || !this.source || !this.pages) {
          this.message = '任务已 ready，正在核对来源文件与完整分页；页尚未核对完成。'; this.notify();
          const file = validFile(await this.api!.fileMetadata(value.file_id, signal), value); if (!this.valid(sequence, signal)) return;
          const result = await this.api!.importedPages(this.lessonId, value.deck_id!, value.deck_version!, signal); if (!this.valid(sequence, signal)) return;
          const pages = validPages(result.items, value, file); this.source = file; this.pages = pages;
        }
        this.verifyingUpload = false; this.readNeeded = false; this.error = ''; this.message = `任务 ${value.id} 已 ready，来源文件与 ${this.pages?.length ?? 0} 页有序内容核对完成。本次导入不会改变当前课堂冻结课件。`;
      } else { this.error = ''; this.message = `任务 ${value.id} · ${value.status} · v${value.version}；等待真实 worker 处理。若持续 queued，请检查本地开发配置及 worker 是否启动。`; }
      this.notify();
    } catch (error) {
      if (!this.valid(sequence, signal)) return; this.readNeeded = true;
      this.error = `${this.task ? '任务或课件' : '任务'}读取失败：${(error as Error).message}。任务 ID 与已核对内容已保留；恢复只发送 GET，不会新增上传。`; this.message = ''; this.notify(); return;
    } finally { if (this.valid(sequence, signal)) { this.busy = false; this.notify(); } }
    this.schedule(sequence, signal);
  }
  async copyTaskId() {
    if (!this.task) return;
    try { await navigator.clipboard.writeText(this.task.id); this.message = `任务 ID ${this.task.id} 已复制`; }
    catch (error) { this.error = `复制任务 ID 失败：${(error as Error).message}；可手动选择下方 ID。`; } this.notify();
  }
}

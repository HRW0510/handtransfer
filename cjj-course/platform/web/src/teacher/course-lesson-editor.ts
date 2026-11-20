import { ApiError, NetworkError, type ClassroomApi, type ClassroomController, type Course, type Lesson, type WriteRequest } from '../shared';

export type CourseLessonOperation = 'course' | 'createLesson' | 'editLesson';
export interface CourseLessonDraft { title: string; planned_minutes: string }
export type CourseLessonUpdate =
  | { operation: 'course'; written: Course; current: Course }
  | { operation: 'createLesson'; written: Lesson; current: Lesson; lessons: Lesson[]; course: Course }
  | { operation: 'editLesson'; written: Lesson; current: Lesson; lessons: Lesson[] };

type VerificationTarget = {
  operation: CourseLessonOperation; id: string; courseId: string; version: number;
  title: string; plannedMinutes: number | null; response: Course | Lesson;
};
type PendingSave = { stage: 'unknown'; request: WriteRequest; operation: CourseLessonOperation; courseId: string }
  | { stage: 'verification'; request: WriteRequest; operation: CourseLessonOperation; courseId: string; target: VerificationTarget };

const initialRejections: Partial<Record<number, readonly string[]>> = {
  400: ['BAD_REQUEST'], 401: ['UNAUTHENTICATED'], 403: ['FORBIDDEN', 'CSRF_FAILED'],
  404: ['NOT_FOUND'], 409: ['IDEMPOTENCY_CONFLICT', 'INVALID_STATE'], 415: ['UNSUPPORTED_MEDIA'],
  422: ['VALIDATION_ERROR', 'INVALID_REFERENCE'], 428: ['PRECONDITION_REQUIRED'],
};

function validEntity(value: Course | Lesson, id: string, version?: number) {
  if (!value || typeof value.id !== 'string' || !value.id || value.id !== id || !Number.isSafeInteger(value.version) || value.version < 1
    || (version !== undefined && value.version !== version) || typeof value.title !== 'string' || !value.title.trim()) {
    throw new Error('课程或课次响应的 ID、版本或标题无效');
  }
}
function validCourse(value: Course, id: string, version?: number) {
  validEntity(value, id, version);
  if (typeof value.owner_teacher_id !== 'string' || !value.owner_teacher_id) throw new Error('课程响应缺少 owner 教师');
}
export function validLesson(value: Lesson, id: string, courseId: string, version?: number) {
  validEntity(value, id, version);
  if (value.course_id !== courseId || !Number.isSafeInteger(value.planned_minutes) || value.planned_minutes < 1 || value.planned_minutes > 2147483647) {
    throw new Error('课次响应的课程归属或预计分钟数无效');
  }
}
function expectedVersion(request: WriteRequest) {
  const version = Number(request.ifMatch.slice(1, -1));
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('写入请求的 CAS 基线无效');
  return version + 1;
}

export function validateCourseTitle(title: string) {
  if (typeof title !== 'string' || !title.trim()) throw new Error('请填写非空课程名称');
  return { title };
}
export function validateLessonDraft(draft: CourseLessonDraft) {
  if (!draft || typeof draft !== 'object' || Object.keys(draft).some(key => key !== 'title' && key !== 'planned_minutes')) throw new Error('课次草稿包含未知字段');
  if (typeof draft.title !== 'string' || !draft.title.trim()) throw new Error('请填写非空课次标题');
  if (typeof draft.planned_minutes !== 'string' || !/^[1-9]\d*$/.test(draft.planned_minutes)) throw new Error('预计分钟数必须是正整数');
  const minutes = Number(draft.planned_minutes);
  if (!Number.isSafeInteger(minutes) || minutes > 2147483647) throw new Error('预计分钟数不能超过数据库整数上限 2147483647');
  return { title: draft.title, planned_minutes: minutes };
}
export const lessonDraftOf = (lesson: Lesson): CourseLessonDraft => ({ title: lesson.title, planned_minutes: String(lesson.planned_minutes) });

function verificationTarget(response: Course | Lesson, pending: Extract<PendingSave, { stage: 'unknown' }>): VerificationTarget {
  const version = pending.operation === 'createLesson' ? 1 : expectedVersion(pending.request);
  const body = JSON.parse(pending.request.body) as { title?: unknown; planned_minutes?: unknown };
  if (pending.operation === 'course') {
    const course = response as Course;
    validCourse(course, decodeURIComponent(pending.request.path.split('/')[2]), version);
    if (pending.request.path !== `/courses/${encodeURIComponent(course.id)}` || body.title !== course.title || Object.keys(body).join() !== 'title') throw new Error('课程写入响应与请求目标或标题不一致');
    return { operation: 'course', id: course.id, courseId: course.id, version, title: course.title, plannedMinutes: null, response: course };
  }
  const lesson = response as Lesson;
  const courseId = pending.courseId;
  validLesson(lesson, pending.operation === 'createLesson' ? lesson.id : decodeURIComponent(pending.request.path.split('/')[2]), courseId, version);
  const validPath = pending.operation === 'createLesson'
    ? pending.request.path === `/courses/${encodeURIComponent(courseId)}/lessons` && version === 1
    : pending.request.path === `/lessons/${encodeURIComponent(lesson.id)}`;
  if (!validPath || body.title !== lesson.title || body.planned_minutes !== lesson.planned_minutes || Object.keys(body).sort().join() !== 'planned_minutes,title') throw new Error('课次写入响应与请求目标或字段不一致');
  return { operation: pending.operation, id: lesson.id, courseId, version, title: lesson.title, plannedMinutes: lesson.planned_minutes, response: lesson };
}

function verifyCurrent(target: VerificationTarget, value: Course | Lesson) {
  if (target.operation === 'course') validCourse(value as Course, target.id);
  else validLesson(value as Lesson, target.id, target.courseId);
  if (value.version < target.version) throw new Error('当前 GET 版本早于可信写响应，保持待核对');
  if (value.version === target.version && (value.title !== target.title || (target.operation !== 'course' && (value as Lesson).planned_minutes !== target.plannedMinutes))) {
    throw new Error('当前 GET 与可信写响应的同版本字段不一致，保持待核对');
  }
  return value;
}

/** Course/lesson content writes never select, start or otherwise mutate the classroom snapshot. */
export class CourseLessonEditorSession {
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
  operation: CourseLessonOperation | null = null;
  targetId = '';
  baseVersion: number | null = null;
  draft: CourseLessonDraft | null = null;
  latest: Course | Lesson | null = null;
  message = '';
  error = '';
  get retry() { return this.pending?.request ?? null; }
  get needsVerification() { return this.pending?.stage === 'verification'; }
  get dirty() { return this.active && this.touched && !!this.draft && JSON.stringify(this.draft) !== this.savedBody; }
  constructor(private controller: ClassroomController, private changed: () => void,
    private onSaved: (update: CourseLessonUpdate, signal: AbortSignal) => Promise<void>) {
    this.generation = controller.getSnapshot().generation; this.api = controller.api; this.cid = controller.classroomId;
  }
  current() { return !this.disposed && this.generation === this.controller.getSnapshot().generation && this.api === this.controller.api && this.cid === this.controller.classroomId; }
  private notify() { if (this.current()) this.changed(); }
  private allowed() { return this.api?.mode === 'persistent-development' && this.api.user === 'teacher-demo'; }
  private begin() { this.abort?.abort(); const abort = new AbortController(); this.abort = abort; return { sequence: ++this.sequence, signal: abort.signal }; }
  private valid(sequence: number, signal: AbortSignal) { return this.current() && sequence === this.sequence && !signal.aborted; }
  private blockPending() {
    if (!this.retry) return false;
    this.message = this.needsVerification ? '写入已返回，请重试课程课次核对' : '结果待核对，请使用原课程课次请求重试';
    this.notify(); return true;
  }
  activate() { this.disposed = false; }
  dispose() { this.disposed = true; ++this.sequence; this.abort?.abort(); this.pending = null; }
  close() {
    if (this.blockPending()) return;
    ++this.sequence; this.abort?.abort(); this.active = false; this.loading = false; this.busy = false; this.operation = null; this.targetId = '';
    this.baseVersion = null; this.draft = null; this.touched = false; this.latest = null; this.message = ''; this.error = ''; this.notify();
  }
  private open(operation: CourseLessonOperation, targetId: string) {
    this.active = true; this.loading = true; this.busy = false; this.operation = operation; this.targetId = targetId;
    this.baseVersion = null; this.draft = null; this.latest = null; this.touched = false; this.message = ''; this.error = ''; this.notify();
  }
  async editCourse(courseId: string) {
    if (this.blockPending() || !this.allowed() || !this.api) return;
    const { sequence, signal } = this.begin(); this.open('course', courseId);
    try {
      const course = await this.api.course(courseId, signal);
      if (!this.valid(sequence, signal)) return;
      validCourse(course, courseId);
      if (course.owner_teacher_id !== this.api.identity.value) throw new Error('当前教师不是该课程 owner，不能编辑');
      this.draft = { title: course.title, planned_minutes: '' }; this.savedBody = JSON.stringify(this.draft); this.baseVersion = course.version;
      this.message = `已读取当前课程 v${course.version}；保存只修改课程名称。`;
    } catch (error) { if (this.valid(sequence, signal)) this.error = `读取当前课程失败：${(error as Error).message}`; }
    finally { if (this.valid(sequence, signal)) { this.loading = false; this.notify(); } }
  }
  beginNewLesson() {
    if (this.blockPending() || !this.allowed()) return;
    this.begin(); this.open('createLesson', ''); this.loading = false;
    this.draft = { title: '', planned_minutes: '45' }; this.savedBody = JSON.stringify(this.draft);
    this.message = '新建课次只加入当前课程，不切换当前授课课次。'; this.notify();
  }
  async editLesson(id: string, courseId: string) {
    if (this.blockPending() || !this.allowed() || !this.api) return;
    const { sequence, signal } = this.begin(); this.open('editLesson', id);
    try {
      const lesson = await this.api.lesson(id, signal);
      if (!this.valid(sequence, signal)) return;
      validLesson(lesson, id, courseId);
      this.draft = lessonDraftOf(lesson); this.savedBody = JSON.stringify(this.draft); this.baseVersion = lesson.version;
      this.message = `编辑目标：${lesson.id} · 当前 v${lesson.version}；不会改变课堂快照的授课课次。`;
    } catch (error) { if (this.valid(sequence, signal)) this.error = `读取所选课次失败：${(error as Error).message}`; }
    finally { if (this.valid(sequence, signal)) { this.loading = false; this.notify(); } }
  }
  update(patch: Partial<CourseLessonDraft>) {
    if (this.blockPending()) return;
    if (this.draft && !this.busy) { this.draft = { ...this.draft, ...patch }; this.touched = true; this.error = ''; this.notify(); }
  }
  confirmDiscard() { return !this.blockPending() && (!this.dirty || window.confirm('当前课程或课次草稿尚未保存，确定放弃未保存修改？')); }
  async save(courseId: string) {
    if (this.blockPending() || !this.current() || this.busy || !this.draft || !this.operation || !this.api || !this.allowed()) return;
    const operation = this.operation;
    let body: { title: string; planned_minutes?: number };
    try { body = operation === 'course' ? validateCourseTitle(this.draft.title) : validateLessonDraft(this.draft); }
    catch (error) { this.error = (error as Error).message; this.notify(); return; }
    const { sequence, signal } = this.begin(); this.busy = true; this.error = '';
    this.message = operation === 'createLesson' ? '正在读取最新父课程版本…' : '正在使用草稿打开时的版本准备写入…'; this.notify();
    let request: WriteRequest;
    try {
      if (operation === 'createLesson') {
        // Only lesson creation takes a fresh parent CAS. Retries never enter this branch.
        const course = await this.api.course(courseId, signal);
        if (!this.valid(sequence, signal)) return;
        validCourse(course, courseId);
        if (course.owner_teacher_id !== this.api.identity.value) throw new Error('当前教师不是该课程 owner，不能写入');
        request = this.api.prepareLessonCreate(courseId, { title: body.title, planned_minutes: body.planned_minutes! }, course.version);
      } else if (operation === 'course') {
        if (this.baseVersion === null || this.targetId !== courseId) throw new Error('缺少已加载的课程 CAS 基线');
        request = this.api.prepareCourseEdit(courseId, { title: body.title }, this.baseVersion);
      } else {
        if (this.baseVersion === null || !this.targetId) throw new Error('缺少已加载的课次 CAS 基线');
        request = this.api.prepareLessonEdit(this.targetId, { title: body.title, planned_minutes: body.planned_minutes! }, this.baseVersion);
      }
      if (!this.api.owns(request)) throw new Error('写请求的课堂作用域不一致');
    } catch (error) {
      if (!this.valid(sequence, signal)) return;
      this.message = ''; this.error = `保存准备失败：${(error as Error).message}`; this.busy = false; this.notify(); return;
    }
    this.pending = { stage: 'unknown', request, operation, courseId };
    await this.perform(this.pending, sequence, signal, false);
  }
  async retryOriginal() {
    if (!this.current() || this.busy || !this.pending) return;
    const pending = this.pending, { sequence, signal } = this.begin(); this.busy = true; this.error = '';
    this.message = this.needsVerification ? '正在重试课程课次核对…' : '正在使用完整原课程课次请求重试…'; this.notify();
    await this.perform(pending, sequence, signal, true);
  }
  private async readLessons(courseId: string, target: VerificationTarget, signal: AbortSignal) {
    const result = await this.api!.lessons(courseId, signal);
    if (result.items.some(lesson => lesson.course_id !== courseId)) throw new Error('课次列表包含其他课程条目');
    for (const lesson of result.items) validLesson(lesson, lesson.id, courseId);
    const item = result.items.find(lesson => lesson.id === target.id);
    if (!item || item.version < target.version) throw new Error('课次列表未包含可信写响应的 ID 与版本');
    return result.items;
  }
  private async perform(pending: PendingSave, sequence: number, signal: AbortSignal, replay: boolean) {
    const api = this.api!;
    try {
      if (pending.stage === 'unknown') {
        const result = await api.execute<Course | Lesson>(pending.request, signal);
        if (!this.valid(sequence, signal)) return;
        pending = { stage: 'verification', request: pending.request, operation: pending.operation, courseId: pending.courseId, target: verificationTarget(result, pending) };
        this.pending = pending;
      }
      const target = pending.target;
      this.message = '写入已返回，正在 GET 当前版本核对…'; this.notify();
      const current = target.operation === 'course' ? await api.course(target.id, signal) : await api.lesson(target.id, signal);
      if (!this.valid(sequence, signal)) return;
      verifyCurrent(target, current);
      let update: CourseLessonUpdate;
      if (target.operation === 'course') update = { operation: 'course', written: target.response as Course, current: current as Course };
      else if (target.operation === 'createLesson') {
        this.message = '课次当前版本已核对，正在刷新课次列表与课程版本…'; this.notify();
        const lessons = await this.readLessons(target.courseId, target, signal);
        const course = await api.course(target.courseId, signal);
        if (!this.valid(sequence, signal)) return;
        validCourse(course, target.courseId);
        update = { operation: 'createLesson', written: target.response as Lesson, current: current as Lesson, lessons, course };
      } else {
        this.message = '课次当前版本已核对，正在刷新当前课程课次列表…'; this.notify();
        const lessons = await this.readLessons(target.courseId, target, signal);
        update = { operation: 'editLesson', written: target.response as Lesson, current: current as Lesson, lessons };
      }
      await this.onSaved(update, signal);
      if (!this.valid(sequence, signal)) return;
      const latest = update.current;
      this.active = true; this.operation = target.operation === 'createLesson' ? 'editLesson' : target.operation; this.targetId = target.id;
      this.baseVersion = latest.version; this.draft = target.operation === 'course' ? { title: latest.title, planned_minutes: '' } : lessonDraftOf(latest as Lesson);
      this.savedBody = JSON.stringify(this.draft); this.touched = false; this.pending = null; this.latest = latest; this.error = '';
      this.message = current.version > target.version
        ? `本次写入 v${target.version} 已取得可信响应；当前版本已推进至 v${current.version}，界面已按最新 GET 更新。`
        : `${target.operation === 'course' ? '课程' : '课次'} v${target.version} 已持久化并通过当前 GET 核对；当前授课课次未切换。`;
    } catch (error) {
      if (!this.valid(sequence, signal)) return;
      this.message = '';
      if (pending.stage === 'verification') this.error = `写入已返回，核对未完成（核对失败）：${(error as Error).message}。草稿、可信写响应与保存目标已保留，请重试课程课次核对。`;
      else if (error instanceof ApiError && error.status === 409 && error.detail.code === 'VERSION_CONFLICT') {
        this.pending = null; this.latest = null;
        this.error = `保存冲突（409）：${error.message}。未自动覆盖或重发；草稿与编辑基线保留，请人工核对最新版本。`;
        try {
          const latest = pending.operation === 'editLesson' ? await api.lesson(this.targetId, signal) : await api.course(decodeURIComponent(pending.request.path.split('/')[2]), signal);
          if (this.valid(sequence, signal)) {
            if (pending.operation === 'editLesson') validLesson(latest as Lesson, this.targetId, pending.courseId);
            this.latest = latest; this.error += ` 已读取最新${pending.operation === 'editLesson' ? '课次' : '课程'} v${latest.version}供核对。`;
          }
        } catch (readError) { if (this.valid(sequence, signal)) this.error += ` 最新版本读取失败：${(readError as Error).message}`; }
      } else if (!replay && error instanceof ApiError && initialRejections[error.status]?.includes(error.detail.code)) {
        this.pending = null; this.error = `保存请求被拒绝：${error.message}。草稿已保留，可修正后重新保存。`;
      } else {
        const invalidSuccess = error instanceof ApiError && error.status >= 200 && error.status < 300 && error.detail.code === 'INVALID_RESPONSE';
        const reason = error instanceof NetworkError ? '网络失败，' : invalidSuccess ? '成功响应无法解析，' : '';
        this.error = `${reason}写入结果未知：${(error as Error).message}。草稿与完整原请求已保留。`;
      }
    } finally { if (this.valid(sequence, signal)) { this.busy = false; this.notify(); } }
  }
}

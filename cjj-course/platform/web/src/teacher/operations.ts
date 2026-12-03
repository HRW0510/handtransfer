import { ApiError, classroomEnvironment, NetworkError, type ClassroomController, type ClassroomView, type WriteRequest, type Quiz } from '../shared';

export function permissions(view: ClassroomView, teacher: boolean, busy: boolean) {
  const s = view.snapshot;
  const ready = teacher && !busy && !!s && (view.connection === 'connected' || view.connection === 'ended' || (view.connection === 'waiting' && s.status === 'not_started'));
  return { start: ready && s?.status === 'not_started', live: ready && s?.status === 'live', ready };
}
export const quizKey = (q: Quiz) => JSON.stringify([q.id, q.version]);
export const selectedVersion = (quizzes: Quiz[], key: string) => quizzes.find(q => quizKey(q) === key);

/** One mounted identity/classroom generation; retains the entire original write on network failure. */
export class TeacherOperations {
  private generation: number;
  private api;
  private cid: string;
  private disposed = false;
  busy = false;
  retry: WriteRequest | null = null;
  message = '';
  private after?: () => Promise<void>;
  constructor(private controller: ClassroomController, private changed: () => void) {
    this.generation = controller.getSnapshot().generation;
    this.api = controller.api;
    this.cid = controller.classroomId;
  }
  current() { return !this.disposed && this.generation === this.controller.getSnapshot().generation && this.api === this.controller.api && this.cid === this.controller.classroomId; }
  activate() { this.disposed = false; }
  dispose() { this.disposed = true; this.retry = null; }
  async send(request: WriteRequest, after?: () => Promise<void>) {
    if (!this.current() || this.busy) return;
    this.busy = true; this.retry = null; this.message = '提交中…'; this.changed();
    try {
      await this.controller.execute(request);
      if (!this.current()) return;
      this.message = '服务端已接受，正在核对最新数据…'; this.changed();
      await after?.();
      if (this.current()) this.message = request.method === 'PATCH' ? '处理成功，已重新读取并验证。' : classroomEnvironment(this.api?.mode).operationSuccess;
    } catch (error) {
      if (!this.current()) return;
      this.message = `操作失败：${(error as Error).message}`;
      if (error instanceof NetworkError) { this.retry = request; this.after = after; }
      if (error instanceof ApiError && error.status === 409) {
        this.message += '。冲突后已请求刷新；输入保留，请核对后手动操作。';
        try { await after?.(); } catch { /* Keep original conflict and user input. */ }
      }
    } finally { if (this.current()) { this.busy = false; this.changed(); } }
  }
  retryOriginal() { if (this.current() && this.retry) return this.send(this.retry, this.after); }
}

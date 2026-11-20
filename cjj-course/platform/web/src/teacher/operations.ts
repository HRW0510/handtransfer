import { ApiError, classroomEnvironment, NetworkError, parseEvent, parseSnapshot,
  type ClassroomController, type ClassroomView, type Deck, type Quiz, type Snapshot, type WriteRequest } from '../shared';

export function permissions(view: ClassroomView, teacher: boolean, busy: boolean) {
  const s = view.snapshot;
  const ready = teacher && !busy && !!s && (view.connection === 'connected' || view.connection === 'ended' || (view.connection === 'waiting' && s.status === 'not_started'));
  return { start: ready && s?.status === 'not_started', live: ready && s?.status === 'live', ready };
}
export const quizKey = (q: Quiz) => JSON.stringify([q.id, q.version]);
export const selectedVersion = (quizzes: Quiz[], key: string) => quizzes.find(q => quizKey(q) === key);

export function quizCompatibility(snapshot: Snapshot | null, deck?: Deck, quiz?: Quiz) {
  if (!snapshot || !deck || !quiz || quiz.lesson_id !== snapshot.lesson_id ||
      deck.deck_id !== snapshot.deck_id || deck.deck_version !== snapshot.deck_version ||
      deck.next_cursor !== null || !Array.isArray(deck.items) ||
      deck.items.some(page => page.lesson_id !== snapshot.lesson_id ||
        page.deck_id !== snapshot.deck_id || page.deck_version !== snapshot.deck_version) ||
      !Array.isArray(quiz.ppt_page_ids)) return 'unverified';
  const pageIds = new Set(deck.items.map(page => page.id));
  return quiz.ppt_page_ids.every(id => pageIds.has(id)) ? 'compatible' : 'other-deck';
}

function sameLivePage(original: Snapshot, latest: Snapshot) {
  return latest.status === 'live' && latest.classroom_id === original.classroom_id &&
    latest.course_id === original.course_id && latest.lesson_id === original.lesson_id &&
    latest.deck_id === original.deck_id && latest.deck_version === original.deck_version &&
    latest.current_ppt_page_id === original.current_ppt_page_id && latest.term_pack_id === original.term_pack_id &&
    latest.started_at === original.started_at && latest.ended_at === original.ended_at &&
    latest.active_quiz_id === original.active_quiz_id && latest.active_quiz_version === original.active_quiz_version &&
    latest.active_publication_id === original.active_publication_id;
}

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
  send(request: WriteRequest, after?: () => Promise<void>) {
    return this.run(request, after);
  }
  publishQuiz(quiz: Quiz, deck: Deck | undefined, version: number) {
    const view = this.controller.getSnapshot(), api = this.api;
    if (!api || !this.current() || !permissions(view, api.user === 'teacher-demo', this.busy || !!this.retry).live ||
        view.snapshot?.classroom_id !== this.cid || view.snapshot.active_quiz_id ||
        quizCompatibility(view.snapshot, deck, quiz) !== 'compatible') return;
    return this.send(api.prepare(this.cid, 'quizzes/publish', { quiz_id: quiz.id, quiz_version: quiz.version }, version));
  }
  turnPage(target: string, original: Snapshot, deck: Deck) {
    const api = this.api;
    if (!api || !this.current() || original.classroom_id !== this.cid || original.status !== 'live') return;
    const body = { ppt_page_id: target };
    const request = api.prepare(this.cid, 'page', body, original.version);
    const inDeck = (id: string) => deck.items.some(page => page.id === id && page.lesson_id === original.lesson_id &&
      page.deck_id === original.deck_id && page.deck_version === original.deck_version);
    const mayRecover = api.mode === 'persistent-development' && api.identity.value === 'teacher-010c' &&
      deck.deck_id === original.deck_id && deck.deck_version === original.deck_version &&
      target !== original.current_ppt_page_id && inDeck(original.current_ppt_page_id) && inDeck(target);
    return this.run(request, undefined, mayRecover ? async () => {
      const version = await this.captionOnlyVersion(original);
      if (version !== undefined && this.current()) return api.prepare(this.cid, 'page', body, version);
    } : undefined);
  }
  private async captionOnlyVersion(original: Snapshot) {
    try {
      const { batch, snapshot } = await this.controller.readConflictEvidence(original.version);
      if (!this.current() || !batch || typeof batch !== 'object' || !('snapshot' in batch) ||
          batch.snapshot !== null || !('events' in batch) || !Array.isArray(batch.events) || !batch.events.length) return;
      const latest = parseSnapshot(snapshot, this.cid);
      const visible = this.controller.getSnapshot().snapshot;
      if (!sameLivePage(original, latest) || latest.version !== original.version + batch.events.length ||
          !visible || visible.version < original.version || visible.version > latest.version || !sameLivePage(original, visible)) return;
      const captionIds = new Set(original.captions.map(caption => caption.id));
      const eventIds = new Set<string>();
      const captions = new Map(latest.captions.map(caption => [caption.id, caption]));
      for (const [index, raw] of batch.events.entries()) {
        const event = parseEvent(raw, this.cid);
        if (event.seq !== original.version + index + 1 || event.type !== 'caption_appended' || eventIds.has(event.event_id)) return;
        const { caption } = event.payload;
        const saved = captions.get(caption.id);
        if (captionIds.has(caption.id) || caption.ppt_page_id !== original.current_ppt_page_id ||
            !saved || saved.text_version !== caption.text_version || saved.text !== caption.text ||
            saved.ppt_page_id !== caption.ppt_page_id) return;
        captionIds.add(caption.id);
        eventIds.add(event.event_id);
      }
      if (captions.size === captionIds.size && latest.captions.length === captions.size &&
          [...captionIds].every(id => captions.has(id))) return latest.version;
    } catch { /* Inconclusive evidence uses the existing manual conflict path. */ }
  }
  private async run(request: WriteRequest, after?: () => Promise<void>, recoverPage?: () => Promise<WriteRequest | undefined>) {
    if (!this.current() || this.busy) return;
    this.busy = true; this.retry = null; this.message = '提交中…'; this.changed();
    try {
      try {
        await this.controller.execute(request);
      } catch (error) {
        if (!this.current() || !recoverPage || !(error instanceof ApiError) || !error.verified ||
            error.status !== 409 || error.detail.code !== 'VERSION_CONFLICT') throw error;
        const next = await recoverPage();
        if (!next || !this.current()) throw error;
        request = next;
        await this.controller.execute(request);
      }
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

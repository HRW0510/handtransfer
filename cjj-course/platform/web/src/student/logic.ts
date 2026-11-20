import { ApiError, classroomEnvironment, NetworkError, modeOf, type ClassroomView, type ClientMode, type Snapshot, type TermPack, type WriteRequest } from '../shared';

export type Entry = TermPack['entries'][number];
export const termLabel = (entry: Entry) => entry.sources.find(s => s.quote.trim())?.quote || entry.term_id;
export const explanation = (entry: Entry) => entry.explanation_review === 'confirmed' ? entry.explanation : '该术语解释待确认';
export function pageExplanations(pack: TermPack, snapshot: Snapshot) {
  const terms = new Map<string, { entry: Entry; quote: string }>();
  if (pack.id !== snapshot.term_pack_id || pack.classroom_id !== snapshot.classroom_id) return [];
  for (const entry of pack.entries) {
    if (entry.explanation_review !== 'confirmed' || !entry.explanation.trim() || terms.has(entry.term_id)) continue;
    const source = entry.sources.find(source => source.ppt_page_id === snapshot.current_ppt_page_id &&
      source.deck_version === snapshot.deck_version && source.quote.trim());
    if (source) terms.set(entry.term_id, { entry, quote: source.quote });
  }
  return [...terms.values()];
}

export function termSignCoverage({ status, resource_id, resource_version, review }: Entry['sign_resource']) {
  if (status === 'available' && resource_id && resource_version) {
    return review === 'confirmed' ? '手语资源已确认' : '手语资源待确认';
  }
  return status === 'pending' ? '手语资源待确认' : '暂无已确认手语资源';
}

export const isCurrent = (view: ClassroomView) => !!view.snapshot && (['connected', 'ended'].includes(view.connection) || view.connection === 'waiting' && view.snapshot.status === 'not_started');
export const studentMode = (view: ClassroomView) => isCurrent(view) ? modeOf(view.snapshot!) : 'recovering';
export const practiceKey = (s: Snapshot, user: string) => JSON.stringify([s.classroom_id, user, s.active_publication_id]);
export function toggleStep(records: Record<string, string[]>, key: string, step: string) {
  const prior = records[key] || [];
  return { ...records, [key]: prior.includes(step) ? prior.filter(x => x !== step) : [...prior, step] };
}
export function elapsed(s: Snapshot, now: number) {
  const seconds = s.started_at ? Math.max(0, Math.floor(((s.ended_at ? Date.parse(s.ended_at) : now) - Date.parse(s.started_at)) / 1000)) : 0;
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
export interface Rect { x: number; y: number; w: number; h: number }
export function constrain(r: Rect, width: number, height: number): Rect {
  const w = Math.min(Math.max(100, r.w), width / 2), h = Math.min(Math.max(70, r.h), height / 2);
  return { w, h, x: Math.max(0, Math.min(r.x, width - w)), y: Math.max(0, Math.min(r.y, height - h)) };
}
export const dragged = (dx: number, dy: number) => Math.hypot(dx, dy) > 4;
export function gesture(r: Rect, dx: number, dy: number, edge: string, width: number, height: number): Rect {
  if (!edge) return constrain({ ...r, x: r.x + dx, y: r.y + dy }, width, height);
  let { x, y, w, h } = r;
  if (edge.includes('e')) w += dx;
  if (edge.includes('s')) h += dy;
  if (edge.includes('w')) { const right = x + w; w = Math.min(Math.max(100, w - dx), width / 2, right); x = right - w; }
  if (edge.includes('n')) { const bottom = y + h; h = Math.min(Math.max(70, h - dy), height / 2, bottom); y = bottom - h; }
  return constrain({ x, y, w, h }, width, height);
}

export interface FeedbackState { text: string; message: string; busy: boolean; retry: WriteRequest | null }
/** Owns a draft for one identity/generation. Failed writes retain the immutable request. */
export class FeedbackDraft {
  private state: FeedbackState = { text: '', message: '', busy: false, retry: null };
  private listeners = new Set<() => void>();
  private disposed = false;
  constructor(private execute: (request: WriteRequest) => Promise<unknown>, private mode: ClientMode | undefined = 'mock') {}
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  dispose() { this.disposed = true; }
  private update(patch: Partial<FeedbackState>) { if (!this.disposed) { this.state = { ...this.state, ...patch }; this.listeners.forEach(fn => fn()); } }
  edit(text: string) { this.update({ text }); }
  async send(request: WriteRequest) {
    if (this.state.busy || this.disposed) return;
    this.update({ busy: true, message: '', retry: null });
    try { await this.execute(request); this.update({ text: '', message: classroomEnvironment(this.mode).feedbackSuccess, busy: false, retry: null }); }
    catch (e) { this.update({ busy: false, retry: e instanceof NetworkError ? request : null, message: e instanceof ApiError && e.status === 409 ? '反馈冲突，已请求刷新。请核对关联内容后重新提交；不会自动重发。' : (e as Error).message }); }
  }
}

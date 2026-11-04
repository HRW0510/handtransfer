import type { BusinessEvent, Snapshot } from './types';
import { parseEvent, parseSnapshot, ProtocolError } from './validation';

export function applyEvent(state: Snapshot, e: BusinessEvent): Snapshot {
  const s = structuredClone(state);
  switch (e.type) {
    case 'classroom_started': s.status = 'live'; s.started_at = e.payload.started_at; break;
    case 'page_changed': s.current_ppt_page_id = e.payload.ppt_page_id; break;
    case 'quiz_published': s.active_quiz = e.payload.quiz; s.active_quiz_id = e.payload.quiz.id; s.active_quiz_version = e.payload.quiz.version; s.active_publication_id = e.payload.publication_id; break;
    case 'quiz_closed': s.active_quiz = null; s.active_quiz_id = null; s.active_quiz_version = null; s.active_publication_id = null; break;
    case 'classroom_ended': s.status = 'ended'; s.ended_at = e.payload.ended_at; break;
    case 'caption_appended': case 'caption_revised': {
      const c = e.payload.caption, old = s.captions.find(x => x.id === c.id);
      if (old && c.text_version <= old.text_version) throw new ProtocolError('字幕修订版本倒退，请重新同步');
      s.captions = s.captions.filter(x => x.id !== c.id).concat(c); break;
    }
    case 'sign_updated': {
      const c = s.captions.find(x => x.id === e.payload.caption_id);
      if (c && c.text_version === e.payload.text_version) c.sign = e.payload.sign;
      break;
    }
  }
  s.last_seq = e.seq; s.version = e.version; s.server_time = e.occurred_at; s.term_usage = e.payload.term_usage;
  return parseSnapshot(s, s.classroom_id);
}

/** A protocol fault remains latched until a valid snapshot is accepted. */
export class ClassroomConsumer {
  state: Snapshot;
  needsSnapshot = false;
  forced = false;
  error: string | null = null;
  private pending = new Map<number, BusinessEvent>();
  private ids = new Map<number, string>();
  constructor(snapshot: unknown, readonly generation: number, readonly classroomId: string) { this.state = parseSnapshot(snapshot, classroomId); }
  fault(message: string) { this.forced = true; this.needsSnapshot = true; this.error = message; }
  snapshot(value: unknown, generation: number): boolean {
    if (generation !== this.generation) return false;
    try {
      const next = parseSnapshot(value, this.classroomId);
      if (next.last_seq < this.state.last_seq || next.version < this.state.version) throw new ProtocolError('快照版本过旧，继续恢复');
      this.state = next; this.pending.clear(); this.ids.clear(); this.forced = false; this.needsSnapshot = false; this.error = null; return true;
    } catch (e) { this.fault((e as Error).message); return false; }
  }
  receive(value: unknown, generation: number) {
    if (generation !== this.generation) return;
    try {
      const e = parseEvent(value, this.classroomId);
      if (e.type === 'classroom_snapshot') { this.snapshot(e.payload, generation); return; }
      if (this.forced) return;
      if (this.ids.has(e.seq) && this.ids.get(e.seq) !== e.event_id) throw new ProtocolError('事件序号冲突，必须恢复快照');
      this.ids.set(e.seq, e.event_id);
      if (e.seq <= this.state.last_seq) return;
      this.pending.set(e.seq, e);
      if (this.pending.size > 256) throw new ProtocolError('事件缺口过大，恢复快照');
      while (this.pending.has(this.state.last_seq + 1)) {
        const next = this.pending.get(this.state.last_seq + 1)!;
        this.state = applyEvent(this.state, next); this.pending.delete(next.seq);
      }
      this.needsSnapshot = this.pending.size > 0;
      this.error = this.needsSnapshot ? '事件存在缺口，正在补齐' : null;
    } catch (e) { this.fault((e as Error).message); }
  }
}

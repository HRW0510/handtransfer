import type { Snapshot, ClassroomEvent } from './types';
type Obj = Record<string, any>;
const obj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown) => typeof v === 'string' && v.length > 0;
const integer = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && (v as number) >= min;
const nullable = (v: unknown) => v === null || str(v);
const array = (v: unknown, check: (x: any) => boolean) => Array.isArray(v) && v.every(check);
const usage = (v: unknown) => array(v, x => obj(x) && str(x.term_id) && ['unseen', 'current', 'seen'].includes(x.state));
const entity = (v: unknown): v is Obj => obj(v) && str(v.id) && integer(v.version, 1) && str(v.created_at) && str(v.updated_at);
const quiz = (v: unknown) => entity(v) && str(v.lesson_id) && str(v.title) && typeof v.instruction === 'string' && typeof v.content === 'string' && typeof v.code === 'string' && array(v.steps, x => obj(x) && str(x.id) && str(x.text)) && array(v.ppt_page_ids, str);
const sign = (v: unknown) => obj(v) && ['missing','pending','available','failed','text_only'].includes(v.status) && integer(v.source_text_version, 1) && nullable(v.resource_id) && (v.resource_version === null || integer(v.resource_version, 1)) && nullable(v.error_code) && (v.status !== 'available' || (str(v.resource_id) && integer(v.resource_version, 1)));
const caption = (v: unknown, cid: string) => entity(v) && v.classroom_id === cid && nullable(v.ppt_page_id) && str(v.text) && integer(v.text_version, 1) && array(v.term_refs, x => obj(x) && str(x.term_id) && integer(x.term_version, 1)) && sign(v.sign) && v.sign.source_text_version === v.text_version;
export class ProtocolError extends Error { constructor(message = '课堂数据格式异常，请重新同步快照') { super(message); } }
export function parseSnapshot(v: unknown, cid: string): Snapshot {
  if (!obj(v) || v.classroom_id !== cid || !['not_started','live','ended'].includes(v.status) ||
    !integer(v.last_seq) || v.version !== v.last_seq || !integer(v.version) ||
    !['course_id','lesson_id','deck_id','current_ppt_page_id','term_pack_id','server_time'].every(k => str(v[k])) ||
    !integer(v.deck_version, 1) || !nullable(v.started_at) || !nullable(v.ended_at) || !usage(v.term_usage) || !array(v.captions, x => caption(x, cid))) throw new ProtocolError();
  const empty = v.active_quiz_id === null && v.active_quiz_version === null && v.active_publication_id === null && v.active_quiz === null;
  const active = v.status === 'live' && str(v.active_publication_id) && quiz(v.active_quiz) && v.active_quiz_id === v.active_quiz.id && v.active_quiz_version === v.active_quiz.version && v.active_quiz.lesson_id === v.lesson_id;
  if (!(empty || active) || (v.status !== 'not_started' && !str(v.started_at)) || (v.status === 'ended' && !str(v.ended_at))) throw new ProtocolError();
  return structuredClone(v) as Snapshot;
}
export function parseEvent(v: unknown, cid: string): ClassroomEvent {
  if (!obj(v) || v.classroom_id !== cid || !str(v.event_id) || !str(v.occurred_at) || !integer(v.seq) || !integer(v.version) || v.version !== v.seq || !obj(v.payload)) throw new ProtocolError();
  const p = v.payload;
  if (v.type === 'classroom_snapshot') {
    const s = parseSnapshot(p, cid);
    if (s.last_seq !== v.seq) throw new ProtocolError();
  } else {
    if (v.seq < 1 || !usage(p.term_usage)) throw new ProtocolError();
    const valid: Record<string, () => boolean> = {
      classroom_started: () => p.status === 'live' && str(p.started_at),
      classroom_ended: () => p.status === 'ended' && str(p.ended_at),
      page_changed: () => str(p.ppt_page_id),
      quiz_published: () => str(p.publication_id) && quiz(p.quiz),
      quiz_closed: () => str(p.publication_id) && str(p.quiz_id) && ['teacher_closed','classroom_ended'].includes(p.reason),
      caption_appended: () => caption(p.caption, cid), caption_revised: () => caption(p.caption, cid),
      sign_updated: () => str(p.caption_id) && integer(p.text_version, 1) && sign(p.sign) && p.sign.source_text_version === p.text_version,
    };
    if (!valid[v.type]?.()) throw new ProtocolError();
  }
  return structuredClone(v) as ClassroomEvent;
}

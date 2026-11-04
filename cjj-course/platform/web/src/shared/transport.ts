import type { ClassroomApi } from './api';
/** Transport replacement must preserve snapshot-first and cursor replay. No WS in 010A. */
export interface ClassroomTransport {
  snapshot(classroomId: string, signal: AbortSignal): Promise<unknown>;
  events(classroomId: string, afterSeq: number, signal: AbortSignal): Promise<unknown>;
}
export class HttpPollingTransport implements ClassroomTransport {
  constructor(private api: ClassroomApi) {}
  snapshot(cid: string, signal: AbortSignal) { return this.api.snapshot(cid, signal); }
  events(cid: string, after: number, signal: AbortSignal) { return this.api.events(cid, after, signal); }
}

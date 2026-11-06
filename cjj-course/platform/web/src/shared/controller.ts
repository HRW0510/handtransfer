import { ApiError, ClassroomApi, NetworkError, type ClientMode, type WriteRequest } from './api';
import { ClassroomConsumer } from './reducer';
import type { MockUser, Snapshot } from './types';
import { HttpPollingTransport, type ClassroomTransport } from './transport';
import { ProtocolError } from './validation';

export type Connection = 'waiting' | 'syncing' | 'connected' | 'recovering' | 'failed' | 'ended';
export interface ClassroomView { snapshot: Snapshot | null; connection: Connection; error: string | null; generation: number }
export class ClassroomController {
  private view: ClassroomView = { snapshot: null, connection: 'waiting', error: null, generation: 0 };
  private listeners = new Set<() => void>();
  private abort?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private consumer?: ClassroomConsumer;
  private transport?: ClassroomTransport;
  private failures = 0;
  private busy = false;
  private refreshNeeded = true;
  api?: ClassroomApi;
  classroomId = '';
  constructor(private interval = 1000, private factory: (api: ClassroomApi) => ClassroomTransport = api => new HttpPollingTransport(api)) {}
  getSnapshot = () => this.view;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private update(patch: Partial<ClassroomView>) { this.view = { ...this.view, ...patch }; this.listeners.forEach(fn => fn()); }
  connect(cid: string, user: MockUser, mode: ClientMode = 'mock') {
    this.disconnect();
    this.classroomId = cid; this.api = new ClassroomApi(user, '/api/classroom/v1', fetch, mode, cid); this.transport = this.factory(this.api);
    this.consumer = undefined; this.abort = new AbortController(); this.failures = 0; this.busy = false; this.refreshNeeded = true;
    this.update({ snapshot: null, connection: 'syncing', error: null });
    void this.tick(this.view.generation);
  }
  disconnect() {
    this.abort?.abort(); clearTimeout(this.timer); this.abort = undefined;
    this.update({ generation: this.view.generation + 1, connection: 'waiting' });
  }
  refresh() {
    if (!this.abort) return;
    this.refreshNeeded = true; this.failures = 0;
    this.update({ connection: 'recovering' });
    clearTimeout(this.timer);
    if (!this.busy) void this.tick(this.view.generation);
  }
  private async tick(generation: number) {
    if (generation !== this.view.generation || !this.abort || this.busy) return;
    this.busy = true;
    const signal = this.abort.signal, transport = this.transport!, cid = this.classroomId;
    let delay = this.interval;
    try {
      if (this.refreshNeeded || !this.consumer || this.consumer.needsSnapshot) {
        // Clear before await so a refresh requested during the request remains pending.
        this.refreshNeeded = false;
        const raw = await transport.snapshot(cid, signal);
        if (generation !== this.view.generation || signal.aborted) return;
        if (!this.consumer) this.consumer = new ClassroomConsumer(raw, generation, cid);
        else if (!this.consumer.snapshot(raw, generation)) throw new ProtocolError(this.consumer.error!);
      } else {
        const raw = await transport.events(cid, this.consumer.state.last_seq, signal);
        if (generation !== this.view.generation || signal.aborted) return;
        if (!raw || typeof raw !== 'object' || !('snapshot' in raw) || !('events' in raw) || !Array.isArray(raw.events)) throw new ProtocolError('事件批次格式异常');
        if (raw.snapshot !== null && !this.consumer.snapshot(raw.snapshot, generation)) throw new ProtocolError(this.consumer.error!);
        for (const event of raw.events) this.consumer.receive(event, generation);
        if (this.consumer.needsSnapshot) throw new ProtocolError(this.consumer.error!);
      }
      this.failures = 0;
      const snapshot = this.consumer.state;
      this.update({ snapshot, error: null, connection: this.refreshNeeded ? 'recovering' : snapshot.status === 'ended' ? 'ended' : snapshot.status === 'not_started' ? 'waiting' : 'connected' });
    } catch (e) {
      if (generation !== this.view.generation || signal.aborted) return;
      this.refreshNeeded = true;
      if (e instanceof ProtocolError) this.consumer?.fault(e.message);
      this.failures++;
      delay = Math.min(30000, 1000 * 2 ** Math.min(this.failures - 1, 5)) * (0.9 + Math.random() * 0.1);
      this.update({ snapshot: this.consumer?.state ?? null, connection: this.failures >= 5 ? 'failed' : 'recovering', error: (e as Error).message });
    } finally {
      if (generation === this.view.generation && !signal.aborted) {
        this.busy = false;
        this.timer = setTimeout(() => void this.tick(generation), this.refreshNeeded && !this.failures ? 0 : delay);
      }
    }
  }
  /** Read evidence separately from the polling consumer, which may have refreshed past the original cursor. */
  async readConflictEvidence(afterSeq: number) {
    if (!this.abort || !this.transport) throw new ProtocolError('课堂会话已取消');
    const { generation } = this.view;
    const { classroomId, transport } = this, { signal } = this.abort;
    const ensureCurrent = () => {
      if (signal.aborted || generation !== this.view.generation) throw new ProtocolError('课堂会话已取消');
    };
    const batch = await transport.events(classroomId, afterSeq, signal);
    ensureCurrent();
    const snapshot = await transport.snapshot(classroomId, signal);
    ensureCurrent();
    return { batch, snapshot };
  }
  /** Call again with the identical object after a network failure; never rebase on 409. */
  async execute(request: WriteRequest) {
    if (!this.api || !this.abort || !this.api.owns(request) || (request.method === 'POST' && !request.path.startsWith(this.api.path(this.classroomId, '')))) throw new Error('课堂模式、身份或目标已切换，请重新操作');
    const generation = this.view.generation, api = this.api, signal = this.abort.signal;
    try {
      const result = await api.execute(request, signal);
      if (generation !== this.view.generation || signal.aborted) throw new Error('旧连接请求已取消');
      this.refresh(); return result;
    } catch (e) {
      if (generation === this.view.generation && !signal.aborted) {
        if (e instanceof ApiError && e.status === 409) {
          this.update({ error: `操作冲突：${e.message}。已请求刷新，请核对后重新操作。` }); this.refresh();
        } else this.update({ error: e instanceof NetworkError ? e.message : (e as Error).message });
      }
      throw e;
    }
  }
}

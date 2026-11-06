import { deepStrictEqual, equal, notEqual, ok } from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { EventBatch, Page, Snapshot } from '../src/shared/types.ts';

const spike = fileURLToPath(new URL('../../server/spikes/local_stt_060a/', import.meta.url));
const relay = fileURLToPath(new URL('../../server/scripts/live_caption_relay.py', import.meta.url));

export async function captionInput() {
  const { STT_060C_PYTHON, STT_060C_WAV, STT_060A_MODEL_DIR, DEMO_090B_CAPTIONS } = process.env;
  const installed = join(tmpdir(), 'cjj-local-stt-060a');
  const python = STT_060C_PYTHON ?? join(installed, 'venv', 'Scripts', 'python.exe');
  const wav = STT_060C_WAV ?? join(installed, 'official-two-pauses.wav');
  const model = STT_060A_MODEL_DIR ?? join(installed, 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20-mirror');
  if (DEMO_090B_CAPTIONS === 'fixed') return { python: STT_060C_PYTHON ?? 'python', blocked: 'Fixed text explicitly selected' };
  const files = [python, wav, ...['tokens.txt', 'encoder-epoch-99-avg-1.int8.onnx', 'decoder-epoch-99-avg-1.onnx',
    'joiner-epoch-99-avg-1.int8.onnx'].map(name => join(model, name))];
  const missing = (await Promise.all(files.map(async file => (await stat(file).catch(() => null))?.isFile() ? null : file))).filter(Boolean);
  if (!missing.length) return { python, wav, model };
  ok(DEMO_090B_CAPTIONS !== 'wav' && !STT_060C_WAV, `Missing WAV replay prerequisites: ${missing.join(', ')}`);
  return { python: 'python', blocked: `Missing WAV replay prerequisites: ${missing.join(', ')}` };
}

export async function checkDockerCaptions({ audio, base, roomId, teacher, student, first, second, evidence, snapshot, events, webLogs, capture }: {
  audio: Awaited<ReturnType<typeof captionInput>>; base: string; roomId: string; teacher: any; student: any;
  first: Page; second: Page; evidence: Record<string, unknown>;
  snapshot: () => Promise<Snapshot>; events: () => Promise<EventBatch>; webLogs: () => string; capture: (label: string) => Promise<unknown>;
}) {
  const api = '/api/classroom/v1';
  const ingest = `${api}/internal/classrooms/${roomId}/captions`;
  const pageUrl = `${base}${api}/classrooms/${roomId}/page`;
  const caption = student.locator('.student-caption p');
  const button = (tab: any, name: string) => tab.getByRole('button', { name, exact: true });
  const metrics: string[] = [];
  const audioEvidence: Record<string, unknown> = { ...audio, mode: audio.wav ? 'wav' : 'fixed', metrics };
  evidence.audio = audioEvidence;
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown[]> | undefined;
  let forwarded!: () => void, forwardFailed!: (error: unknown) => void;
  const firstForwarded = new Promise<void>((resolve, reject) => { forwarded = resolve; forwardFailed = reject; });
  const routeFirst = async (route: any) => {
    try {
      const args = ['--base-url', base, '--classroom', roomId];
      const command = audio.wav ? [join(spike, 'relay_to_classroom.py'), ...args, '--', '--wav', audio.wav] : [relay, ...args];
      const began = performance.now();
      child = spawn(audio.python, ['-B', ...command], {
        env: { ...process.env, PYTHONUTF8: '1', STT_060A_MODEL_DIR: audio.model },
        windowsHide: true, detached: process.platform !== 'win32', stdio: [audio.wav ? 'ignore' : 'pipe', 'ignore', 'pipe'],
      });
      exited = once(child, 'close', { signal: AbortSignal.timeout(45000) }).catch(error => [null, String(error)]);
      createInterface({ input: child.stderr! }).on('line', line => metrics.push(line));
      if (!audio.wav) {
        child.stdin!.on('error', error => metrics.push(String(error)));
        child.stdin!.write(JSON.stringify({ text: '固定复验第一段：手掌向前。' }) + '\n');
      }
      await student.locator('.student-caption p').filter({ hasNotText: '等待教师字幕' }).waitFor();
      audioEvidence.firstVisibleMs = Math.round(performance.now() - began);
      equal(child.exitCode, null, 'First caption must be visible while the relay is active');
      const state = await snapshot();
      equal(state.current_ppt_page_id, first.id);
      equal(state.captions.length, 1);
      equal(state.captions[0].ppt_page_id, first.id);
      equal(await caption.textContent(), state.captions[0].text);
      await student.locator('.student-ppt-text').getByText(first.text, { exact: true }).waitFor();
      audioEvidence.first = state.captions[0];
      await capture('student-first-caption');
      await route.continue();
      forwarded();
    } catch (error) {
      forwardFailed(error);
      await route.abort().catch(() => {});
    }
  };

  await teacher.route(pageUrl, routeFirst, { times: 1 });
  try {
    // 060C timing control. Both requests and all responses go through the real Docker Web service.
    const [conflict, success] = await Promise.all([
      ...[409, 200].map(status => teacher.waitForResponse((r: any) => r.url() === pageUrl && r.request().method() === 'POST' && r.status() === status)),
      button(teacher, '下一页').click(), firstForwarded,
    ]);
    const pageWrites = await Promise.all([conflict, success].map(async response => {
      const request = response.request();
      const headers = request.headers();
      return { status: response.status(), requestId: response.headers()['x-request-id'], ifMatch: headers['if-match'],
        key: headers['idempotency-key'], body: request.postDataJSON(), result: await response.json() };
    }));
    evidence.captionPageWrites = pageWrites;
    equal(pageWrites[0].result.error.code, 'VERSION_CONFLICT');
    equal(pageWrites[0].result.error.request_id, pageWrites[0].requestId);
    ok(pageWrites[1].requestId && pageWrites.every(write => write.key));
    deepStrictEqual(pageWrites.map(write => write.ifMatch), ['"1"', '"2"']);
    notEqual(pageWrites[0].key, pageWrites[1].key);
    deepStrictEqual(pageWrites.map(write => write.body), [{ ppt_page_id: second.id }, { ppt_page_id: second.id }]);

    if (!audio.wav) child!.stdin!.end(JSON.stringify({ text: '固定复验第二段：缓慢重复。' }) + '\n');
    const [exitCode, signal] = await exited!;
    audioEvidence.exit = { pid: child!.pid, exitCode, signal };
    equal(exitCode, 0, JSON.stringify(metrics));
    equal(metrics.filter(line => /^accepted event_id=\S+ replayed=false$/.test(line)).length, 2);
    const requests = webLogs().split(/\r?\n/).flatMap(line => {
      const match = new RegExp(`"POST ${ingest} HTTP/[^" ]+" (\\d+)`).exec(line);
      return match ? [{ path: ingest, status: Number(match[1]), line }] : [];
    });
    audioEvidence.requests = requests;
    deepStrictEqual(requests.map(request => request.status), [201, 201]);
    const state = await snapshot();
    equal(state.current_ppt_page_id, second.id);
    deepStrictEqual(state.captions.map(item => item.ppt_page_id), [first.id, second.id]);
    notEqual(state.captions[0].id, state.captions[1].id);
    const { events: batch } = await events();
    deepStrictEqual(batch.map(event => event.type), ['classroom_started', 'caption_appended', 'page_changed', 'caption_appended']);
    deepStrictEqual(batch.flatMap(event => event.type === 'caption_appended' ? [event.payload.caption] : []), state.captions);
    deepStrictEqual(batch.flatMap(event => event.type === 'page_changed' ? [event.payload.ppt_page_id] : []), [second.id]);
    audioEvidence.captions = state.captions;
    audioEvidence.events = batch;
    audioEvidence.teacherClicks = 1;

    await student.locator('.student-ppt-text').getByText(second.text, { exact: true }).waitFor();
    await button(student, '课堂反馈').click();
    // The WAV has two identical spoken segments. A distinct ID in the actual student's history proves delivery of segment two.
    const history = student.getByLabel('关联字幕');
    await history.locator(`option[value="${state.captions[1].id}"]`).waitFor({ state: 'attached' });
    const historyIds = await history.locator('option').evaluateAll((options: HTMLOptionElement[]) => options.map(option => option.value).filter(Boolean));
    deepStrictEqual(historyIds, state.captions.map(item => item.id));
    audioEvidence.studentHistory = historyIds;
    await button(student, '关闭反馈').click();
    equal(await caption.textContent(), state.captions[1].text);
    await capture('student-second-caption');
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, 'close');
      if (process.platform === 'win32') {
        execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 });
      } else {
        process.kill(-child.pid, 'SIGKILL');
      }
      audioEvidence.exit = { pid: child.pid, stopped: true, result: await stopped };
    }
    await teacher.unroute(pageUrl, routeFirst);
  }
}

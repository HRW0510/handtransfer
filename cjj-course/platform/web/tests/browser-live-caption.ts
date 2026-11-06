// Owned PostgreSQL/API, real Edge, and the actual UTF-8 stdin relay.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { persistentProxy } from '../vite.config.ts';

const webRoot = fileURLToPath(new URL('../', import.meta.url));
const python = fileURLToPath(new URL('../../server/.venv/Scripts/python.exe', import.meta.url));
const helper = fileURLToPath(new URL('./persistent-demo-helper.py', import.meta.url));
const relayPath = fileURLToPath(new URL('../../server/scripts/live_caption_relay.py', import.meta.url));
const audioRelayPath = fileURLToPath(new URL('../../server/spikes/local_stt_060a/relay_to_classroom.py', import.meta.url));
const wav = process.env.STT_060C_WAV;
const runName = wav ? '060C-wav' : '060C-fixed';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const out = new URL('../test-results/', import.meta.url);
await mkdir(out, { recursive: true });
const errors: string[] = [];
const deliveries: any[] = [];
const demo = spawn(python, ['-B', helper], {
  cwd: webRoot, windowsHide: true, env: { ...process.env, CLASSROOM_DEV_CAPTION_INGEST: 'true' },
});
const demoExited = once(demo, 'close');
const demoOutput: any[] = [];
const lines = createInterface({ input: demo.stdout });
const ready = new Promise<any>((resolve, reject) => {
  lines.on('line', line => {
    try {
      const message = JSON.parse(line);
      demoOutput.push(message);
      if (message.root_url && message.classroom) resolve(message);
      if (message.error) reject(new Error(`Owned demo: ${message.error}`));
    } catch { /* Non-JSON harness output. */ }
  });
  void demoExited.then(() => reject(new Error('Owned demo exited before readiness')), reject);
});
demo.stderr.resume();
let vite: Awaited<ReturnType<typeof createServer>> | undefined;
let browser: any;
let relay: ReturnType<typeof spawn> | undefined;
let relayExited: Promise<any> | undefined;
let relayProxy: ReturnType<typeof createHttpServer> | undefined;
const evidence: Record<string, any> = { task: '060C', run: runName, pageErrors: errors, deliveries };

try {
  const timer = AbortSignal.timeout(120_000);
  const ids = await Promise.race([ready, new Promise<never>((_, reject) =>
    timer.addEventListener('abort', () => reject(new Error('Owned demo readiness timed out')), { once: true }))]);
  const { classroom, root_url: api, page1, page2 } = ids;
  const base = `/api/classroom/v1/classrooms/${classroom}`;
  const ingest = `/api/classroom/v1/internal/classrooms/${classroom}/captions`;
  evidence.classroom = classroom;
  evidence.frozenPages = [page1, page2];
  vite = await createServer({
    configFile: false, root: webRoot, envDir: false,
    define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') },
    server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) },
  });
  await vite.listen();
  const address = vite.httpServer!.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  evidence.edgeVersion = browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 920 } });
  const teacher = await context.newPage();
  const student = await context.newPage();
  for (const page of [teacher, student]) {
    page.setDefaultTimeout(15_000);
    page.on('pageerror', (error: Error) => errors.push(error.message));
  }
  const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
  const get = async (resource: string) => {
    const response = await fetch(api + base + '/' + resource, {
      headers: { 'X-Development-User': 'student-010c' },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const screenshot = (name: string) =>
    student.screenshot({ path: fileURLToPath(new URL(`${runName}-${name}.png`, out)), fullPage: true });
  await Promise.all([
    teacher.goto(`${origin}/?user=teacher-010c&classroom=${classroom}`),
    student.goto(`${origin}/?user=student-010c&classroom=${classroom}`),
  ]);
  const startResponse = teacher.waitForResponse(origin + base + '/start');
  await button(teacher, '开始课堂').click();
  assert.equal((await startResponse).status(), 200);
  await student.getByText('已连接 · HTTP 轮询', { exact: true }).waitFor();

  // Forward every relay request to the actual API. Drop only the first
  // successful response, after the database commit, to model an ambiguous retry.
  relayProxy = createHttpServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, ingest);
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      const upstream = await fetch(api + ingest, {
        method: 'POST', body: raw, headers: {
          'Content-Type': 'application/json',
          'X-Development-User': String(request.headers['x-development-user']),
          'X-CSRF-Token': String(request.headers['x-csrf-token']),
        },
      });
      const payload = await upstream.text();
      const replayed = upstream.headers.get('idempotency-replayed');
      const drop = !wav && deliveries.length === 0 && upstream.status === 201;
      deliveries.push({ raw, status: upstream.status, body: JSON.parse(payload), replayed, drop });
      if (drop) {
        response.destroy();
      } else {
        response.writeHead(upstream.status, { 'Content-Type': 'application/json',
          ...(replayed ? { 'Idempotency-Replayed': replayed } : {}) });
        response.end(payload);
      }
    } catch (error) {
      errors.push(String(error));
      response.writeHead(500).end();
    }
  });
  relayProxy.listen(0, '127.0.0.1');
  await once(relayProxy, 'listening');
  const relayAddress = relayProxy.address();
  assert(relayAddress && typeof relayAddress !== 'string');
  const relayArgs = ['--base-url', `http://127.0.0.1:${relayAddress.port}`, '--classroom', classroom];
  const pageUrl = origin + base + '/page';
  async function pageWrite(response: any) {
    const request = response.request(), headers = request.headers(), received = response.headers();
    return { status: response.status(), ifMatch: headers['if-match'], key: headers['idempotency-key'],
      requestId: received['x-request-id'], replayed: received['idempotency-replayed'],
      body: request.postDataJSON(), result: await response.json() };
  }
  async function flipOnce(beforeForward: () => Promise<void>) {
    await teacher.route(pageUrl, async (route: any) => {
      try {
        await beforeForward();
        await route.continue();
      } catch (error) {
        errors.push(String(error));
        await route.abort();
      }
    }, { times: 1 });
    const responses = [409, 200].map(status =>
      teacher.waitForResponse((r: any) => r.url() === pageUrl && r.status() === status));
    const studentBatch = student.waitForResponse(async (r: any) =>
      r.ok() && r.url().startsWith(origin + base + '/events?') &&
      (await r.json()).events.some((event: any) => event.type === 'page_changed'));
    const [, first, second] = await Promise.all([button(teacher, '下一页').click(), ...responses]);
    const writes = await Promise.all([first, second].map(pageWrite));
    evidence.teacherClicks = 1;
    evidence.pageWrites = writes;
    assert.equal(writes[0].result.error.code, 'VERSION_CONFLICT');
    assert.equal(writes[0].result.error.request_id, writes[0].requestId);
    assert.equal(Number(JSON.parse(writes[0].ifMatch)) + 1, Number(JSON.parse(writes[1].ifMatch)));
    assert.notEqual(writes[0].key, writes[1].key);
    assert.deepEqual(writes.map(write => write.body), [{ ppt_page_id: page2 }, { ppt_page_id: page2 }]);
    const studentPageChanges = (await (await studentBatch).json()).events.filter((event: any) => event.type === 'page_changed');
    assert.equal(studentPageChanges.length, 1);
    assert.equal(studentPageChanges[0].payload.ppt_page_id, page2);
    evidence.studentPageChanges = studentPageChanges;
    await student.getByText('Fictional source 2', { exact: true }).waitFor();
    assert.equal((await get('snapshot')).current_ppt_page_id, page2);
  }

  if (wav) {
    const audioPython = process.env.STT_060C_PYTHON;
    assert(audioPython && process.env.STT_060A_MODEL_DIR, 'Set STT_060C_PYTHON and STT_060A_MODEL_DIR for real WAV replay');
    const metrics: string[] = [];
    evidence.audio = { input: wav, metrics };
    await flipOnce(async () => {
      const began = performance.now();
      relay = spawn(audioPython, ['-B', audioRelayPath, ...relayArgs, '--', '--wav', wav], { windowsHide: true });
      relayExited = once(relay, 'close');
      createInterface({ input: relay.stderr! }).on('line', line => metrics.push(line));
      await student.locator('.student-caption p').filter({ hasNotText: '等待教师字幕' }).waitFor();
      assert.equal(deliveries.length, 1);
      assert.equal(await student.locator('.student-caption p').textContent(), deliveries[0].body.text);
      assert.equal(deliveries[0].body.ppt_page_id, page1);
      assert.equal(relay.exitCode, null);
      evidence.audio.firstVisibleMs = Math.round(performance.now() - began);
      await screenshot('first-before-flip');
    });
    assert.equal((await relayExited!)[0], 0);
    const snapshot = await get('snapshot');
    const { events } = await get('events?after_seq=0');
    assert.deepEqual(events.map((event: any) => event.type),
      ['classroom_started', 'caption_appended', 'page_changed', 'caption_appended']);
    assert.deepEqual(snapshot.captions.map((caption: any) => caption.ppt_page_id), [page1, page2]);
    assert.equal(deliveries.length, 2);
    const second = snapshot.captions[1];

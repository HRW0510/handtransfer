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
    await button(student, '课堂反馈').click();
    const history = student.getByLabel('关联字幕');
    await history.locator(`option[value="${second.id}"]`).waitFor({ state: 'attached' });
    assert.equal(await history.locator('option').count(), 3);
    assert.equal(await student.locator('.student-caption p').textContent(), second.text);
    await screenshot('second-after-flip');
    assert.deepEqual(errors, []);
    Object.assign(evidence, { events, snapshot, passed: true });
  } else {
    await checkFixedText();
    await checkManualConflict();
    evidence.passed = true;
  }

  async function checkManualConflict() {
    const { lesson_id, deck_id, deck_version } = await get('snapshot');
    const lessonUrl = api + '/api/classroom/v1/lessons/' + lesson_id;
    const identity = { 'X-Development-User': 'teacher-010c' };
    const lesson = await fetch(lessonUrl, { headers: identity });
    assert.equal(lesson.status, 200);
    const { version } = await lesson.json();
    const created = await fetch(lessonUrl + '/classrooms', {
      method: 'POST', headers: { ...identity, 'Content-Type': 'application/json',
        'X-CSRF-Token': 'development-placeholder', 'If-Match': `"${version}"`,
        'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ teacher_id: 'teacher-010c', ppt_page_id: page1, deck_id, deck_version, term_refs: [] }),
    });
    assert.equal(created.status, 201);
    const { id } = await created.json();
    const roomPath = '/api/classroom/v1/classrooms/' + id;
    const teacherUrl = `${origin}/?user=teacher-010c&classroom=${id}`;
    const pageEndpoint = origin + roomPath + '/page';
    const other = await context.newPage();
    other.setDefaultTimeout(15_000);
    other.on('pageerror', (error: Error) => errors.push(error.message));
    await Promise.all([teacher.goto(teacherUrl), other.goto(teacherUrl)]);
    const started = teacher.waitForResponse(origin + roomPath + '/start');
    await button(teacher, '开始课堂').click();
    assert.equal((await started).status(), 200);
    const observed: any[] = [];
    teacher.on('request', (request: any) => {
      if (request.url() === pageEndpoint) observed.push({
        key: request.headers()['idempotency-key'], ifMatch: request.headers()['if-match'], body: request.postDataJSON(),
      });
    });
    const winner = other.waitForResponse(pageEndpoint);
    await teacher.route(pageEndpoint, async (route: any) => {
      await button(other, '下一页').click();
      await winner;
      await route.continue();
    }, { times: 1 });
    const lost = teacher.waitForResponse(pageEndpoint);
    await button(teacher, '下一页').click();
    const [winningWrite, losingWrite] = await Promise.all([winner.then(pageWrite), lost.then(pageWrite)]);
    assert.equal(winningWrite.status, 200);
    assert.equal(losingWrite.status, 409);
    const manual = teacher.getByRole('status').filter({ hasText: /冲突后已请求刷新/ });
    await manual.waitFor();
    const manualPrompt = await manual.textContent();
    assert.equal(observed.length, 1);

    // Lose the successful previous-page response after commit, then click the original-key replay.
    let lostResult: any;
    await teacher.route(pageEndpoint, async (route: any) => {
      const response = await route.fetch();
      lostResult = { status: response.status(), body: await response.json() };
      await route.abort('failed');
    }, { times: 1 });
    await button(teacher, '上一页').click();
    const replay = teacher.waitForResponse(pageEndpoint);
    await button(teacher, '使用原请求重试').click();
    const replayed = await pageWrite(await replay);
    assert.equal(lostResult.status, 200);
    assert.equal(replayed.status, 200);
    assert.equal(replayed.replayed, 'true');
    assert.deepEqual(replayed.result, lostResult.body);
    assert.equal(observed.length, 3);
    assert.deepEqual(observed[1], observed[2]);
    const response = await fetch(api + roomPath + '/events?after_seq=0', { headers: identity });
    assert.equal(response.status, 200);
    const { events } = await response.json();
    assert.deepEqual(events.map((event: any) => [event.seq, event.type, event.payload.ppt_page_id]), [
      [1, 'classroom_started', undefined], [2, 'page_changed', page2], [3, 'page_changed', page1],
    ]);
    evidence.manualAndReplay = { classroom: id, winningWrite, losingWrite, manualPrompt, observed, replayed, events };
    assert.deepEqual(errors, []);
  }

  async function checkFixedText() {
    relay = spawn(python, ['-B', relayPath, ...relayArgs], { windowsHide: true });
    relayExited = once(relay, 'close');
    const acknowledgements = createInterface({ input: relay.stderr! })[Symbol.asyncIterator]();
    const relayLog: string[] = [];
    evidence.relayLog = relayLog;
    const send = (text: string) => relay!.stdin!.write(JSON.stringify({ text }) + '\n', 'utf8');
    async function sendAndSee(text: string) {
      send(text);
      for (;;) {
        const result = await acknowledgements.next();
        assert(!result.done, 'Relay exited before accepting a caption');
        relayLog.push(result.value);
        if (result.value.startsWith('accepted ')) break;
        assert(!result.value.startsWith('stopped '), result.value);
      }
      await student.locator('.student-caption').getByText(text, { exact: true }).waitFor();
    }
    const first = '固定字幕一：请查看当前课件。';
    const second = '固定字幕二：准备核对第二页。';
    const third = '固定字幕三：依次完成操作。';
    send('   ');
    for (const [index, text] of [first, second, third].entries()) {
      await sendAndSee(text);
      await screenshot(`live-${index + 1}`);
    }
    assert.equal(deliveries.length, 4);
    assert.equal(deliveries[0].raw, deliveries[1].raw);
    assert.deepEqual(deliveries[0].body, deliveries[1].body);
    assert(deliveries[0].drop && deliveries[1].replayed === 'true');
    await student.reload();
    await student.locator('.student-caption').getByText(third, { exact: true }).waitFor();
    await screenshot('refreshed');

    // Forward the first request only after a real caption commit advances CAS.
    await flipOnce(() => sendAndSee(first));
    const last = '翻页后字幕：现在查看第二页。';
    await sendAndSee(last);
    await screenshot('page-2');

    // The existing feedback selector exposes the full student caption history.
    // Its options let us verify rendered identity and count, including equal text.
    await button(student, '课堂反馈').click();
    const options = await student.getByLabel('关联字幕').locator('option').evaluateAll(
      (items: HTMLOptionElement[]) => items.filter(item => item.value).map(item =>
        ({ id: item.value, label: item.textContent })),
    );
    assert.deepEqual(options.map((item: any) => item.label),
      [first, second, third, first, last].map(text => text + '（版本 1）'));
    assert.equal(new Set(options.map((item: any) => item.id)).size, 5);
    await screenshot('student-history');
    evidence.studentOptions = options;

    teacher.once('dialog', (dialog: any) => dialog.accept());
    const endResponse = teacher.waitForResponse(origin + base + '/end');
    await button(teacher, '结束课堂').click();
    assert.equal((await endResponse).status(), 200);
    await student.locator('.student-meta').getByText('课堂已结束', { exact: true }).waitFor();
    send('结课后输入，应拒绝。');
    send('结课后排队输入，应停止发送。');
    for (;;) {
      const result = await acknowledgements.next();
      if (result.done) break;
      relayLog.push(result.value);
    }
    assert.equal((await relayExited)[0], 1);
    assert.match(relayLog.at(-1)!, /INVALID_STATE.*classroom is not live/);
    assert.equal(deliveries.length, 7);
    assert.equal(deliveries.at(-1).status, 409);
    assert.equal(JSON.parse(deliveries.at(-1).raw).text, '结课后输入，应拒绝。');

    const captions = await get('captions');
    const events = await get('events?after_seq=0');
    const snapshot = await get('snapshot');
    const appended = events.events.filter((event: any) => event.type === 'caption_appended');
    const committed = deliveries.filter(item => item.status === 201 && !item.replayed);
    assert.deepEqual(events.events.map((event: any) => [event.seq, event.type]), [
      [1, 'classroom_started'], [2, 'caption_appended'], [3, 'caption_appended'],
      [4, 'caption_appended'], [5, 'caption_appended'], [6, 'page_changed'],
      [7, 'caption_appended'], [8, 'classroom_ended'],
    ]);
    assert.deepEqual(appended.map((event: any) => event.payload.caption), committed.map(item => item.body));
    assert.deepEqual(snapshot.captions, committed.map(item => item.body));
    assert.deepEqual(captions.items.map((item: any) => item.id).sort(), options.map((item: any) => item.id).sort());
    assert.deepEqual(committed.map(item => item.body.ppt_page_id), [page1, page1, page1, page1, page2]);
    assert.equal(snapshot.status, 'ended');
    assert.deepEqual(errors, []);
    Object.assign(evidence, { captions, events, snapshot });
  }
} catch (error) {
  evidence.failure = String(error);
  throw error;
} finally {
  relay?.stdin?.end();
  await relayExited;
  if (relayProxy?.listening) await new Promise<void>((resolve, reject) =>
    relayProxy!.close(error => error ? reject(error) : resolve()));
  await browser?.close();
  await vite?.close();
  demo.stdin.end();
  const [exit] = await demoExited;
  evidence.cleanup = demoOutput.find(item => item.api_stopped && item.pg_stopped);
  await writeFile(new URL(`${runName}-browser-evidence.json`, out), JSON.stringify(evidence, null, 2));
  if (evidence.passed) {
    assert.equal(exit, 0);
    assert.equal(evidence.cleanup?.data_retained, false);
    console.log(`${runName} Edge/PostgreSQL/relay acceptance passed. See test-results/${runName}-browser-evidence.json`);
  }
}

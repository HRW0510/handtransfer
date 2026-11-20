// 048DR real Edge + owned 045 PostgreSQL/API/private storage/explicit PPTX worker.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { persistentProxy } from '../vite.config.ts';
import { startHarness } from './harness.ts';

const webRoot = fileURLToPath(new URL('../', import.meta.url));
const helperPath = fileURLToPath(new URL('./persistent-demo-helper.py', import.meta.url));
const python = fileURLToPath(new URL('../../server/.venv/Scripts/python.exe', import.meta.url));
const fixturePath = fileURLToPath(new URL('../../server/spikes/pptx_import_050c/fixture.pptx', import.meta.url));
function ensure(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
class OwnedDemo {
  private messages: any[] = []; private waiters: ((value: any) => void)[] = [];
  private child: ChildProcessWithoutNullStreams;
  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    createInterface({ input: child.stdout }).on('line', line => { try { const value = JSON.parse(line), resolve = this.waiters.shift(); if (resolve) resolve(value); else this.messages.push(value); } catch {} });
    child.stderr.on('data', () => {});
  }
  private next(timeout = 120000) {
    if (this.messages.length) return Promise.resolve(this.messages.shift());
    return new Promise<any>((resolve, reject) => { const timer = setTimeout(() => reject(new Error('Demo response timed out')), timeout); this.waiters.push(value => { clearTimeout(timer); value?.error ? reject(new Error(`Demo failed: ${value.error}`)) : resolve(value); }); });
  }
  static async start() { const child = spawn(python, ['-B', helperPath], { cwd: webRoot, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }), demo = new OwnedDemo(child), ids = await demo.next(); ensure(ids.root_url && ids.classroom && ids.course && ids.lesson, 'Demo startup failed'); return { demo, ids }; }
  command(command: string) { this.child.stdin.write(JSON.stringify({ command }) + '\n'); return this.next(); }
  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) { const exited = once(this.child, 'exit'); this.child.stdin.end(JSON.stringify({ command: 'close' }) + '\n'); await exited; }
    const result = await this.next(5000); ensure(this.child.exitCode === 0 && result.api_stopped && result.pg_stopped && result.data_retained === false, 'Demo cleanup was not confirmed'); return result;
  }
}
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
let owned: Awaited<ReturnType<typeof OwnedDemo.start>> | undefined, vite: ViteDevServer | undefined, mock: Awaited<ReturnType<typeof startHarness>> | undefined, browser: any, teacherPage: any;
const errors: string[] = [], checks: string[] = [], layouts: unknown[] = [];
const evidencePath = `${webRoot}/test-results/pptx-import-048DR-browser-evidence.json`;
const evidence: any = { date: '2026-11-05', task: '048DR', errors, checks, layouts, cleanup: 'pending' };
try {
  await mkdir(`${webRoot}/test-results`, { recursive: true }); owned = await OwnedDemo.start();
  const api = owned.ids.root_url, classroom = owned.ids.classroom, lessonId = owned.ids.lesson;
  vite = await createServer({ configFile: false, root: webRoot, envDir: false, define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') }, server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) } });
  await vite.listen(); const address = vite.httpServer!.address(); ensure(address && typeof address !== 'string', 'Missing Vite port');
  const origin = `http://127.0.0.1:${address.port}`;
  Object.assign(evidence, { api, classroom, lessonId, origin, pgPort: owned.ids.pg_port, ownedCluster: owned.ids.owned_cluster, privatePptxStorage: 'inside owned Demo directory', worker: 'python -B -m app.pptx.worker --enable --once' });
  browser = await chromium.launch({ channel: 'msedge', headless: true }); evidence.browser = await browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const teacher = await context.newPage(); teacherPage = teacher; teacher.setDefaultTimeout(40000); teacher.on('pageerror', (error: Error) => errors.push(error.message));
  const student = await context.newPage(); student.setDefaultTimeout(30000); student.on('pageerror', (error: Error) => errors.push(error.message));
  const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
  const headers = { 'X-Development-User': 'teacher-010c' };
  const get = async (path: string) => { const response = await fetch(`${api}/api/classroom/v1/${path}`, { headers }); ensure(response.ok, `GET ${path}: ${response.status}`); return response.json(); };
  const counts = { uploadPost: 0, taskGet: 0, fileGet: 0, pageGet: 0, directWorkerTaskGet: 0 };
  teacher.on('request', (request: any) => {
    const url = new URL(request.url()); if (!url.pathname.includes('/api/classroom/v1/')) return;
    if (request.method() === 'POST' && url.pathname.endsWith('/ppt-imports')) counts.uploadPost++;
    if (request.method() === 'GET' && /\/ppt-imports\/[^/]+$/.test(url.pathname)) counts.taskGet++;
    if (request.method() === 'GET' && /\/files\/[^/]+$/.test(url.pathname)) counts.fileGet++;
    if (request.method() === 'GET' && url.pathname.endsWith('/ppt-pages')) counts.pageGet++;
  });
  const frozenEvidence = async () => {
    const [snapshot, deck, pack] = await Promise.all([get(`classrooms/${classroom}/snapshot`), get(`classrooms/${classroom}/deck`), get(`classrooms/${classroom}/term-pack`)]);
    return { lesson_id: snapshot.lesson_id, status: snapshot.status, version: snapshot.version, deck_id: snapshot.deck_id, deck_version: snapshot.deck_version, current_ppt_page_id: snapshot.current_ppt_page_id, term_pack_id: snapshot.term_pack_id, deck, pack };
  };
  async function capture(page: any, name: string, width: number) {
    await page.setViewportSize({ width, height: 1000 }); await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth })); ensure(layout.scrollWidth <= width, `${name}/${width} overflow`);
    layouts.push({ name, ...layout }); await page.screenshot({ path: `${webRoot}/test-results/048DR-${name}-${width}.png`, fullPage: true });
  }
  const originalFrozen = await frozenEvidence();
  const lessonBeforeUpload = await get(`lessons/${lessonId}`);
  await student.goto(`${origin}/?user=student-010c&classroom=${encodeURIComponent(classroom)}`); await student.getByText('Fictional source 1', { exact: false }).first().waitFor();
  const studentBefore = await student.locator('body').innerText();
  await teacher.goto(`${origin}/?user=teacher-010c&classroom=${encodeURIComponent(classroom)}`); await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await button(teacher, 'D 准备与修订').click();
  await teacher.getByRole('heading', { name: 'PPTX 上传与解析预览', exact: true }).waitFor();
  ensure(await teacher.getByLabel('选择 PPTX 文件', { exact: true }).isEnabled(), 'Persistent owner upload is not enabled');

  // Commit the real first upload, withhold its 202, and replay only the same semantic request.
  const fixtureUploadBytes = await readFile(fixturePath);
  const multipartWithFixture = (request: any) => {
    const skeleton = request.postDataBuffer() as Buffer;
    ensure(skeleton, 'Multipart skeleton missing');
    const headEnd = skeleton.indexOf(Buffer.from('\r\n\r\n')) + 4;
    ensure(headEnd >= 4, 'Multipart head missing');
    return Buffer.concat([skeleton.subarray(0, headEnd), fixtureUploadBytes, skeleton.subarray(headEnd)]);
  };
  let uploadAttempts = 0, dropped: any, firstRequest: any;
  const uploadPath = `/api/classroom/v1/lessons/${lessonId}/ppt-imports`;
  await teacher.route(`**${uploadPath}`, async (route: any) => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    uploadAttempts++;
    if (uploadAttempts === 1) {
      // Playwright omits File bytes from postDataBuffer; forward the captured browser envelope
      // with the actual fixture bytes inserted, then withhold the committed 202 from the page.
      const rawBody = multipartWithFixture(route.request());
      const response = await route.fetch({ postData: rawBody });
      dropped = response.status() === 202 ? await response.json() : null;
      firstRequest = { headers: route.request().headers(), body: rawBody, responseStatus: response.status() };
      await route.abort('internetdisconnected');
    } else await route.continue();
  });
  // Inject one page-list read failure before ready; recovery after this point is GET-only.
  let injectedPageFailures = 0;
  await teacher.route(`**/api/classroom/v1/lessons/${lessonId}/ppt-pages?*`, async (route: any) => {
    if (injectedPageFailures++ === 0) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INJECTED_PAGE_READ_FAILURE', message: '048D page GET 503', request_id: '048DR-page', details: {} } }) });
    else await route.continue();
  });
  await teacher.getByLabel('选择 PPTX 文件', { exact: true }).setInputFiles(fixturePath);
  await button(teacher, '上传并创建解析任务').click(); await teacher.getByText(/上传结果未知.*只能重放同一文件/).waitFor();
  ensure(firstRequest.responseStatus === 202 && dropped.status === 'queued' && dropped.lesson_id === lessonId, 'Original committed upload is not queued for the target lesson');
  const taskId = dropped.id as string;
  ensure(await teacher.getByLabel('选择 PPTX 文件', { exact: true }).isDisabled() && await button(teacher, '上传并创建解析任务').isDisabled(), 'Unknown upload did not lock file/new upload');
  await capture(teacher, 'unknown-upload', 1280);
  // The original POST remains recoverable across D tabs and C/D navigation.
  await button(teacher, '课程术语').click(); await teacher.getByRole('heading', { name: '课堂冻结术语包 · 只读历史', exact: true }).waitFor();
  await button(teacher, 'C 授课').click(); await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await button(teacher, 'D 准备与修订').click(); await button(teacher, '课件与课堂').click();
  await button(teacher, '使用原文件与幂等键重试').waitFor();
  ensure(await teacher.getByLabel('选择 PPTX 文件', { exact: true }).isDisabled() && await button(teacher, '上传并创建解析任务').isDisabled(), 'Navigation lost the original upload lock');
  await capture(teacher, 'unknown-after-navigation', 1280);
  const replayResponsePromise = teacher.waitForResponse((response: any) => response.request().method() === 'POST' && new URL(response.url()).pathname === uploadPath && response.status() === 202);
  await button(teacher, '使用原文件与幂等键重试').click(); const replayResponse = await replayResponsePromise;
  const replayRequest = replayResponse.request(); ensure(replayResponse.headers()['idempotency-replayed'] === 'true', 'Upload replay header missing');
  const replayHeaders = replayRequest.headers();
  for (const name of ['if-match', 'idempotency-key', 'x-development-user', 'x-csrf-token']) ensure(replayHeaders[name] === firstRequest.headers[name], `Upload replay changed ${name}`);
  const normalizeMultipart = (headers: Record<string, string>, body: Buffer) => {
    const boundary = headers['content-type'].match(/boundary=(.+)$/)?.[1]; ensure(boundary, 'Browser boundary missing');
    return createHash('sha256').update(body.toString('latin1').replaceAll(boundary, '<browser-boundary>')).digest('hex');
  };
  const replayRawBody = multipartWithFixture(replayRequest);
  ensure(normalizeMultipart(replayHeaders, replayRawBody) === normalizeMultipart(firstRequest.headers, firstRequest.body), 'Multipart replay changed file or metadata');
  await teacher.getByText(new RegExp(`任务 ${taskId}.*queued`)).waitFor(); evidence.queued = await get(`ppt-imports/${taskId}`);
  ensure(evidence.queued.status === 'queued', 'Task was not queued before explicit worker');
  const lessonAfterReplay = await get(`lessons/${lessonId}`);
  ensure(lessonAfterReplay.version === lessonBeforeUpload.version + 1, 'Same-key replay advanced the lesson version more than once');

  const statuses: string[] = [], workerObservations: { status: string; version: number }[] = []; let directTask: any;
  const workerPromise = owned.demo.command('worker_once');
  for (let attempt = 0; attempt < 1000; attempt++) {
    directTask = await get(`ppt-imports/${taskId}`); counts.directWorkerTaskGet++;
    if (statuses.at(-1) !== directTask.status) { statuses.push(directTask.status); workerObservations.push({ status: directTask.status, version: directTask.version }); }
    if (directTask.status === 'ready' || directTask.status === 'failed') break;
    await delay(5);
  }
  const worker = await workerPromise; ensure(worker.worker_exit === 0 && directTask.status === 'ready', 'Worker did not publish ready');
  ensure(statuses.includes('queued') && statuses.includes('processing') && statuses.at(-1) === 'ready', `Missing real worker states: ${statuses}`);
  ensure(workerObservations.every((item, index) => index === 0 || item.version > workerObservations[index - 1].version), 'Worker status changed without a higher task version');
  await teacher.getByText(/任务 .*已 ready.*页尚未核对完成|读取失败.*INJECTED_PAGE_READ_FAILURE/).waitFor();
  await teacher.getByText(/INJECTED_PAGE_READ_FAILURE/).waitFor();
  const writesBeforeReadRecovery = counts.uploadPost;
  await button(teacher, '重试任务与课件读取（仅 GET）').click(); await teacher.getByTestId('pptx-verified-preview').waitFor();
  ensure(counts.uploadPost === writesBeforeReadRecovery && uploadAttempts === 2, 'Read recovery issued an extra POST');
  await teacher.getByText('第一课：动作方向\n手掌向前', { exact: true }).waitFor(); await teacher.getByText('中文课件.PPTX', { exact: true }).count().then(() => {});
  ensure(await teacher.getByTestId('pptx-source-name').innerText() === 'fixture.pptx', 'Source filename mismatch');
  ensure(await teacher.locator('.pptx-preview-grid blockquote').count() === 2, 'First page region count mismatch');
  await teacher.getByRole('button', { name: /第 2 页 · 第二课：动作节奏/ }).click(); await teacher.getByText('第二课：动作节奏\n缓慢重复', { exact: true }).waitFor();
  ensure(await teacher.locator('.pptx-preview-grid blockquote').count() === 2, 'Second page region count mismatch');
  const fileMetadata = await get(`files/${directTask.file_id}`), fixtureBytes = await readFile(fixturePath);
  ensure(fileMetadata.size_bytes === fixtureBytes.length && fileMetadata.sha256 === createHash('sha256').update(fixtureBytes).digest('hex'), 'Real source bytes/SHA mismatch');
  const finalReady = await get(`ppt-imports/${taskId}`); ensure(finalReady.id === taskId && finalReady.status === 'ready' && finalReady.ppt_page_ids.length === 2, 'Only-one-task ready projection mismatch');
  ensure(JSON.stringify(await frozenEvidence()) === JSON.stringify(originalFrozen), 'Import changed frozen classroom/deck/pack');
  const studentAfter = await student.locator('body').innerText(); ensure(studentAfter === studentBefore && !studentAfter.includes('第一课：动作方向'), 'Student A changed to imported content');
  evidence.importRecovery = { taskId, committedStatus: 202, responseWithheld: true, uploadAttempts, sameFileMetadataAndHeaders: true, idempotencyReplayed: true, navigationRetainedLock: true, lessonBeforeUpload: lessonBeforeUpload.version, lessonAfterReplay: lessonAfterReplay.version, lessonVersionsAdded: 1, worker, workerObservedStatuses: statuses, workerObservations, finalReady, fileMetadata, pageReadFailures: 1, readRecoveryExtraPosts: 0, frozenUnchanged: true, studentAUnchanged: true };
  checks.push('real 202 response loss → D tab + C/D navigation retains lock/request → same-key/file/CAS replay → one queued task and one lesson version increment; explicit worker observed queued/processing/ready; page GET 503 recovered by GET only; two Chinese pages/four regions/source verified');
  await capture(teacher, 'ready-desktop', 1280); await capture(teacher, 'ready-mobile', 390);

  const postsBeforeReload = counts.uploadPost;
  let manualQueryGets = 0;
  await teacher.route(`**/api/classroom/v1/ppt-imports/${taskId}`, async (route: any) => {
    manualQueryGets++;
    if (manualQueryGets === 1) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INJECTED_TASK_QUERY_FAILURE', message: '048DR task GET 503', request_id: '048DR-task', details: {} } }) });
    else await route.continue();
  });
  await teacher.reload(); await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await button(teacher, 'D 准备与修订').click();
  await teacher.getByLabel('已知任务 ID', { exact: true }).fill(taskId); await button(teacher, '查询并恢复任务').click();
  await teacher.getByText(/INJECTED_TASK_QUERY_FAILURE/).waitFor(); ensure(await teacher.getByTestId('pptx-task-id').count() === 0, 'Failed first query unexpectedly created a task object');
  await button(teacher, '重试任务与课件读取（仅 GET）').click(); await teacher.getByTestId('pptx-verified-preview').waitFor();
  ensure(manualQueryGets === 2, `Manual recovery expected two GETs for the same ID, got ${manualQueryGets}`);
  ensure(counts.uploadPost === postsBeforeReload, 'Reload task restore issued POST'); evidence.reloadRestore = { taskId, manualQueryGets, firstQueryStatus: 503, retryQueryStatus: 200, sameTaskId: true, extraPosts: 0, ready: true };
  checks.push('page reload + manual task ID: first GET 503 leaves no task object, explicit read retry issues the second GET for the same ID and restores the ready preview with zero POST');

  // A ZIP-looking but unparseable fictional file passes the entry suffix/signature checks and fails in the real worker.
  await teacher.getByLabel('选择 PPTX 文件', { exact: true }).setInputFiles({ name: 'fictional-broken.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', buffer: Buffer.from('PK\u0003\u0004not-a-real-pptx') });
  await button(teacher, '上传并创建解析任务').click(); await teacher.getByText(/HTTP 202.*正在核对 worker 状态|等待真实 worker/).waitFor();
  const failedWorker = await owned.demo.command('worker_once'); ensure(failedWorker.worker_exit === 0, 'Failed-file worker exited nonzero');
  await teacher.getByTestId('pptx-failure-code').waitFor(); const failureCode = await teacher.getByTestId('pptx-failure-code').innerText();
  ensure(failureCode.includes('INVALID_ZIP'), `Unexpected failed code: ${failureCode}`);
  const failedTaskText = await teacher.getByTestId('pptx-task-id').innerText(); ensure(failedTaskText !== taskId, 'Failed upload reused first task ID');
  ensure(JSON.stringify(await frozenEvidence()) === JSON.stringify(originalFrozen), 'Failed import changed frozen resources');
  evidence.failedImport = { taskId: failedTaskText, accepted: 202, worker: failedWorker, errorCode: 'INVALID_ZIP', frozenUnchanged: true };
  checks.push('fictional ZIP-signature .pptx accepted as queued then real worker reports failed INVALID_ZIP; frozen resources unchanged');
  await capture(teacher, 'failed-desktop', 1280); await capture(teacher, 'failed-mobile', 390);
  await vite.close(); vite = undefined;

  mock = await startHarness(); const mockTeacher = await context.newPage(); mockTeacher.setDefaultTimeout(25000); mockTeacher.on('pageerror', (error: Error) => errors.push(error.message));
  await mockTeacher.goto(`${mock.origin}/?user=teacher-demo&classroom=class-demo`); await mockTeacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await button(mockTeacher, 'D 准备与修订').click();
  await mockTeacher.getByTestId('pptx-readonly').waitFor(); ensure(await mockTeacher.getByLabel('选择 PPTX 文件', { exact: true }).isDisabled() && await button(mockTeacher, '上传并创建解析任务').isDisabled(), 'Mock upload is not read-only');
  await capture(mockTeacher, 'Mock-readonly', 1280); await capture(mockTeacher, 'Mock-readonly', 390); await mockTeacher.close(); checks.push('Mock frozen deck read-only; desktop and 390px layouts have no horizontal overflow');

  ensure(errors.length === 0, errors.join('\n')); evidence.httpCounts = { ...counts, uploadAttempts, distinctTasks: 2, originalTaskCount: 1, manualQueryGets, readRecoveryExtraPosts: 0, reloadRestoreExtraPosts: 0 };
  evidence.layoutErrors = []; await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  if (teacherPage) await teacherPage.screenshot({ path: `${webRoot}/test-results/048DR-failure.png`, fullPage: true }).catch(() => {});
  evidence.errors = [...errors, (error as Error).message]; await mkdir(`${webRoot}/test-results`, { recursive: true }); await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); throw error;
} finally {
  await browser?.close(); await vite?.close(); await mock?.close();
  if (owned) { evidence.cleanup = await owned.demo.close(); await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); await writeFile(`${webRoot}/test-results/pptx-import-048DR-browser-cleanup.json`, JSON.stringify(evidence.cleanup, null, 2)); }
}

// 048AR3 real Edge + owned 045 PostgreSQL/API; deliberate POST response loss, exact GET 500/503 and PATCH loss.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { persistentProxy } from '../vite.config.ts';

const webRoot = fileURLToPath(new URL('../', import.meta.url));
const helperPath = fileURLToPath(new URL('./persistent-demo-helper.py', import.meta.url));
const python = fileURLToPath(new URL('../../server/.venv/Scripts/python.exe', import.meta.url));
function ensure(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
class OwnedDemo {
  private messages: any[] = [];
  private waiters: ((value: any) => void)[] = [];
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
  static async start() { const child = spawn(python, ['-B', helperPath], { cwd: webRoot, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }), demo = new OwnedDemo(child), ids = await demo.next(); ensure(ids.root_url && ids.classroom, 'Demo startup failed'); return { demo, ids }; }
  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = once(this.child, 'exit'); this.child.stdin.end(JSON.stringify({ command: 'close' }) + '\n'); await exited;
    }
    const result = await this.next(5000);
    ensure(this.child.exitCode === 0 && result.api_stopped && result.pg_stopped && result.data_retained === false, 'Demo cleanup was not confirmed');
    return result;
  }
}
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
let owned: Awaited<ReturnType<typeof OwnedDemo.start>> | undefined, vite: ViteDevServer | undefined, browser: any, teacherPage: any;
const errors: string[] = [], checks: string[] = [], layouts: unknown[] = [];
const evidencePath = `${webRoot}/test-results/quiz-editor-048AR3-browser-evidence.json`;
const evidence: any = { date: '2026-11-05', task: '048AR3', normalHttp: 'sent to owned backend; Playwright continued all normal traffic', failureInjection: 'original real POST commits 201 but response is withheld; after real same-key replay, exact GET gets test-only 500 and then 503 on read-only recovery; separate PATCH abort; real external write causes 409', errors, checks, layouts };
try {
  owned = await OwnedDemo.start();
  const api = owned.ids.root_url, classroom = owned.ids.classroom, lessonId = owned.ids.lesson;
  vite = await createServer({ configFile: false, root: webRoot, envDir: false, define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') }, server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) } });
  await vite.listen(); const address = vite.httpServer!.address(); ensure(address && typeof address !== 'string', 'Missing Vite port');
  const origin = `http://127.0.0.1:${address.port}`;
  Object.assign(evidence, { api, classroom, origin, pgPort: owned.ids.pg_port, ownedCluster: owned.ids.owned_cluster });
  browser = await chromium.launch({ channel: 'msedge', headless: true }); evidence.browser = await browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const teacher = await context.newPage(), student = await context.newPage(); teacherPage = teacher;
  for (const page of [teacher, student]) { page.setDefaultTimeout(25000); page.on('pageerror', (error: Error) => errors.push(error.message)); }
  const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
  const headers = { 'X-Development-User': 'teacher-010c' };
  const get = async (path: string) => { const response = await fetch(`${api}/api/classroom/v1/${path}`, { headers }); ensure(response.ok, `GET ${path}: ${response.status}`); return response.json(); };
  const snapshot = () => get(`classrooms/${classroom}/snapshot`);
  const selectVersion = (page: any, id: string, version: number) => page.getByLabel('选择小测版本').selectOption(JSON.stringify([id, version]));
  async function capture(page: any, name: string, width: number) {
    await page.setViewportSize({ width, height: 1000 }); await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth })); ensure(layout.scrollWidth <= width, `${name}/${width} overflow`);
    layouts.push({ name, ...layout }); await page.screenshot({ path: `${webRoot}/test-results/048AR3-${name}-${width}.png`, fullPage: true });
  }
  await mkdir(`${webRoot}/test-results`, { recursive: true });
  await student.goto(`${origin}/?user=student-010c&classroom=${encodeURIComponent(classroom)}`);
  await teacher.goto(`${origin}/?user=teacher-010c&classroom=${encodeURIComponent(classroom)}`);
  await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await student.locator('.student-term').first().waitFor();
  await button(teacher, 'D 准备与修订').click(); await button(teacher, '小测准备').click();
  await teacher.getByText(/Mock 未提供小测内容保存 API/).waitFor({ state: 'detached' });
  await button(teacher, '新建小测').click();
  await teacher.getByLabel('小测标题', { exact: true }).fill('048A 急救小测');
  await teacher.getByLabel('小测说明', { exact: true }).fill('按冻结课件完成跟练');
  await teacher.getByLabel('小测正文', { exact: true }).fill('048A 第一版正文');
  await teacher.getByLabel('小测代码', { exact: true }).fill('step("048A")');
  await teacher.getByLabel('跟练步骤 1', { exact: true }).fill('观察原页');
  await button(teacher, '新增跟练步骤').click(); await teacher.getByLabel('跟练步骤 2', { exact: true }).fill('复述要点');
  await teacher.getByRole('checkbox', { name: /第 2 页/ }).check();
  await teacher.getByText('有未保存修改', { exact: false }).waitFor();
  const parentBefore = await get(`lessons/${lessonId}`);
  let createAttempts = 0, droppedCreate: any;
  await teacher.route(`**/api/classroom/v1/lessons/${lessonId}/quizzes`, async (route: any) => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    if (createAttempts === 0) {
      createAttempts++;
      // Real server commit happens here. Read the genuine 201, then withhold it from the page.
      const response = await route.fetch(); ensure(response.status() === 201, `Committed create ${response.status()}`);
      droppedCreate = { body: await response.json(), request: { body: route.request().postData(), headers: route.request().headers() } };
      await route.abort('internetdisconnected');
    } else { createAttempts++; await route.continue(); }
  });
  await button(teacher, '保存为新版本（不发布）').click(); await teacher.getByText(/网络失败，写入结果未知/).waitFor();
  ensure(droppedCreate?.body?.id, 'Server did not commit the original POST before response loss');
  const created = droppedCreate.body;
  ensure(droppedCreate.request.headers['if-match'] === `"${parentBefore.version}"`, 'Create did not use freshly read lesson CAS');
  const committedV1 = await get(`quizzes/${created.id}?version=1`);
  ensure(committedV1.title === '048A 急救小测', 'Committed quiz not found independently after response loss');
  ensure((await get(`lessons/${lessonId}`)).version === parentBefore.version + 1, 'Original committed POST did not advance parent exactly once');
  await teacher.getByText(/结果待核对，请使用原请求重试/).waitFor();
  ensure(await button(teacher, '保存为新版本（不发布）').isDisabled(), 'Pending ordinary save remained enabled');
  ensure(await button(teacher, '新建小测').isDisabled() && await button(teacher, '编辑当前版本').isDisabled() && await button(teacher, '关闭草稿').isDisabled(), 'Pending lifecycle controls remained enabled');
  ensure(await teacher.getByLabel('小测标题', { exact: true }).isDisabled(), 'Pending input remained editable');
  await button(teacher, '保存为新版本（不发布）').evaluate((element: any) => element.click());
  await button(teacher, '新建小测').evaluate((element: any) => element.click());
  await teacher.waitForTimeout(400); ensure(createAttempts === 1, 'Pending ordinary/new save triggered another POST');
  const blockedPostAttempts = createAttempts - 1;
  await capture(teacher, 'D-pending', 1280); await capture(teacher, 'D-pending', 390);
  const verificationFailures: number[] = [];
  await teacher.route(`**/api/classroom/v1/quizzes/${created.id}?version=1`, async (route: any) => {
    if (route.request().method() === 'GET' && verificationFailures.length < 2) {
      const status = verificationFailures.length === 0 ? 500 : 503;
      verificationFailures.push(status);
      await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INJECTED_VERIFICATION_FAILURE', message: `048AR3 exact GET ${status}`, request_id: '048AR3', details: {} } }) });
    } else await route.continue();
  });
  const retryCreateResponsePromise = teacher.waitForResponse((r: any) => r.request().method() === 'POST' && r.url().endsWith(`/lessons/${lessonId}/quizzes`));
  await button(teacher, '使用原小测请求重试').click(); const retryCreateResponse = await retryCreateResponsePromise;
  ensure(retryCreateResponse.status() === 201 && retryCreateResponse.headers()['idempotency-replayed'] === 'true', 'Original create was not replayed idempotently');
  const replayed = await retryCreateResponse.json();
  ensure(replayed.id === created.id && replayed.version === 1, 'Replay changed the saved target');
  const retriedCreate = retryCreateResponse.request();
  ensure(retriedCreate.postData() === droppedCreate.request.body && retriedCreate.headers()['if-match'] === droppedCreate.request.headers['if-match'] && retriedCreate.headers()['idempotency-key'] === droppedCreate.request.headers['idempotency-key'], 'Create replay changed original request');
  await teacher.getByText(/写入已返回，核对未完成.*048AR3 exact GET 500/).waitFor();
  ensure(verificationFailures.join() === '500', 'Exact GET 500 was not injected exactly once');
  const recoveryRequests: string[] = [];
  const basePath = '/api/classroom/v1';
  const exactPath = `${basePath}/quizzes/${created.id}?version=1`;
  const listPath = `${basePath}/classrooms/${classroom}/quizzes?limit=100`;
  const observeRecovery = (request: any) => {
    const url = new URL(request.url());
    if (url.pathname === `${basePath}/quizzes/${created.id}` || url.pathname.startsWith(`${basePath}/lessons/${lessonId}`) || url.pathname === `${basePath}/classrooms/${classroom}/quizzes`) recoveryRequests.push(`${request.method()} ${url.pathname}${url.search}`);
  };
  teacher.on('request', observeRecovery);
  ensure(await button(teacher, '保存为新版本（不发布）').isDisabled(), 'GET 500 unlocked ordinary save');
  await button(teacher, '保存为新版本（不发布）').evaluate((element: any) => element.click());
  await teacher.waitForTimeout(400); ensure(Number(createAttempts) === 2, 'GET 500 ordinary save created another POST');
  await capture(teacher, 'D-verification-500', 1280); await capture(teacher, 'D-verification-500', 390);
  await button(teacher, '重试保存核对').click();
  await teacher.getByText(/写入已返回，核对未完成.*048AR3 exact GET 503/).waitFor();
  ensure(verificationFailures.join() === '500,503', 'Second read-only retry did not hit the injected 503');
  ensure(await button(teacher, '保存为新版本（不发布）').isDisabled() && await button(teacher, '新建小测').isDisabled() && await button(teacher, '关闭草稿').isDisabled(), 'GET 503 unlocked pending lifecycle');
  ensure(await teacher.getByLabel('小测标题', { exact: true }).inputValue() === '048A 急救小测', 'GET 503 lost the original draft');
  await button(teacher, '保存为新版本（不发布）').evaluate((element: any) => element.click());
  await teacher.waitForTimeout(400);
  ensure(Number(createAttempts) === 2 && recoveryRequests.join() === `GET ${exactPath}`, 'Failed read recovery sent more than the exact GET');
  await capture(teacher, 'D-verification-503', 1280); await capture(teacher, 'D-verification-503', 390);
  await button(teacher, '重试保存核对').click();
  await teacher.getByText(/小测 v1 已持久化并通过指定版本 GET 核对/).waitFor(); await teacher.unroute(`**/api/classroom/v1/lessons/${lessonId}/quizzes`);
  teacher.off('request', observeRecovery);
  await teacher.unroute(`**/api/classroom/v1/quizzes/${created.id}?version=1`);
  ensure(Number(createAttempts) === 2 && recoveryRequests.join() === [`GET ${exactPath}`, `GET ${exactPath}`, `GET ${listPath}`].join(), 'Known-success recovery was not exact GET then list GET only');
  ensure(!(await button(teacher, '新建小测').isDisabled()) && !(await teacher.getByLabel('小测标题', { exact: true }).isDisabled()), 'Verified save did not unlock editing');
  evidence.verificationFailure = { injectedExactGetStatuses: verificationFailures, postCount: createAttempts, writesAndParentReadsAfterKnownSuccess: 0, recoveryRequests, recoveredExactVersion: 1 };
  const savedListAfterReplay = await get(`classrooms/${classroom}/quizzes`);
  ensure(savedListAfterReplay.items.filter((q: any) => q.id === created.id).length === 1 && savedListAfterReplay.items.filter((q: any) => q.title === '048A 急救小测').length === 1, 'Saved list contains duplicate creates');
  ensure((await get(`lessons/${lessonId}`)).version === parentBefore.version + 1, 'Parent advanced again during recovery');
  evidence.responseLostCreate = { realCommittedStatus: 201, responseWithheldAfterRouteFetch: true, independentGetVersion: 1, parentVersionBefore: parentBefore.version, parentVersionAfter: parentBefore.version + 1, ordinaryAndNewPostAttempts: blockedPostAttempts, idempotencyReplayed: true, sameBody: true, sameIfMatch: droppedCreate.request.headers['if-match'], sameIdempotencyKey: true, savedRowsForCreatedId: 1 };
  checks.push('real committed POST 201 response withheld → same-key replay 201 → exact GET 500 and read-only retry 503 keep lock → exact GET v1 and C/D list only → one created ID/version, parent advanced once');
  const verifiedV1 = await get(`quizzes/${created.id}?version=1`);
  ensure(verifiedV1.title === '048A 急救小测' && verifiedV1.steps.length === 2 && verifiedV1.ppt_page_ids.includes(owned.ids.page2), 'GET v1 content mismatch');
  ensure((await snapshot()).active_publication_id === null, 'Create auto-published');
  await capture(teacher, 'D-created', 1280); await capture(teacher, 'D-created', 390);
  checks.push('D create six fields/steps/frozen page → POST fresh parent CAS → exact GET v1 → C/D list refresh; no auto publish');

  await button(teacher, 'C 授课').click(); await button(teacher, '开始课堂').click();
  await teacher.getByText(/操作已被持久化开发后端接受/).waitFor();
  await selectVersion(teacher, created.id, 1); await button(teacher, '发布小测').click(); await student.getByTestId('student-quiz').waitFor();
  ensure((await student.getByTestId('student-quiz').textContent()).includes('048A 第一版正文'), 'Student did not receive v1');
  await capture(student, 'B-v1', 1280); await capture(student, 'B-v1', 390);
  const originalPublication = (await snapshot()).active_publication_id;
  await button(teacher, 'D 准备与修订').click(); await button(teacher, '小测准备').click(); await selectVersion(teacher, created.id, 1);
  await button(teacher, '编辑当前版本').click(); await teacher.getByLabel('小测标题', { exact: true }).waitFor();
  await teacher.getByLabel('小测正文', { exact: true }).fill('048A 第二版正文');
  await button(teacher, '保存为新版本（不发布）').click(); await teacher.getByText(/小测 v2 已持久化并通过指定版本 GET 核对/).waitFor();
  const duringEdit = await snapshot();
  ensure(duringEdit.active_publication_id === originalPublication && duringEdit.active_quiz_version === 1 && duringEdit.active_quiz.content === '048A 第一版正文', 'Active publication changed during edit');
  await student.getByText('048A 第一版正文', { exact: true }).waitFor(); ensure(await student.getByText('048A 第二版正文', { exact: true }).count() === 0, 'Student saw draft v2');
  checks.push('edit current v1 → CAS append v2 while active publication and student B remain exact v1');

  await button(teacher, 'C 授课').click(); await button(teacher, '结束小测').click(); await student.getByTestId('student-quiz').waitFor({ state: 'detached' });
  await selectVersion(teacher, created.id, 2); await button(teacher, '发布小测').click(); await student.getByText('048A 第二版正文', { exact: true }).waitFor();
  await capture(student, 'B-v2', 1280); await capture(student, 'B-v2', 390);
  checks.push('close old publication → explicitly publish selected v2 → student B sees v2');

  // One intentional lost network request; all subsequent normal requests continue unchanged.
  let failedRequest: any, failOnce = true;
  await teacher.route(`**/api/classroom/v1/quizzes/${created.id}`, async (route: any) => {
    if (failOnce && route.request().method() === 'PATCH') {
      failOnce = false; const request = route.request(); failedRequest = { path: new URL(request.url()).pathname, body: request.postData(), headers: request.headers() };
      await route.abort('internetdisconnected');
    } else await route.continue();
  });
  await button(teacher, 'D 准备与修订').click(); await button(teacher, '小测准备').click(); await selectVersion(teacher, created.id, 2); await button(teacher, '编辑当前版本').click();
  await teacher.getByLabel('小测正文', { exact: true }).fill('048A 第三版：原请求重试');
  await button(teacher, '保存为新版本（不发布）').click(); await teacher.getByText(/网络失败，写入结果未知/).waitFor();
  ensure(await teacher.getByLabel('小测正文', { exact: true }).inputValue() === '048A 第三版：原请求重试', 'Network failure lost draft');
  const retryResponsePromise = teacher.waitForResponse((r: any) => r.request().method() === 'PATCH' && r.url().endsWith(`/quizzes/${created.id}`));
  await button(teacher, '使用原小测请求重试').click(); const retryResponse = await retryResponsePromise;
  await teacher.getByText(/小测 v3 已持久化并通过指定版本 GET 核对/).waitFor(); await teacher.unroute(`**/api/classroom/v1/quizzes/${created.id}`);
  const retried = retryResponse.request();
  ensure(retried.postData() === failedRequest.body && retried.headers()['if-match'] === failedRequest.headers['if-match'] && retried.headers()['idempotency-key'] === failedRequest.headers['idempotency-key'], 'Retry changed original request');
  evidence.networkRetry = { failedAborted: true, sameBody: true, sameIfMatch: failedRequest.headers['if-match'], sameIdempotencyKey: true };
  checks.push('explicit one-PATCH network abort preserves draft; retry sends identical body/If-Match/Idempotency-Key → exact GET v3');

  await teacher.reload(); await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await button(teacher, 'D 准备与修订').click(); await button(teacher, '小测准备').click();
  await selectVersion(teacher, created.id, 3); await teacher.getByText('048A 第三版：原请求重试', { exact: true }).waitFor();
  ensure((await get(`quizzes/${created.id}?version=3`)).content === '048A 第三版：原请求重试', 'v3 did not survive reload/GET');
  checks.push('teacher reload + explicit GET v3 confirms persistence');

  // Actual conflict: another writer advances current to v4 after this editor loaded v3.
  await button(teacher, '编辑当前版本').click(); await teacher.getByLabel('小测标题', { exact: true }).waitFor();
  await teacher.getByLabel('小测标题', { exact: true }).fill('048A 冲突草稿保留');
  const currentV3 = await get(`quizzes/${created.id}`);
  const externalBody = { title: '048A 外部写入 v4', instruction: currentV3.instruction, content: currentV3.content, code: currentV3.code, steps: currentV3.steps, ppt_page_ids: currentV3.ppt_page_ids };
  const external = await fetch(`${api}/api/classroom/v1/quizzes/${created.id}`, { method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json', 'X-CSRF-Token': 'development-placeholder', 'If-Match': '"3"', 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify(externalBody) });
  ensure(external.status === 200, `External conflict writer ${external.status}`);
  const patchRequests: any[] = []; const collect = (request: any) => { if (request.method() === 'PATCH' && request.url().endsWith(`/quizzes/${created.id}`)) patchRequests.push(request); };
  teacher.on('request', collect);
  const conflictResponsePromise = teacher.waitForResponse((r: any) => r.status() === 409 && r.request().method() === 'PATCH' && r.url().endsWith(`/quizzes/${created.id}`));
  await button(teacher, '保存为新版本（不发布）').click(); await conflictResponsePromise; await teacher.getByText(/保存冲突（409）/).waitFor();
  await teacher.waitForTimeout(500); teacher.off('request', collect);
  ensure(patchRequests.length === 1, '409 automatically retried PATCH'); ensure(await teacher.getByLabel('小测标题', { exact: true }).inputValue() === '048A 冲突草稿保留', '409 lost input');
  await teacher.getByText(/最新小测 v4供核对/).waitFor(); await capture(teacher, 'D-conflict', 1280); await capture(teacher, 'D-conflict', 390);
  evidence.conflict = { externalVersion: 4, pagePatchCount: patchRequests.length, draftRetained: true, latestRead: 4 };
  checks.push('real external v4 write → UI stale-v3 PATCH gets 409 → one PATCH only, draft retained, latest v4 read for manual review');

  ensure(errors.length === 0, errors.join('\n'));
  Object.assign(evidence, { quizId: created.id, versionsVerified: [1, 2, 3, 4], cleanup: 'pending' });
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  if (teacherPage) { evidence.teacherEditorText = await teacherPage.locator('.quiz-editor').innerText().catch(() => ''); await teacherPage.screenshot({ path: `${webRoot}/test-results/048AR3-failure.png`, fullPage: true }).catch(() => {}); }
  evidence.errors = [...errors, (error as Error).message];
  await mkdir(`${webRoot}/test-results`, { recursive: true }); await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); throw error;
} finally {
  await browser?.close(); await vite?.close();
  if (owned) { evidence.cleanup = await owned.demo.close(); await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); await writeFile(`${webRoot}/test-results/quiz-editor-048AR3-browser-cleanup.json`, JSON.stringify(evidence.cleanup, null, 2)); }
}

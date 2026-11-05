// 048BR real Edge + owned 045 PostgreSQL/API: current terms vs immutable frozen pack.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { persistentProxy } from '../vite.config.ts';
import { startHarness } from './harness.ts';

const webRoot = fileURLToPath(new URL('../', import.meta.url));
const helperPath = fileURLToPath(new URL('./persistent-demo-helper.py', import.meta.url));
const python = fileURLToPath(new URL('../../server/.venv/Scripts/python.exe', import.meta.url));
function ensure(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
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
  static async start() { const child = spawn(python, ['-B', helperPath], { cwd: webRoot, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }), demo = new OwnedDemo(child), ids = await demo.next(); ensure(ids.root_url && ids.classroom && ids.term, 'Demo startup failed'); return { demo, ids }; }
  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) { const exited = once(this.child, 'exit'); this.child.stdin.end(JSON.stringify({ command: 'close' }) + '\n'); await exited; }
    const result = await this.next(5000); ensure(this.child.exitCode === 0 && result.api_stopped && result.pg_stopped && result.data_retained === false, 'Demo cleanup was not confirmed'); return result;
  }
}
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
let owned: Awaited<ReturnType<typeof OwnedDemo.start>> | undefined, vite: ViteDevServer | undefined, mock: Awaited<ReturnType<typeof startHarness>> | undefined, browser: any, teacherPage: any;
const errors: string[] = [], checks: string[] = [], layouts: unknown[] = [];
const evidencePath = `${webRoot}/test-results/term-editor-048BR-browser-evidence.json`;
const evidence: any = { date: '2026-11-05', task: '048BR', errors, checks, layouts, cleanup: 'pending' };
try {
  await mkdir(`${webRoot}/test-results`, { recursive: true });
  owned = await OwnedDemo.start();
  const api = owned.ids.root_url, classroom = owned.ids.classroom, termId = owned.ids.term;
  vite = await createServer({ configFile: false, root: webRoot, envDir: false, define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') }, server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) } });
  await vite.listen(); const address = vite.httpServer!.address(); ensure(address && typeof address !== 'string', 'Missing Vite port');
  const origin = `http://127.0.0.1:${address.port}`;
  Object.assign(evidence, { api, classroom, origin, pgPort: owned.ids.pg_port, ownedCluster: owned.ids.owned_cluster });
  browser = await chromium.launch({ channel: 'msedge', headless: true }); evidence.browser = await browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const teacher = await context.newPage(), student = await context.newPage(); teacherPage = teacher;
  for (const page of [teacher, student]) { page.setDefaultTimeout(30000); page.on('pageerror', (error: Error) => errors.push(error.message)); }
  const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
  const headers = { 'X-Development-User': 'teacher-010c' };
  const get = async (path: string) => { const response = await fetch(`${api}/api/classroom/v1/${path}`, { headers }); ensure(response.ok, `GET ${path}: ${response.status}`); return response.json(); };
  const pack = () => get(`classrooms/${classroom}/term-pack`);
  async function capture(page: any, name: string, width: number) {
    await page.setViewportSize({ width, height: 1000 }); await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth })); ensure(layout.scrollWidth <= width, `${name}/${width} overflow`);
    layouts.push({ name, ...layout }); await page.screenshot({ path: `${webRoot}/test-results/048BR-${name}-${width}.png`, fullPage: true });
  }
  await student.goto(`${origin}/?user=student-010c&classroom=${encodeURIComponent(classroom)}`);
  await teacher.goto(`${origin}/?user=teacher-010c&classroom=${encodeURIComponent(classroom)}`);
  await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await student.locator('.student-term').first().waitFor();
  await button(teacher, 'D 准备与修订').click(); await button(teacher, '课程术语').click();
  await teacher.getByText('课程当前术语 · 1 项', { exact: true }).waitFor();
  const originalPack = await pack(), originalFrozenText = await teacher.getByTestId('frozen-term').innerText(), originalStudent = await student.locator('.student-term').first().innerText();
  ensure(originalPack.entries[0].term_id === termId && originalPack.entries[0].term_version === 1, 'Unexpected original frozen term');

  await button(teacher, '新建术语').click();
  await teacher.getByLabel('术语名称', { exact: true }).fill('048BR 新术语');
  await teacher.getByLabel('术语英文', { exact: true }).fill('048BR-term');
  await teacher.getByLabel('术语编码', { exact: true }).fill('048BR');
  await teacher.getByLabel('术语别名', { exact: true }).fill('新术语别名');
  await teacher.getByLabel('专业解释', { exact: true }).fill('048BR 新建专业解释');
  ensure((await teacher.getByLabel('新建默认状态', { exact: true }).innerText()).includes('候选 / 待审核'), 'Create did not show fixed candidate/pending defaults');
  ensure(await teacher.getByLabel('收录状态', { exact: true }).count() === 0, 'Create exposed an inclusion selector that is not submitted');
  await button(teacher, '新增当前课件来源').click();
  await teacher.getByLabel('来源页与区块 1', { exact: true }).selectOption({ label: '第 2 页 · region · deck v1' });
  await button(teacher, '新增当前课件来源').click();
  const createRequestPromise = teacher.waitForRequest((request: any) => request.method() === 'POST' && request.url().endsWith(`/courses/${owned!.ids.course}/terms`));
  await button(teacher, '保存术语新版本').click(); await teacher.getByText(/术语 v1 已持久化并通过指定版本 GET 核对/).waitFor();
  const createBody = JSON.parse((await createRequestPromise).postData());
  const createdRow = teacher.getByTestId('current-term').filter({ hasText: '048BR 新术语' });
  const createdId = await createdRow.getAttribute('data-term-id'); ensure(createdId, 'Created ID missing');
  const created = await get(`terms/${createdId}?version=1`);
  ensure(created.name === '048BR 新术语' && created.inclusion === 'candidate' && created.explanation_review === 'pending' && created.sources.length === 2, 'Created TermWrite defaults/source mismatch');
  ensure(createBody.sources.map((item: any) => item.ppt_page_id).join() === `${owned.ids.page2},${owned.ids.page1}`, 'Create did not submit page 2 then page 1');
  ensure(created.sources.map((item: any) => item.ppt_page_id).join() === `${owned.ids.page1},${owned.ids.page2}`, 'Backend did not return sorted sources');
  ensure(await teacher.getByLabel('收录状态', { exact: true }).count() === 1, 'Saved edit did not expose inclusion selector');
  ensure(JSON.stringify(await pack()) === JSON.stringify(originalPack), 'Create changed frozen pack');
  evidence.create = { id: createdId, version: 1, inclusion: created.inclusion, review: created.explanation_review, requestSourceOrder: createBody.sources.map((item: any) => item.ppt_page_id), verifiedSourceOrder: created.sources.map((item: any) => item.ppt_page_id), sources: created.sources };
  checks.push('D create fixed candidate/pending without inclusion selector → page 2 then page 1 sources → backend sorted exact GET v1 succeeds; saved edit exposes inclusion');
  await button(teacher, '关闭术语草稿').click();
  await button(teacher, `编辑当前术语 ${termId}`).click(); await teacher.getByLabel('专业解释', { exact: true }).waitFor();
  await teacher.getByLabel('专业解释', { exact: true }).fill('048BR 修订解释（待审核）');
  await button(teacher, '保存术语新版本').click(); await teacher.getByText(/术语 v2 已持久化并通过指定版本 GET 核对/).waitFor();
  const edited = await get(`terms/${termId}?version=2`);
  ensure(edited.explanation_review === 'pending' && edited.explanation === '048BR 修订解释（待审核）', 'Edit did not reset review to pending');
  ensure(JSON.stringify(await pack()) === JSON.stringify(originalPack), 'Edit changed frozen pack');
  ensure(await teacher.getByTestId('frozen-term').innerText() === originalFrozenText, 'Frozen D row changed after edit');
  ensure(await student.locator('.student-term').first().innerText() === originalStudent, 'Student A changed after edit');
  evidence.edit = { id: termId, version: 2, review: edited.explanation_review, explanation: edited.explanation };
  checks.push('edit frozen-reference term v1 → v2 pending; frozen D and student A still v1/original explanation');

  // Direct-list review: v2 commits to v3, but the first response is withheld.
  // Recovery replays the same review request, then survives one exact-GET 503 read-only.
  await button(teacher, '关闭术语草稿').click();
  ensure(await button(teacher, '关闭术语草稿').count() === 0, 'Review draft was not closed');
  let reviewAttempts = 0, droppedReview: any, reviewExactGets = 0;
  await teacher.route(`**/api/classroom/v1/terms/${termId}/review`, async (route: any) => {
    reviewAttempts++;
    if (reviewAttempts === 1) {
      const response = await route.fetch(); ensure(response.status() === 200, `Committed review ${response.status()}`);
      droppedReview = { body: await response.json(), request: { body: route.request().postData(), headers: route.request().headers() } };
      await route.abort('internetdisconnected');
    } else await route.continue();
  });
  await button(teacher, `确认专业解释 ${termId}`).click(); await teacher.getByText(/网络失败，写入结果未知/).waitFor();
  ensure(droppedReview.body.version === 3, 'Original review did not commit v3');
  ensure(await button(teacher, '使用原术语请求重试').isEnabled(), 'Direct-list review has no enabled recovery action');
  ensure(await button(teacher, '新建术语').isDisabled() && await button(teacher, `编辑当前术语 ${termId}`).isDisabled() && await button(teacher, `拒绝专业解释 ${termId}`).isDisabled(), 'Unknown review did not lock other writes');
  await teacher.route(`**/api/classroom/v1/terms/${termId}?version=3`, async (route: any) => {
    reviewExactGets++;
    if (reviewExactGets === 1) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INJECTED_REVIEW_VERIFICATION_FAILURE', message: '048BR review exact GET 503', request_id: '048BR-review', details: {} } }) });
    else await route.continue();
  });
  const reviewReplayPromise = teacher.waitForResponse((response: any) => response.request().method() === 'POST' && response.url().endsWith(`/terms/${termId}/review`));
  await button(teacher, '使用原术语请求重试').click(); const reviewReplay = await reviewReplayPromise;
  const reviewReplayRequest = reviewReplay.request();
  ensure(reviewReplay.headers()['idempotency-replayed'] === 'true' && reviewReplayRequest.postData() === droppedReview.request.body && reviewReplayRequest.headers()['if-match'] === droppedReview.request.headers['if-match'] && reviewReplayRequest.headers()['idempotency-key'] === droppedReview.request.headers['idempotency-key'], 'Review replay changed original request');
  await teacher.getByText(/写入已返回，核对未完成.*048BR review exact GET 503/).waitFor();
  ensure(await button(teacher, '重试术语核对').isEnabled() && await button(teacher, '关闭术语草稿').count() === 0, 'Direct-list read-only review recovery unavailable');
  await capture(teacher, 'D-review-verification-failure', 1280); await capture(teacher, 'D-review-verification-failure', 390);
  await button(teacher, '重试术语核对').click(); await teacher.getByText(/术语 v3 的专业解释审核已持久化并核对/).waitFor();
  const reviewed = await get(`terms/${termId}?version=3`);
  ensure(reviewed.explanation_review === 'confirmed' && reviewed.explanation === edited.explanation && reviewed.sign_resource.review === 'pending', 'Review v3 mismatch');
  ensure(reviewAttempts === 2 && reviewExactGets === 2, 'Review recovery request counts mismatch');
  ensure(await teacher.getByTestId('current-term').filter({ hasText: termId }).getAttribute('data-version') === '3', 'Review created more than one version');
  ensure(JSON.stringify(await pack()) === JSON.stringify(originalPack), 'Review changed frozen pack');
  ensure(await student.locator('.student-term').first().innerText() === originalStudent, 'Student A changed after review');
  await teacher.unroute(`**/api/classroom/v1/terms/${termId}/review`); await teacher.unroute(`**/api/classroom/v1/terms/${termId}?version=3`);
  evidence.review = { id: termId, version: 3, decision: 'confirmed', signReview: reviewed.sign_resource.review, originalRequest: droppedReview.request, replayRequest: { body: reviewReplayRequest.postData(), headers: reviewReplayRequest.headers() }, idempotencyReplayed: true, sameBody: true, sameIfMatch: true, sameIdempotencyKey: true, reviewAttempts, exactVersionGets: reviewExactGets, exactGetFailures: [503], versionsAdded: 1 };
  checks.push('closed-draft direct-list review commits v3 with response loss → identical same-key replay → exact GET 503 → enabled workspace read-only retry; two POSTs/two exact GETs, one new version, frozen pack/student A unchanged');

  await teacher.reload(); await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await button(teacher, 'D 准备与修订').click(); await button(teacher, '课程术语').click();
  await teacher.getByTestId('current-term').filter({ hasText: termId }).waitFor();
  ensure(await teacher.getByTestId('current-term').filter({ hasText: termId }).getAttribute('data-version') === '3', 'Current v3 not visible after reload');
  ensure(await teacher.getByTestId('frozen-term').getAttribute('data-version') === '1', 'Frozen version changed after reload');
  checks.push('teacher reload: current v3 visible, frozen pack still exact v1');

  // A real PATCH commits, then its response is withheld. Same-key replay gets a real response;
  // the first exact-version GET is deliberately failed to verify read-only recovery.
  await button(teacher, `编辑当前术语 ${termId}`).click(); await teacher.getByLabel('专业解释', { exact: true }).fill('048BR 第四版安全恢复');
  let patchAttempts = 0, dropped: any, exactGetFailures = 0;
  await teacher.route(`**/api/classroom/v1/terms/${termId}`, async (route: any) => {
    if (route.request().method() !== 'PATCH') { await route.continue(); return; }
    patchAttempts++;
    if (patchAttempts === 1) {
      const response = await route.fetch(); ensure(response.status() === 200, `Committed PATCH ${response.status()}`);
      dropped = { body: await response.json(), request: { body: route.request().postData(), headers: route.request().headers() } };
      await route.abort('internetdisconnected');
    } else await route.continue();
  });
  await button(teacher, '保存术语新版本').click(); await teacher.getByText(/网络失败，写入结果未知/).waitFor();
  ensure(dropped.body.version === 4, 'Original PATCH did not commit v4');
  ensure(await button(teacher, '保存术语新版本').isDisabled() && await button(teacher, '新建术语').isDisabled() && await button(teacher, `确认专业解释 ${termId}`).isDisabled(), 'Unknown result did not lock term writes');
  await teacher.route(`**/api/classroom/v1/terms/${termId}?version=4`, async (route: any) => {
    if (exactGetFailures++ === 0) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INJECTED_VERIFICATION_FAILURE', message: '048BR exact GET 503', request_id: '048BR', details: {} } }) });
    else await route.continue();
  });
  const replayPromise = teacher.waitForResponse((response: any) => response.request().method() === 'PATCH' && response.url().endsWith(`/terms/${termId}`));
  await button(teacher, '使用原术语请求重试').click(); const replay = await replayPromise;
  const replayRequest = replay.request();
  evidence.replayDebug = { request: JSON.parse(replayRequest.postData()), response: await replay.json() };
  ensure(replay.headers()['idempotency-replayed'] === 'true' && replayRequest.postData() === dropped.request.body && replayRequest.headers()['if-match'] === dropped.request.headers['if-match'] && replayRequest.headers()['idempotency-key'] === dropped.request.headers['idempotency-key'], 'Replay changed original request');
  await teacher.getByText(/写入已返回，核对未完成.*048BR exact GET 503/).waitFor();
  ensure(await button(teacher, '保存术语新版本').isDisabled() && await button(teacher, '新建术语').isDisabled(), 'Verification failure unlocked writes');
  await capture(teacher, 'D-verification-failure', 1280); await capture(teacher, 'D-verification-failure', 390);
  await button(teacher, '重试术语核对').click(); await teacher.getByText(/术语 v4 已持久化并通过指定版本 GET 核对/).waitFor();
  const recovered = await get(`terms/${termId}?version=4`);
  ensure(recovered.explanation === '048BR 第四版安全恢复' && patchAttempts === 2 && exactGetFailures === 2, 'Safe recovery request counts/version mismatch');
  ensure(JSON.stringify(await pack()) === JSON.stringify(originalPack), 'Recovery changed frozen pack');
  await teacher.unroute(`**/api/classroom/v1/terms/${termId}`); await teacher.unroute(`**/api/classroom/v1/terms/${termId}?version=4`);
  evidence.unknownRecovery = { committedStatus: 200, responseWithheld: true, patchAttempts, idempotencyReplayed: true, sameBody: true, sameIfMatch: dropped.request.headers['if-match'], sameIdempotencyKey: true, exactGetFailures: [503], recoveredVersion: 4, frozenPackByteEqual: true };
  checks.push('committed PATCH response loss → identical original replay → exact GET 503 lock → read-only retry verifies v4; two PATCH attempts total, pack byte-equal');

  await capture(teacher, 'D-current-and-frozen', 1280); await capture(teacher, 'D-current-and-frozen', 390);
  await capture(student, 'A-original-frozen', 1280); await capture(student, 'A-original-frozen', 390);
  evidence.finalFrozen = { id: originalPack.entries[0].term_id, version: originalPack.entries[0].term_version, explanation: originalPack.entries[0].explanation, byteEqualAfterEveryWrite: true, studentTextUnchanged: await student.locator('.student-term').first().innerText() === originalStudent };
  await vite.close(); vite = undefined;

  mock = await startHarness();
  const mockTeacher = await context.newPage(); mockTeacher.setDefaultTimeout(25000); mockTeacher.on('pageerror', (error: Error) => errors.push(error.message));
  await mockTeacher.goto(`${mock.origin}/?user=teacher-demo&classroom=class-demo`);
  await mockTeacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await button(mockTeacher, 'D 准备与修订').click(); await button(mockTeacher, '课程术语').click();
  await mockTeacher.getByText('Mock：课堂冻结包只读，课程当前术语工作区不可用。', { exact: true }).waitFor();
  ensure(await button(mockTeacher, '新建术语').count() === 0 && await mockTeacher.getByTestId('frozen-term').count() > 0, 'Mock exposed editing or lost frozen read-only view');
  await capture(mockTeacher, 'Mock-readonly', 1280); await capture(mockTeacher, 'Mock-readonly', 390); await mockTeacher.close();
  checks.push('Mock D frozen pack remains readable; current-term create/edit/review controls absent; desktop and 390 no overflow');

  ensure(errors.length === 0, errors.join('\n'));
  evidence.layoutErrors = []; evidence.requestCounts = { reviewAttempts, reviewExactVersionGets: reviewExactGets, patchAttempts, patchExactVersionGets: exactGetFailures };
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  if (teacherPage) await teacherPage.screenshot({ path: `${webRoot}/test-results/048BR-failure.png`, fullPage: true }).catch(() => {});
  evidence.errors = [...errors, (error as Error).message]; await mkdir(`${webRoot}/test-results`, { recursive: true }); await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); throw error;
} finally {
  await browser?.close(); await vite?.close(); await mock?.close();
  if (owned) { evidence.cleanup = await owned.demo.close(); await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); await writeFile(`${webRoot}/test-results/term-editor-048BR-browser-cleanup.json`, JSON.stringify(evidence.cleanup, null, 2)); }
}

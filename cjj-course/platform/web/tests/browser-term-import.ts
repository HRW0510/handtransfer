// 048F + 048FR real Edge + owned 045 PostgreSQL/API/private PPTX storage/explicit worker.
import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';
import { createServer, type ViteDevServer } from 'vite';
import { persistentProxy } from '../vite.config.ts';
import { startHarness } from './harness.ts';

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const web = local('../'), results = process.env.BROWSER_RESULTS_DIR ? resolve(process.env.BROWSER_RESULTS_DIR) + sep : local('../test-results/');
const fixture = local('../../server/spikes/pptx_import_050c/fixture.pptx');
const apiPrefix = '/api/classroom/v1/';
const evidencePath = `${results}term-import-048F-browser-evidence.json`;
class OwnedDemo {
  private messages: any[] = []; private waiters: ((value: any) => void)[] = [];
  private child: ChildProcessWithoutNullStreams;
  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    createInterface({ input: child.stdout }).on('line', line => {
      try { const value = JSON.parse(line), resolve = this.waiters.shift(); if (resolve) resolve(value); else this.messages.push(value); } catch {}
    });
    child.stderr.resume();
  }
  private next(timeout = 120000) {
    if (this.messages.length) return Promise.resolve(this.messages.shift());
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Owned Demo response timed out')), timeout);
      this.waiters.push(value => { clearTimeout(timer); value?.error ? reject(new Error(`Owned Demo failed: ${value.error}`)) : resolve(value); });
    });
  }
  static async start() {
    const child = spawn(local('../../server/.venv/Scripts/python.exe'), ['-B', local('./persistent-demo-helper.py')], { cwd: web, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const demo = new OwnedDemo(child), ids = await demo.next();
    ok(ids.root_url && ids.classroom && ids.course && ids.lesson, 'Owned Demo startup failed');
    return { demo, ids };
  }
  command(command: string) { this.child.stdin.write(JSON.stringify({ command }) + '\n'); return this.next(); }
  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = once(this.child, 'exit'); this.child.stdin.end(JSON.stringify({ command: 'close' }) + '\n'); await exited;
    }
    const result = await this.next(5000);
    ok(this.child.exitCode === 0 && result.api_stopped && result.pg_stopped && result.data_retained === false, 'Owned Demo cleanup was not confirmed');
    return result;
  }
}
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const evidence: Record<string, any> = { date: '2026-11-06', task: '048F+048FR', layouts: [], pageErrors: [], checks: [], cleanup: 'pending' };
const requests: { method: string; path: string; headers: Record<string, string>; body: string }[] = [];
let owned: Awaited<ReturnType<typeof OwnedDemo.start>> | undefined, vite: ViteDevServer | undefined;
let mock: Awaited<ReturnType<typeof startHarness>> | undefined, browser: any, teacher: any;
const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
const prepare = (page: any) => button(page, 'D 准备与修订').click();
try {
  await mkdir(results, { recursive: true }); owned = await OwnedDemo.start();
  const { root_url: api, classroom, course: courseId, lesson: lessonId } = owned.ids;
  evidence.demo = { api, classroom, courseId, lessonId, ownedCluster: owned.ids.owned_cluster, pgPort: owned.ids.pg_port, privatePptxStorage: true };
  vite = await createServer({ configFile: false, root: web, envDir: false,
    define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') },
    server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) } });
  await vite.listen(); const address = vite.httpServer!.address(); ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true }); evidence.edge = await browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const newPage = async () => { const page = await context.newPage(); page.setDefaultTimeout(40000); page.on('pageerror', (error: Error) => evidence.pageErrors.push(error.message)); return page; };
  teacher = await newPage(); const student = await newPage();
  teacher.on('request', (request: any) => {
    const url = new URL(request.url()); if (!url.pathname.startsWith(apiPrefix)) return;
    requests.push({ method: request.method(), path: url.pathname + url.search, headers: request.headers(), body: request.postData() ?? '' });
  });
  async function get(path: string, user = 'teacher-010c') {
    const response = await fetch(api + apiPrefix + path, { headers: { 'X-Development-User': user } });
    ok(response.ok, `GET ${path}: ${response.status}`); return response.json();
  }
  const frozen = async () => {
    const [snapshot, deck, pack] = await Promise.all(['snapshot', 'deck', 'term-pack'].map(resource => get(`classrooms/${classroom}/${resource}`)));
    return { snapshot, deck, pack };
  };
  async function capture(page: any, name: string, width: number) {
    await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    ok(layout.scrollWidth <= width, `${name}/${width} overflow`); evidence.layouts.push({ name, ...layout });
    await page.screenshot({ path: `${results}048F-${name}-${width}.png`, fullPage: true });
  }
  const oldBefore = await frozen();
  await student.goto(`${origin}/?user=student-010c&classroom=${classroom}`); await student.locator('.student-term').first().waitFor();
  const studentBefore = await student.locator('body').innerText();
  await teacher.goto(`${origin}/?user=teacher-010c&classroom=${classroom}`); await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await prepare(teacher); await button(teacher, '课程术语').click(); await teacher.getByText('课程当前术语 · 1 项', { exact: true }).waitFor();
  await button(teacher, '新建术语').click();
  let importedOption = teacher.getByTestId('term-source-target').locator('option').filter({ hasText: '本次导入课件' });
  ok(await importedOption.evaluate((option: HTMLOptionElement) => option.disabled), 'Import target was enabled before any task');
  ok((await teacher.getByTestId('term-source-target').inputValue()).startsWith('frozen:'), 'Frozen deck is not the default source');
  await button(teacher, '关闭术语草稿').click(); await button(teacher, '课件与课堂').click();

  const uploadPath = `${apiPrefix}lessons/${lessonId}/ppt-imports`;
  await teacher.getByLabel('选择 PPTX 文件', { exact: true }).setInputFiles(fixture);
  const acceptedPromise = teacher.waitForResponse((response: any) => new URL(response.url()).pathname === uploadPath && response.status() === 202);
  await button(teacher, '上传并创建解析任务').click(); const queued = await (await acceptedPromise).json();
  equal(queued.status, 'queued'); equal(queued.lesson_id, lessonId);
  await button(teacher, '课程术语').click(); await button(teacher, '新建术语').click();
  importedOption = teacher.getByTestId('term-source-target').locator('option').filter({ hasText: '本次导入课件' });
  ok(await importedOption.evaluate((option: HTMLOptionElement) => option.disabled), 'Queued import target was enabled');
  ok((await importedOption.innerText()).includes('尚未 ready'));
  await button(teacher, '关闭术语草稿').click(); await button(teacher, '课件与课堂').click();
  const worker = await owned.demo.command('worker_once'); equal(worker.worker_exit, 0);
  await teacher.getByTestId('pptx-verified-preview').waitFor();
  const ready = await get(`ppt-imports/${queued.id}`); equal(ready.status, 'ready'); equal(ready.ppt_page_ids.length, 2);
  const file = await get(`files/${ready.file_id}`);
  const importedPages = (await get(`lessons/${lessonId}/ppt-pages?deck_id=${ready.deck_id}&deck_version=${ready.deck_version}&limit=100`)).items;
  equal(importedPages.length, 2); const second = importedPages[1], rhythm = second.regions.find((region: any) => region.text.includes('缓慢重复'));
  ok(second && rhythm, 'Real second page / 缓慢重复 region missing');
  evidence.import = { task: ready, worker, file, pages: importedPages.map((page: any) => ({ id: page.id, deck_id: page.deck_id, deck_version: page.deck_version, page_number: page.page_number, source_file_id: page.source_file_id, regions: page.regions })) };
  evidence.checks.push('queued import option disabled; explicit worker ready + source File + complete ordered two pages verified before enabling import');

  await button(teacher, '课程术语').click(); await button(teacher, '新建术语').click();
  importedOption = teacher.getByTestId('term-source-target').locator('option').filter({ hasText: '本次导入课件' });
  ok(await importedOption.evaluate((option: HTMLOptionElement) => !option.disabled), 'Verified ready import target is disabled');
  const importedTargetValue = await importedOption.getAttribute('value'); ok(importedTargetValue);
  await teacher.getByTestId('term-source-target').selectOption(importedTargetValue);
  await teacher.getByLabel('术语名称', { exact: true }).fill('048F 缓慢重复');
  await teacher.getByLabel('术语英文', { exact: true }).fill('repeat slowly');
  await teacher.getByLabel('专业解释', { exact: true }).fill('048F 以较慢节奏再次示范动作');
  await button(teacher, '新增本次导入课件来源').click();
  const locator = `${second.id}\0${rhythm.id}`;
  await teacher.getByLabel('来源页与区块 1', { exact: true }).selectOption(locator);
  await teacher.getByLabel('原文引文 1', { exact: true }).fill('缓慢重复');
  const targetBeforeNavigation = await teacher.getByTestId('term-source-target').inputValue();
  await button(teacher, '课件与课堂').click(); await button(teacher, 'C 授课').click(); await prepare(teacher); await button(teacher, '课程术语').click();
  equal(await teacher.getByLabel('术语名称', { exact: true }).inputValue(), '048F 缓慢重复');
  equal(await teacher.getByTestId('term-source-target').inputValue(), targetBeforeNavigation);
  equal(await teacher.getByLabel('来源页与区块 1', { exact: true }).inputValue(), locator);
  equal(await teacher.getByLabel('原文引文 1', { exact: true }).inputValue(), '缓慢重复');
  evidence.checks.push('unsaved imported-source draft and explicit task/deck target survive D tab + C/D navigation');
  await capture(teacher, 'D-imported-draft', 1280); await capture(teacher, 'D-imported-draft', 390);

  // Real create commits v1 but the first response is withheld. Same-key replay then survives an exact-GET 503.
  const createPath = `${apiPrefix}courses/${courseId}/terms`;
  let createAttempts = 0, dropped: any;
  await teacher.route(`**${createPath}`, async (route: any) => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    createAttempts++;
    if (createAttempts === 1) {
      const response = await route.fetch(); equal(response.status(), 201);
      dropped = { body: await response.json(), request: { body: route.request().postData(), headers: route.request().headers() } };
      await route.abort('internetdisconnected');
    } else await route.continue();
  });
  await button(teacher, '保存术语新版本').click(); await teacher.getByText(/网络失败，写入结果未知/).waitFor();
  const createdId = dropped.body.id as string; ok(createdId); equal(dropped.body.version, 1);
  equal(JSON.parse(dropped.request.body).sources.length, 1);
  deepStrictEqual(JSON.parse(dropped.request.body).sources[0], { ppt_page_id: second.id, deck_version: ready.deck_version, region_id: rhythm.id, quote: '缓慢重复' });
  ok(await button(teacher, '使用原术语请求重试').isEnabled());
  let exactGets = 0;
  await teacher.route(`**${apiPrefix}terms/${createdId}?version=1`, async (route: any) => {
    exactGets++;
    if (exactGets === 1) await route.fulfill({ status: 503, json: { error: { code: 'INJECTED_048F_VERIFY', message: '048F exact GET 503', request_id: '048F', details: {} } } });
    else await route.continue();
  });
  const replayPromise = teacher.waitForResponse((response: any) => response.request().method() === 'POST' && new URL(response.url()).pathname === createPath && response.status() === 201);
  await button(teacher, '使用原术语请求重试').click(); const replay = await replayPromise;
  equal(replay.headers()['idempotency-replayed'], 'true');
  equal(replay.request().postData(), dropped.request.body);
  for (const header of ['if-match', 'idempotency-key', 'x-development-user', 'x-csrf-token']) equal(replay.request().headers()[header], dropped.request.headers[header]);
  await teacher.getByText(/写入已返回，核对未完成.*048F exact GET 503/).waitFor();
  const postsBeforeReadRetry = requests.filter(request => request.method === 'POST').length;
  await button(teacher, '重试术语核对').click(); await teacher.getByText(/术语 v1 已持久化并通过指定版本 GET 核对/).waitFor();
  equal(requests.filter(request => request.method === 'POST').length, postsBeforeReadRetry);
  equal(createAttempts, 2); equal(exactGets, 2);
  const v1 = await get(`terms/${createdId}?version=1`);
  equal(v1.inclusion, 'candidate'); equal(v1.explanation_review, 'pending'); deepStrictEqual(v1.sources, JSON.parse(dropped.request.body).sources);
  evidence.createRecovery = { id: createdId, createAttempts, firstStatus: 201, responseWithheld: true, replayStatus: replay.status(), idempotencyReplayed: true,
    sameBody: true, sameHeaders: true, request: dropped.request, exactGets, exactGetFailures: [503], readRetryExtraPosts: 0, verified: v1 };
  evidence.checks.push('real imported-source create v1 response loss → identical same-key replay → exact GET 503 → zero-POST verification recovery');
  await teacher.unroute(`**${createPath}`); await teacher.unroute(`**${apiPrefix}terms/${createdId}?version=1`);

  await teacher.getByLabel('收录状态', { exact: true }).selectOption('included');
  await button(teacher, '保存术语新版本').click(); await teacher.getByText(/术语 v2 已持久化并通过指定版本 GET 核对/).waitFor();
  const v2 = await get(`terms/${createdId}?version=2`); equal(v2.inclusion, 'included'); equal(v2.explanation_review, 'pending'); deepStrictEqual(v2.sources, v1.sources);
  await button(teacher, `确认专业解释 ${createdId}`).click(); await teacher.getByText(/术语 v3 的专业解释审核已持久化并核对/).waitFor();
  const v3 = await get(`terms/${createdId}?version=3`);
  equal(v3.inclusion, 'included'); equal(v3.explanation_review, 'confirmed'); equal(v3.reviewed_by, 'teacher-010c'); deepStrictEqual(v3.sources, v1.sources);
  deepStrictEqual(v3.sign_resource, v1.sign_resource);
  evidence.versions = { v1, v2, v3, editRequest: requests.find(request => request.method === 'PATCH' && request.path === `${apiPrefix}terms/${createdId}`),
    reviewRequest: requests.find(request => request.method === 'POST' && request.path === `${apiPrefix}terms/${createdId}/review`) };
  evidence.checks.push('candidate/pending v1 → included/pending v2 → included/confirmed v3; exact GET retains only imported page/deck/region/quote and sign resource');
  await capture(teacher, 'D-confirmed-imported-source', 1280); await capture(teacher, 'D-confirmed-imported-source', 390);

  // 048FR: invalidate the verified import while the create preflight GET is held.
  await button(teacher, '新建术语').click(); await teacher.getByTestId('term-source-target').selectOption(targetBeforeNavigation);
  await teacher.getByLabel('术语名称', { exact: true }).fill('048FR 延迟读取复核');
  await teacher.getByLabel('专业解释', { exact: true }).fill('课程版本读取后再次核对导入来源');
  await button(teacher, '新增本次导入课件来源').click();
  await teacher.getByLabel('来源页与区块 1', { exact: true }).selectOption(locator);
  await teacher.getByLabel('原文引文 1', { exact: true }).fill('缓慢重复');
  const coursePath = `${apiPrefix}courses/${courseId}`, courseBeforeRace = await get(`courses/${courseId}`);
  let releaseHeldCourse!: () => void, announceHeldCourse!: () => void, preflightHeld = false;
  const heldCourse = new Promise<void>(resolve => { announceHeldCourse = resolve; });
  await teacher.route(`**${coursePath}`, async (route: any) => {
    if (route.request().method() !== 'GET' || preflightHeld) { await route.continue(); return; }
    preflightHeld = true; announceHeldCourse();
    await new Promise<void>(resolve => { releaseHeldCourse = resolve; });
    await route.continue();
  });
  const createPostsBeforeRace = requests.filter(request => request.method === 'POST' && request.path === createPath).length;
  await button(teacher, '保存术语新版本').click(); await heldCourse;
  await button(teacher, '课件与课堂').click();
  await teacher.getByLabel('已知任务 ID', { exact: true }).fill('00000000-0000-4000-8000-000000000000');
  await button(teacher, '查询并恢复任务').click(); await teacher.getByText(/任务读取失败/).waitFor();
  await button(teacher, '课程术语').click(); await teacher.getByText(/原导入任务已改选或来源目标已失效/).waitFor();
  equal(await teacher.getByLabel('术语名称', { exact: true }).inputValue(), '048FR 延迟读取复核');
  equal(await teacher.getByTestId('term-source-target').inputValue(), targetBeforeNavigation);
  const invalidSourceOption = teacher.getByLabel('来源页与区块 1', { exact: true }).locator('option:checked');
  ok((await invalidSourceOption.innerText()).includes(second.id) && (await invalidSourceOption.innerText()).includes(rhythm.id));
  equal(await teacher.getByLabel('原文引文 1', { exact: true }).inputValue(), '缓慢重复');
  const invalidationVisibleBeforeRelease = true;
  releaseHeldCourse(); await teacher.getByText(/保存准备失败：草稿原来源目标已失效或导入任务已改选/).waitFor();
  await teacher.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const createPostsAfterRelease = requests.filter(request => request.method === 'POST' && request.path === createPath).length - createPostsBeforeRace;
  equal(createPostsAfterRelease, 0); equal((await get(`courses/${courseId}`)).version, courseBeforeRace.version);
  ok((await invalidSourceOption.innerText()).includes(second.id) && (await invalidSourceOption.innerText()).includes(rhythm.id));
  equal(await teacher.getByLabel('原文引文 1', { exact: true }).inputValue(), '缓慢重复');
  await capture(teacher, 'D-preflight-race-blocked', 1280); await capture(teacher, 'D-preflight-race-blocked', 390);
  await teacher.unroute(`**${coursePath}`);

  await button(teacher, '课件与课堂').click();
  await teacher.getByLabel('已知任务 ID', { exact: true }).fill(ready.id);
  await button(teacher, '查询并恢复任务').click(); await teacher.getByTestId('pptx-verified-preview').waitFor();
  await button(teacher, '课程术语').click();
  importedOption = teacher.getByTestId('term-source-target').locator('option').filter({ hasText: '本次导入课件' });
  ok(await importedOption.evaluate((option: HTMLOptionElement) => !option.disabled), 'Restored import target is disabled');
  ok(await button(teacher, '保存术语新版本').isEnabled());
  const resubmitResponsePromise = teacher.waitForResponse((response: any) => response.request().method() === 'POST' && new URL(response.url()).pathname === createPath && response.status() === 201);
  await button(teacher, '保存术语新版本').click(); const resubmitResponse = await resubmitResponsePromise;
  const resubmittedId = (await resubmitResponse.json()).id as string;
  await teacher.getByText(/术语 v1 已持久化并通过指定版本 GET 核对/).waitFor();
  const resubmittedV1 = await get(`terms/${resubmittedId}?version=1`);
  deepStrictEqual(resubmittedV1.sources, [{ ppt_page_id: second.id, deck_version: ready.deck_version, region_id: rhythm.id, quote: '缓慢重复' }]);
  const resubmittedCreatePosts = requests.filter(request => request.method === 'POST' && request.path === createPath).length - createPostsBeforeRace;
  equal(resubmittedCreatePosts, 1);
  evidence.preflightRace = { originalTarget: targetBeforeNavigation, recoveryTask: '00000000-0000-4000-8000-000000000000', heldRead: 'GET current course',
    invalidationVisibleBeforeRelease, createPostsAfterRelease, courseVersionBefore: courseBeforeRace.version, courseVersionAfterBlock: courseBeforeRace.version,
    draftRetained: true, targetRetained: true, regionRetained: rhythm.id, quoteRetained: '缓慢重复', restoredTask: ready.id,
    resubmittedCreatePosts, resubmittedStatus: resubmitResponse.status(), resubmittedId, verified: resubmittedV1,
    request: requests.filter(request => request.method === 'POST' && request.path === createPath).at(-1) };
  evidence.checks.push('048FR held course GET → invalid target visible before release → zero POST + unchanged course version/draft → restore original task → explicit one-POST resubmit + exact v1 GET');

  // Explicitly selecting a nonexistent recovery task invalidates the old target without rebinding or writing the draft.
  await button(teacher, '新建术语').click(); await teacher.getByTestId('term-source-target').selectOption(targetBeforeNavigation);
  await teacher.getByLabel('术语名称', { exact: true }).fill('048F 不应自动改绑'); await button(teacher, '新增本次导入课件来源').click();
  const invalidDraftPosts = requests.filter(request => request.method === 'POST' && request.path === createPath).length;
  await button(teacher, '课件与课堂').click();
  await teacher.getByLabel('已知任务 ID', { exact: true }).fill('00000000-0000-4000-8000-000000000000');
  await button(teacher, '查询并恢复任务').click(); await teacher.getByText(/任务读取失败/).waitFor();
  await button(teacher, '课程术语').click(); await teacher.getByText(/原导入任务已改选或来源目标已失效/).waitFor();
  equal(await teacher.getByLabel('术语名称', { exact: true }).inputValue(), '048F 不应自动改绑');
  equal(await teacher.getByTestId('term-source-target').inputValue(), targetBeforeNavigation);
  ok(await button(teacher, '保存术语新版本').isDisabled());
  equal(requests.filter(request => request.method === 'POST' && request.path === createPath).length, invalidDraftPosts);
  evidence.targetInvalidation = { originalTarget: targetBeforeNavigation, recoveryTask: '00000000-0000-4000-8000-000000000000', draftRetained: true, targetRetained: true, saveDisabled: true, extraCreatePosts: 0 };
  evidence.checks.push('explicit invalid task selection preserves old draft/target, shows no-auto-rebind protection and blocks save with zero extra POST');
  await capture(teacher, 'D-target-invalidated', 1280); await capture(teacher, 'D-target-invalidated', 390);

  const oldAfter = await frozen();
  const { server_time: beforeReadTime, ...snapshotBefore } = oldBefore.snapshot;
  const { server_time: afterReadTime, ...snapshotAfter } = oldAfter.snapshot;
  deepStrictEqual(snapshotAfter, snapshotBefore); deepStrictEqual(oldAfter.deck, oldBefore.deck); deepStrictEqual(oldAfter.pack, oldBefore.pack);
  const studentAfter = await student.locator('body').innerText(); equal(studentAfter, studentBefore); ok(!studentAfter.includes('048F 缓慢重复'));
  evidence.frozenIsolation = { beforeReadTime, afterReadTime, oldPersistedFieldsEqual: true, deckEqual: true, packEqual: true, studentUnchanged: true };
  await vite.close(); vite = undefined;

  mock = await startHarness(); const mockPage = await newPage();
  await mockPage.goto(`${mock.origin}/?user=teacher-demo&classroom=class-demo`); await mockPage.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await prepare(mockPage); await button(mockPage, '课程术语').click();
  await mockPage.getByText('Mock：课堂冻结包只读，课程当前术语工作区不可用。', { exact: true }).waitFor();
  equal(await button(mockPage, '新建术语').count(), 0); ok(await mockPage.getByTestId('frozen-term').count() > 0);
  await capture(mockPage, 'Mock-readonly', 1280); await capture(mockPage, 'Mock-readonly', 390);
  evidence.checks.push('old classroom persisted snapshot/deck/pack and student A unchanged; Mock remains read-only; 1280/390 no overflow');
  deepStrictEqual(evidence.pageErrors, []); evidence.passed = true;
  evidence.httpCounts = { createPosts: requests.filter(request => request.method === 'POST' && request.path === createPath).length, recoveryCreateAttempts: createAttempts, exactV1Gets: exactGets, allPosts: requests.filter(request => request.method === 'POST').map(request => request.path), allPatches: requests.filter(request => request.method === 'PATCH').map(request => request.path) };
} catch (error) {
  evidence.failure = (error as Error).message;
  await teacher?.screenshot({ path: `${results}048F-failure.png`, fullPage: true, timeout: 5000 }).catch(() => {});
  throw error;
} finally {
  await browser?.close(); await vite?.close(); await mock?.close();
  if (owned) evidence.cleanup = await owned.demo.close();
  await mkdir(results, { recursive: true }); await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
  await writeFile(`${results}term-import-048F-browser-cleanup.json`, JSON.stringify(evidence.cleanup, null, 2));
  console.log(JSON.stringify({ passed: evidence.passed, failure: evidence.failure, versions: evidence.versions && { v1: evidence.versions.v1.version, v2: evidence.versions.v2.version, v3: evidence.versions.v3.version }, layouts: evidence.layouts, cleanup: evidence.cleanup }, null, 2));
}

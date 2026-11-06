// 048E, 048G (--with-terms) or 048H (--cross-lesson) with the owned 045 Demo.
import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import { persistentProxy } from '../vite.config.ts';
import { startHarness } from './harness.ts';

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const web = local('../'), results = process.env.BROWSER_RESULTS_DIR ? resolve(process.env.BROWSER_RESULTS_DIR) + sep : local('../test-results/');
const apiPrefix = '/api/classroom/v1/';
const crossLesson = process.argv.includes('--cross-lesson');
const withTerms = crossLesson || process.argv.includes('--with-terms');
const task = crossLesson ? '048H' : withTerms ? '048G' : '048E';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const evidence: Record<string, any> = { task, layouts: [], pageErrors: [], cleanup: 'pending' };
const posts: { path: string; headers: Record<string, string>; body: string }[] = [];
const browserReads: string[] = [];
const directReads: string[] = [];
const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
const prepare = (page: any) => button(page, 'D 准备与修订').click();
const chinesePage = '第二课：动作节奏\n缓慢重复';
await mkdir(results, { recursive: true });
const child = spawn(local('../../server/.venv/Scripts/python.exe'), ['-B', local('./persistent-demo-helper.py')], {
  cwd: web, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
});
const exit = once(child, 'exit');
child.stderr.resume();
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function nextDemoMessage() {
  const line = await lines.next();
  ok(!line.done, 'Demo exited before its response');
  const result = JSON.parse(line.value);
  ok(!result.error, `Demo error: ${result.error}`);
  return result;
}
async function demoCommand(command: string, lesson_id?: string) {
  child.stdin.write(JSON.stringify({ command, lesson_id }) + '\n');
  return nextDemoMessage();
}
let vite: ViteDevServer | undefined, mock: Awaited<ReturnType<typeof startHarness>> | undefined, browser: any, teacher: any;
try {
  const ids = await nextDemoMessage();
  const { root_url: api, classroom: oldId, lesson: sourceLessonId, course: courseId } = ids;
  let lessonId = sourceLessonId;
  ok(api && oldId && sourceLessonId && courseId);
  evidence.demo = { oldId, sourceLessonId, courseId, ownedCluster: ids.owned_cluster, api, pgPort: ids.pg_port };
  vite = await createServer({
    configFile: false, root: web, envDir: false,
    define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') },
    server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) },
  });
  await vite.listen();
  const address = vite.httpServer!.address();
  ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  evidence.edge = await browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] });
  const newPage = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (error: Error) => evidence.pageErrors.push(error.message));
    return page;
  };
  async function capture(page: any, name: string, width: number) {
    await page.setViewportSize({ width, height: 1000 });
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    ok(layout.scrollWidth <= width, `${name}/${width} overflow`);
    evidence.layouts.push({ name, ...layout });
    await page.screenshot({ path: `${results}${task}-${name}-${width}.png`, fullPage: true });
  }
  async function get(path: string, user = 'teacher-010c') {
    const response = await fetch(api + apiPrefix + path, { headers: { 'X-Development-User': user } });
    directReads.push(path);
    ok(response.ok, `GET ${path}: ${response.status}`);
    return response.json();
  }
  const frozen = async (id: string) => {
    const [snapshot, deck, pack] = await Promise.all(['snapshot', 'deck', 'term-pack'].map(resource => get(`classrooms/${id}/${resource}`)));
    return { snapshot, deck, pack };
  };
  const oldBefore = await frozen(oldId);
  const sourceLessonBefore = await get(`lessons/${sourceLessonId}`);
  const oldLessonResources = async () => Promise.all(['quizzes', 'feedback'].map(resource => get(`classrooms/${oldId}/${resource}`)));
  const sourceResourcesBefore = crossLesson ? await oldLessonResources() : null;
  teacher = await newPage();
  teacher.on('request', (request: any) => {
    const { pathname: path, search } = new URL(request.url());
    if (!path.startsWith(apiPrefix)) return;
    if (request.method() === 'POST') posts.push({ path, headers: request.headers(), body: path.endsWith('/classrooms') ? request.postData() : '' });
    if (request.method() === 'GET') browserReads.push(path.startsWith(`${apiPrefix}terms/`) || path.endsWith('/ppt-pages') ? path + search : path);
  });
  await teacher.goto(`${origin}/?user=teacher-010c&classroom=${oldId}`);
  await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await prepare(teacher);
  const create = button(teacher, '创建未开课课堂'), initialPage = teacher.getByLabel('初始页', { exact: true });
  const confirmation = teacher.getByRole('checkbox', { name: withTerms ? '我确认冻结以上术语版本及初始页' : '我确认术语包为空' });
  const emptyPack = teacher.getByRole('checkbox', { name: '我确认术语包为空' });
  const upload = teacher.getByLabel('选择 PPTX 文件', { exact: true });
  const target = teacher.getByLabel('备课目标课次', { exact: true });
  const oldUrl = teacher.url();
  equal(await target.inputValue(), sourceLessonId);
  if (crossLesson) {
    await button(teacher, '新建课次').click();
    await teacher.getByLabel('课次标题', { exact: true }).fill('048H 备课课次 B');
    await teacher.getByLabel('预计分钟数', { exact: true }).fill('45');
    const newLesson = teacher.waitForResponse((response: any) => response.status() === 201 &&
      new URL(response.url()).pathname === `${apiPrefix}courses/${courseId}/lessons`);
    await button(teacher, '创建课次（不切换）').click();
    const lessonResponse = await newLesson;
    const created = await lessonResponse.json();
    equal(created.course_id, courseId);
    lessonId = created.id;
    ok(lessonId !== sourceLessonId);
    await teacher.getByText(/课次 v1 已持久化并通过当前 GET 核对/).waitFor();
    equal(await target.inputValue(), sourceLessonId);
    await upload.setInputFiles(local('../../server/spikes/pptx_import_050c/fixture.pptx'));
    const cancel = teacher.waitForEvent('dialog').then((dialog: any) => dialog.dismiss());
    await target.selectOption(lessonId);
    await cancel;
    equal(await target.inputValue(), sourceLessonId);
    ok(await button(teacher, '上传并创建解析任务').isEnabled());
    const accept = teacher.waitForEvent('dialog').then((dialog: any) => dialog.accept());
    await target.selectOption(lessonId);
    await accept;
    await teacher.getByTestId('preparation-lesson').filter({ hasText: lessonId }).waitFor();
    equal(await target.inputValue(), lessonId);
    equal(await upload.inputValue(), '');
    ok(await button(teacher, '上传并创建解析任务').isDisabled());
    equal(teacher.url(), oldUrl);
    equal(await teacher.getByTestId('snapshot-lesson-id').innerText(), sourceLessonId);
    evidence.switch = { created, createLessonPath: new URL(lessonResponse.url()).pathname,
      createLessonCas: lessonResponse.request().headers()['if-match'], verifiedTarget: `${apiPrefix}lessons/${lessonId}`,
      defaultTarget: sourceLessonId, oldUrl, cancelledSwitchKeptFile: true, confirmedSwitchClearedFile: true };
    await capture(teacher, 'D-target-B', 1280);
    await capture(teacher, 'D-target-B', 390);
  }
  const uploadPath = `${apiPrefix}lessons/${lessonId}/ppt-imports`;
  const createPath = `${apiPrefix}lessons/${lessonId}/classrooms`;
  ok(await create.isDisabled());
  await upload.setInputFiles(local('../../server/spikes/pptx_import_050c/fixture.pptx'));
  if (crossLesson) await teacher.route(`**${apiPrefix}ppt-imports/*`, (route: any) => route.fulfill({
    status: 503, json: { error: { code: 'INJECTED_TASK_GET', message: '048H task read failure', request_id: task, details: {} } },
  }), { times: 1 });
  const uploadStart = browserReads.length;
  const accepted = teacher.waitForResponse((response: any) => new URL(response.url()).pathname === uploadPath && response.status() === 202);
  await button(teacher, '上传并创建解析任务').click();
  const uploadResponse = await accepted;
  const queued = await uploadResponse.json();
  equal(queued.status, 'queued');
  equal(queued.lesson_id, lessonId);
  ok(await create.isDisabled());
  if (crossLesson) {
    equal(uploadResponse.request().headers()['if-match'], '"1"');
    await teacher.getByText(/INJECTED_TASK_GET/).waitFor();
    ok(await target.isDisabled());
    await button(teacher, '课程术语').click();
    await button(teacher, 'C 授课').click();
    await prepare(teacher);
    await button(teacher, '课件与课堂').click();
    equal(await target.inputValue(), lessonId);
    ok(await target.isDisabled());
    await capture(teacher, 'D-upload-read-locked', 390);
  }
  evidence.worker = await demoCommand('worker_once');
  equal(evidence.worker.worker_exit, 0);
  if (crossLesson) await button(teacher, '重试任务与课件读取（仅 GET）').click();
  await teacher.getByTestId('pptx-verified-preview').waitFor();
  const ready = await get(`ppt-imports/${queued.id}`);
  equal(ready.status, 'ready');
  equal(ready.ppt_page_ids.length, 2);
  if (crossLesson) {
    ok(await target.isEnabled());
    const file = await get(`files/${ready.file_id}`);
    equal(ready.lesson_id, lessonId);
    equal(file.lesson_id, lessonId);
    const reads = browserReads.slice(uploadStart).filter(path => /\/(lessons|ppt-imports|files)\//.test(path));
    equal(reads[0], `${apiPrefix}lessons/${lessonId}`);
    equal(reads.filter(path => path === `${apiPrefix}ppt-imports/${queued.id}`).length, 2);
    ok(reads.some(path => path.startsWith(`${apiPrefix}lessons/${lessonId}/ppt-pages?`)));
    equal(posts.filter(post => post.path === uploadPath).length, 1);
    evidence.upload = { path: uploadPath, status: uploadResponse.status(), cas: uploadResponse.request().headers()['if-match'],
      queued, ready, file, reads, readRetryExtraPosts: 0, readLockAcrossNavigation: true };
  }
  let chosen: any, latest: any;
  const chosenName = `${task} 缓慢重复`, pendingName = `${task} 待审核术语`;
  const explanation = `${task} 以较慢节奏再次示范动作`, newerExplanation = `${task} 当前版本的新解释`;
  if (withTerms) {
    const imported = await get(`lessons/${lessonId}/ppt-pages?deck_id=${ready.deck_id}&deck_version=${ready.deck_version}&limit=100`);
    deepStrictEqual(imported.items.map((page: any) => page.id), ready.ppt_page_ids);
    ok(imported.items.every((page: any) => page.lesson_id === lessonId && page.source_file_id === ready.file_id));
    const second = imported.items[1], region = second.regions.find((region: any) => region.text.includes('缓慢重复'));
    ok(region);
    await button(teacher, '课程术语').click();
    await teacher.getByText('课程当前术语 · 1 项', { exact: true }).waitFor();
    async function saveImportedTerm(name: string) {
      await button(teacher, '新建术语').click();
      const target = teacher.getByTestId('term-source-target');
      const value = await target.locator('option').filter({ hasText: '本次导入课件' }).getAttribute('value');
      ok(value);
      await target.selectOption(value);
      await teacher.getByLabel('术语名称', { exact: true }).fill(name);
      await teacher.getByLabel('专业解释', { exact: true }).fill(explanation);
      await button(teacher, '新增本次导入课件来源').click();
      await teacher.getByLabel('来源页与区块 1', { exact: true }).selectOption(`${second.id}\0${region.id}`);
      await teacher.getByLabel('原文引文 1', { exact: true }).fill('缓慢重复');
      const created = teacher.waitForResponse((response: any) => response.status() === 201 &&
        new URL(response.url()).pathname === `${apiPrefix}courses/${courseId}/terms`);
      await button(teacher, '保存术语新版本').click();
      await teacher.getByText(/术语 v1 已持久化并通过指定版本 GET 核对/).waitFor();
      const { id: termId } = await (await created).json();
      ok(termId);
      const v1 = await get(`terms/${termId}?version=1`);
      equal(v1.inclusion, 'candidate'); equal(v1.explanation_review, 'pending');
      await teacher.getByLabel('收录状态', { exact: true }).selectOption('included');
      await button(teacher, '保存术语新版本').click();
      await teacher.getByText(/术语 v2 已持久化并通过指定版本 GET 核对/).waitFor();
      const v2 = await get(`terms/${termId}?version=2`);
      equal(v2.inclusion, 'included'); equal(v2.explanation_review, 'pending');
      deepStrictEqual(v2.sources, [{ ppt_page_id: second.id, deck_version: ready.deck_version, region_id: region.id, quote: '缓慢重复' }]);
      return { v1, v2 };
    }
    const confirmedTerm = await saveImportedTerm(chosenName);
    await button(teacher, `确认专业解释 ${confirmedTerm.v2.id}`).click();
    await teacher.getByText(/术语 v3 的专业解释审核已持久化并核对/).waitFor();
    chosen = await get(`terms/${confirmedTerm.v2.id}?version=3`);
    equal(chosen.inclusion, 'included'); equal(chosen.explanation_review, 'confirmed');
    deepStrictEqual(chosen.sources, confirmedTerm.v2.sources);
    const pending = await saveImportedTerm(pendingName);
    await button(teacher, '课件与课堂').click();
    ok(await emptyPack.count() === 1);
    const listRoute = `**${apiPrefix}courses/${courseId}/terms?*`;
    await teacher.route(listRoute, (route: any) => route.fulfill({
      status: 503, json: { error: { code: 'INJECTED_TERM_LIST_GET', message: '048G list read failure', request_id: task, details: {} } },
    }), { times: 1 });
    const writesBeforeList = posts.length;
    await button(teacher, '读取课程术语（仅 GET）').click();
    await teacher.getByText(/INJECTED_TERM_LIST_GET/).waitFor();
    await button(teacher, '重试读取课程术语（仅 GET）').click();
    const selectTerm = teacher.getByRole('checkbox', { name: `${chosenName} · v3`, exact: true });
    await selectTerm.waitFor();
    ok(!await selectTerm.isChecked() && await selectTerm.isEnabled());
    ok(await teacher.getByRole('checkbox', { name: /待审核术语.*不可选.*专业解释待审核/ }).isDisabled());
    ok(await teacher.getByRole('checkbox', { name: /Fictional term.*不可选.*来源与本次课件/ }).isDisabled());
    equal(posts.length, writesBeforeList);
    await selectTerm.check();
    evidence.terms = { ...confirmedTerm, v3: chosen, pending, oldTerm: await get(`terms/${ids.term}?version=1`),
      optionChecks: { defaultUnchecked: true, pendingDisabled: true, oldSourceDisabled: true, listFailure: 503, listRetryExtraPosts: 0 } };
  }
  await initialPage.selectOption(ready.ppt_page_ids[1]);
  ok(await create.isDisabled());
  await confirmation.check();
  await capture(teacher, 'D-confirm', 1280);
  if (withTerms) await capture(teacher, 'D-confirm', 390);
  const lessonBefore = await get(`lessons/${lessonId}`);
  const roomsBefore = (await demoCommand('classroom_ids', lessonId)).classroom_ids;
  const baselineRooms = crossLesson ? [] : [oldId];
  deepStrictEqual(roomsBefore, baselineRooms);

  let receipt: any, firstStatus = 0, createAttempts = 0, injectedReads = 0;
  const deckStatuses: number[] = [];
  await teacher.route('**/api/classroom/v1/classrooms/*/deck', async (route: any) => {
    if (receipt && new URL(route.request().url()).pathname === `${apiPrefix}classrooms/${receipt.id}/deck` && !injectedReads) {
      injectedReads++;
      await route.fulfill({ status: 503, json: { error: { code: 'INJECTED_DECK_GET', message: `${task} read failure`, request_id: task, details: {} } } });
    } else await route.continue();
  });
  await teacher.route(`**${createPath}`, async (route: any) => {
    createAttempts++;
    if (createAttempts !== 1) { await route.continue(); return; }
    const response = await route.fetch();
    firstStatus = response.status();
    if (firstStatus === 201) receipt = await response.json();
    await route.abort('internetdisconnected');
  });
  teacher.on('response', (response: any) => {
    if (receipt && new URL(response.url()).pathname === `${apiPrefix}classrooms/${receipt.id}/deck`) deckStatuses.push(response.status());
  });
  const readsBeforeCreate = browserReads.length;
  await create.click();
  await teacher.getByText(/创建结果未知/).waitFor();
  equal(firstStatus, 201);
  ok(receipt.id && receipt.id !== oldId);
  const roomsAfterFirst = (await demoCommand('classroom_ids', lessonId)).classroom_ids;
  deepStrictEqual(roomsAfterFirst, [...baselineRooms, receipt.id].sort());
  if (crossLesson) ok(await target.isDisabled());
  await button(teacher, '课程术语').click();
  if (withTerms) {
    await button(teacher, `编辑当前术语 ${chosen.id}`).click();
    await teacher.getByLabel('专业解释', { exact: true }).fill(newerExplanation);
    await button(teacher, '保存术语新版本').click();
    await teacher.getByText(/术语 v4 已持久化并通过指定版本 GET 核对/).waitFor();
    await button(teacher, `确认专业解释 ${chosen.id}`).click();
    await teacher.getByText(/术语 v5 的专业解释审核已持久化并核对/).waitFor();
    latest = await get(`terms/${chosen.id}`);
    equal(latest.version, 5); equal(latest.explanation_review, 'confirmed');
    equal(latest.explanation, newerExplanation);
    evidence.terms.latestBeforeReplay = latest;
  }
  await button(teacher, 'C 授课').click();
  await prepare(teacher);
  await button(teacher, '课件与课堂').click();
  const replay = button(teacher, '使用原请求与幂等键重试创建');
  await replay.waitFor();
  ok(await create.isDisabled() && await initialPage.isDisabled() && await confirmation.isDisabled() && await upload.isDisabled());
  if (crossLesson) { ok(await target.isDisabled()); equal(await target.inputValue(), lessonId); }
  equal(await initialPage.inputValue(), ready.ppt_page_ids[1]);
  ok(await confirmation.isChecked());
  await capture(teacher, 'D-unknown-after-navigation', 390);
  const replayResponse = teacher.waitForResponse((response: any) => new URL(response.url()).pathname === createPath && response.status() === 201);
  await replay.click();
  const replayed = await replayResponse;
  equal(replayed.headers()['idempotency-replayed'], 'true');
  deepStrictEqual(await replayed.json(), receipt);
  await teacher.getByText(/INJECTED_DECK_GET/).waitFor();
  equal(await teacher.getByTestId('created-classroom-id').innerText(), receipt.id);
  ok(await create.isDisabled());
  if (crossLesson) ok(await target.isDisabled());
  equal(await replay.count(), 0);
  equal(await teacher.getByRole('link', { name: '进入新课堂' }).count(), 0);
  await capture(teacher, 'D-known-uuid-read-failure', 1280);
  const postsBeforeVerification = posts.length;
  await button(teacher, '重试新课堂核对（仅 GET）').click();
  await teacher.getByText(/创建成功 · 未开课/).waitFor();
  if (withTerms) await teacher.getByRole('list', { name: '已冻结术语版本' }).getByText(`${chosenName} · ${chosen.id} · v3`, { exact: true }).waitFor();
  equal(posts.length, postsBeforeVerification);
  equal(await teacher.getByLabel('真实课堂 UUID').inputValue(), oldId);
  equal(teacher.url(), oldUrl);
  if (crossLesson) {
    equal(receipt.lesson_id, lessonId);
    ok(await target.isEnabled());
    equal(await teacher.getByTestId('snapshot-lesson-id').innerText(), sourceLessonId);
    deepStrictEqual(await get(`lessons/${sourceLessonId}`), sourceLessonBefore);
    deepStrictEqual((await demoCommand('classroom_ids', sourceLessonId)).classroom_ids, [oldId]);
  }
  const createPosts = posts.filter(item => item.path === createPath);
  equal(createPosts.length, 2);
  equal(createAttempts, 2);
  equal(createPosts[0].body, createPosts[1].body);
  for (const header of ['if-match', 'idempotency-key', 'x-development-user', 'x-csrf-token', 'content-type']) {
    ok(createPosts[0].headers[header]);
    equal(createPosts[0].headers[header], createPosts[1].headers[header]);
  }
  equal(createPosts[0].headers['if-match'], `"${lessonBefore.version}"`);
  const body = JSON.parse(createPosts[0].body);
  const refs = withTerms ? [{ term_id: chosen.id, term_version: chosen.version }] : [];
  deepStrictEqual(body, { teacher_id: 'teacher-010c', ppt_page_id: ready.ppt_page_ids[1], deck_id: ready.deck_id, deck_version: ready.deck_version, term_refs: refs });
  const creationReads = browserReads.slice(readsBeforeCreate).filter(path => path === `${apiPrefix}lessons/${lessonId}` || path.startsWith(`${apiPrefix}classrooms/${receipt.id}/`));
  equal(creationReads.filter(path => path === `${apiPrefix}lessons/${lessonId}`).length, 1);
  for (const resource of ['snapshot', 'deck', 'term-pack']) {
    equal(creationReads.filter(path => path.endsWith(`/${receipt.id}/${resource}`)).length, 2);
  }
  deepStrictEqual(deckStatuses, [503, 200]);
  const exactTermReads = withTerms ? browserReads.slice(readsBeforeCreate).filter(path => path === `${apiPrefix}terms/${chosen.id}?version=3`) : [];
  if (withTerms) equal(exactTermReads.length, 1);
  const lessonAfter = await get(`lessons/${lessonId}`);
  equal(lessonAfter.version, lessonBefore.version + 1);
  const roomsAfterReplay = (await demoCommand('classroom_ids', lessonId)).classroom_ids;
  deepStrictEqual(roomsAfterReplay, roomsAfterFirst);
  evidence.creation = { firstStatus, replayStatus: replayed.status(), replayHeader: 'true', posts: createPosts.length,
    sameRequest: true, ifMatch: createPosts[0].headers['if-match'], idempotencyKey: createPosts[0].headers['idempotency-key'],
    body, receipt, lessonBefore: lessonBefore.version, lessonAfter: lessonAfter.version, creationReads, injectedReads, deckStatuses: [...deckStatuses],
    roomsBefore, roomsAfterFirst, roomsAfterReplay, exactTermReads, readRetryExtraPosts: posts.length - postsBeforeVerification };
  await capture(teacher, 'D-success', 1280);
  await capture(teacher, 'D-success', 390);

  await button(teacher, '复制课堂 UUID').click();
  await teacher.getByText('已复制课堂 UUID', { exact: true }).waitFor();
  equal(await teacher.evaluate(() => navigator.clipboard.readText()), receipt.id);
  await button(teacher, '复制学生连接链接').click();
  await teacher.getByText('已复制学生连接链接', { exact: true }).waitFor();
  const studentLink = await teacher.evaluate(() => navigator.clipboard.readText());
  equal(new URL(studentLink).searchParams.get('user'), 'student-010c');
  equal(new URL(studentLink).searchParams.get('classroom'), receipt.id);
  const student = await newPage();
  await student.goto(studentLink);
  await student.getByText(chinesePage, { exact: true }).waitFor();
  if (withTerms) {
    await student.getByRole('button', { name: /缓慢重复.*解释已确认/ }).click();
    const card = student.getByRole('dialog', { name: '术语解释' });
    await card.getByText(explanation, { exact: true }).waitFor();
    equal(await card.getByText(newerExplanation, { exact: true }).count(), 0);
    await card.getByText(/专业解释已确认/).waitFor();
    await capture(student, 'A-frozen-explanation', 1280);
  }
  await teacher.getByRole('link', { name: '进入新课堂' }).click();
  await teacher.getByText(chinesePage, { exact: true }).waitFor();
  ok(await button(teacher, '开始课堂').isEnabled());
  equal(await teacher.getByLabel('真实课堂 UUID').inputValue(), receipt.id);
  await capture(teacher, 'C-new', 1280);
  await capture(student, 'A-new', 390);
  const created = await frozen(receipt.id);
  const studentSnapshot = await get(`classrooms/${receipt.id}/snapshot`, 'student-010c');
  equal(studentSnapshot.current_ppt_page_id, body.ppt_page_id);
  equal(created.snapshot.status, 'not_started');
  equal(created.snapshot.version, 0);
  equal(created.snapshot.last_seq, 0);
  equal(created.snapshot.current_ppt_page_id, body.ppt_page_id);
  equal(created.snapshot.term_pack_id, created.pack.id);
  equal(created.snapshot.lesson_id, lessonId);
  equal(studentSnapshot.lesson_id, lessonId);
  equal(created.pack.lesson_id, lessonId);
  deepStrictEqual(created.deck.items.map((page: any) => page.id), ready.ppt_page_ids);
  const entries = withTerms ? [{ ...refs[0], explanation: chosen.explanation, explanation_review: chosen.explanation_review,
    sign_resource: chosen.sign_resource, sources: chosen.sources }] : [];
  deepStrictEqual(created.pack.entries, entries);
  deepStrictEqual(created.snapshot.term_usage, refs.map(ref => ({ term_id: ref.term_id, state: 'unseen' })));
  await teacher.getByLabel('真实课堂 UUID').fill(oldId);
  await button(teacher, '连接课堂').click();
  await teacher.getByText(/Fictional source 1/).first().waitFor();
  const oldAfter = await frozen(oldId);
  // server_time is the timestamp of each GET. Compare every persisted snapshot field.
  const { server_time: beforeReadTime, ...before } = oldBefore.snapshot;
  const { server_time: afterReadTime, ...after } = oldAfter.snapshot;
  deepStrictEqual(after, before);
  deepStrictEqual(oldAfter.deck, oldBefore.deck);
  deepStrictEqual(oldAfter.pack, oldBefore.pack);
  if (crossLesson) {
    deepStrictEqual(await oldLessonResources(), sourceResourcesBefore);
    evidence.sourceLesson = { before: sourceLessonBefore, after: await get(`lessons/${sourceLessonId}`),
      quizzesAndFeedbackEqual: true, classrooms: [oldId] };
  }
  if (!withTerms) deepStrictEqual(posts.map(post => post.path), [uploadPath, createPath, createPath]);
  evidence.frozen = { oldBefore, oldAfter, beforeReadTime, afterReadTime, oldPersistedFieldsEqual: true, created, studentSnapshot };
  evidence.navigation = { teacherEntered: true, studentLink, clipboardUuid: receipt.id, sourceReopened: true,
    ...(withTerms ? { studentExplanation: explanation, studentSawConfirmed: true } : {}) };

  mock = await startHarness();
  const mockPage = await newPage();
  await mockPage.goto(`${mock.origin}/?user=teacher-demo&classroom=class-demo`);
  await mockPage.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await prepare(mockPage);
  await mockPage.getByTestId('pptx-readonly').waitFor();
  ok(await button(mockPage, '创建未开课课堂').isDisabled());
  ok(await mockPage.getByLabel('初始页', { exact: true }).isDisabled());
  ok(await button(mockPage, '读取课程术语（仅 GET）').isDisabled());
  ok(await mockPage.getByLabel('备课目标课次', { exact: true }).isDisabled());
  await capture(mockPage, 'Mock-readonly', 1280);
  await capture(mockPage, 'Mock-readonly', 390);
  deepStrictEqual(evidence.pageErrors, []);
  evidence.passed = true;
} catch (error) {
  evidence.failure = (error as Error).message;
  await teacher?.screenshot({ path: `${results}${task}-failure.png`, fullPage: true, timeout: 5000 }).catch(() => {});
  throw error;
} finally {
  if (child.exitCode === null) child.stdin.end(JSON.stringify({ command: 'close' }) + '\n');
  try {
    await Promise.all([browser?.close(), vite?.close(), mock?.close()]);
    const [exitCode] = await exit;
    const cleanup = await nextDemoMessage();
    evidence.cleanup = { exitCode, ...cleanup };
    ok(exitCode === 0 && cleanup.api_stopped && cleanup.pg_stopped && cleanup.data_retained === false, 'Demo cleanup was not confirmed');
  } finally {
    evidence.httpCounts = { posts: posts.map(post => post.path), browserGets: browserReads.length, directGets: directReads.length };
    await writeFile(`${results}classroom-create-${task}-browser-evidence.json`, JSON.stringify(evidence, null, 2));
    await writeFile(`${results}classroom-create-${task}-browser-cleanup.json`, JSON.stringify(evidence.cleanup, null, 2));
    console.log(JSON.stringify({ passed: evidence.passed, creation: evidence.creation, layouts: evidence.layouts, cleanup: evidence.cleanup }));
  }
}

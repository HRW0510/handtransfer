// 048C real Edge + owned 045 PostgreSQL/API: course rename and lesson lifecycle.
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
  static async start() { const child = spawn(python, ['-B', helperPath], { cwd: webRoot, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }), demo = new OwnedDemo(child), ids = await demo.next(); ensure(ids.root_url && ids.classroom && ids.course && ids.lesson, 'Demo startup failed'); return { demo, ids }; }
  async close() {
    if (this.child.exitCode === null && this.child.signalCode === null) { const exited = once(this.child, 'exit'); this.child.stdin.end(JSON.stringify({ command: 'close' }) + '\n'); await exited; }
    const result = await this.next(5000); ensure(this.child.exitCode === 0 && result.api_stopped && result.pg_stopped && result.data_retained === false, 'Demo cleanup was not confirmed'); return result;
  }
}
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
let owned: Awaited<ReturnType<typeof OwnedDemo.start>> | undefined, vite: ViteDevServer | undefined, mock: Awaited<ReturnType<typeof startHarness>> | undefined, browser: any, teacherPage: any;
const errors: string[] = [], checks: string[] = [], layouts: unknown[] = [];
const evidencePath = `${webRoot}/test-results/course-lesson-editor-048C-browser-evidence.json`;
const evidence: any = { date: '2026-11-05', task: '048CR', baseTask: '048C', errors, checks, layouts, cleanup: 'pending' };
try {
  await mkdir(`${webRoot}/test-results`, { recursive: true });
  owned = await OwnedDemo.start();
  const api = owned.ids.root_url, classroom = owned.ids.classroom, courseId = owned.ids.course, teachingLessonId = owned.ids.lesson;
  vite = await createServer({ configFile: false, root: webRoot, envDir: false, define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') }, server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) } });
  await vite.listen(); const address = vite.httpServer!.address(); ensure(address && typeof address !== 'string', 'Missing Vite port');
  const origin = `http://127.0.0.1:${address.port}`;
  Object.assign(evidence, { api, classroom, origin, pgPort: owned.ids.pg_port, ownedCluster: owned.ids.owned_cluster });
  browser = await chromium.launch({ channel: 'msedge', headless: true }); evidence.browser = await browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const teacher = await context.newPage(); teacherPage = teacher; teacher.setDefaultTimeout(30000); teacher.on('pageerror', (error: Error) => errors.push(error.message));
  const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
  const headers = { 'X-Development-User': 'teacher-010c' };
  const get = async (path: string) => { const response = await fetch(`${api}/api/classroom/v1/${path}`, { headers }); ensure(response.ok, `GET ${path}: ${response.status}`); return response.json(); };
  const patchCourse = async (title: string, version: number) => {
    const response = await fetch(`${api}/api/classroom/v1/courses/${courseId}`, { method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json', 'X-CSRF-Token': 'development-placeholder', 'If-Match': `"${version}"`, 'Idempotency-Key': crypto.randomUUID() }, body: JSON.stringify({ title }) });
    const body = await response.json(); ensure(response.ok, `External course PATCH ${response.status}: ${JSON.stringify(body)}`); return body;
  };
  const classroomEvidence = async () => {
    const [snapshot, deck, pack] = await Promise.all([get(`classrooms/${classroom}/snapshot`), get(`classrooms/${classroom}/deck`), get(`classrooms/${classroom}/term-pack`)]);
    return { classroom_id: snapshot.classroom_id, course_id: snapshot.course_id, lesson_id: snapshot.lesson_id, status: snapshot.status, version: snapshot.version, deck_id: snapshot.deck_id, deck_version: snapshot.deck_version, term_pack_id: snapshot.term_pack_id, deck, pack };
  };
  async function capture(page: any, name: string, width: number) {
    await page.setViewportSize({ width, height: 1000 }); await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth })); ensure(layout.scrollWidth <= width, `${name}/${width} overflow`);
    layouts.push({ name, ...layout }); await page.screenshot({ path: `${webRoot}/test-results/048C-${name}-${width}.png`, fullPage: true });
  }
  await teacher.goto(`${origin}/?user=teacher-010c&classroom=${encodeURIComponent(classroom)}`);
  await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await button(teacher, 'D 准备与修订').click();
  await teacher.getByText('课程课次 · 1 项 · 分页读取完成', { exact: true }).waitFor();
  const originalClassroom = await classroomEvidence();
  ensure(originalClassroom.lesson_id === teachingLessonId && originalClassroom.course_id === courseId, 'Unexpected initial classroom binding');
  evidence.initial = { course: await get(`courses/${courseId}`), teachingLesson: await get(`lessons/${teachingLessonId}`), classroom: originalClassroom };
  const initialTeachingVersion = evidence.initial.teachingLesson.version;

  await button(teacher, '修改课程名称').click(); await teacher.getByLabel('课程名称', { exact: true }).fill('048C 持久化课程');
  const renameRequestPromise = teacher.waitForRequest((request: any) => request.method() === 'PATCH' && request.url().endsWith(`/courses/${courseId}`));
  await button(teacher, '保存课程名称').click(); await teacher.getByText(/课程 v2 已持久化并通过当前 GET 核对/).waitFor();
  const renameRequest = await renameRequestPromise;
  ensure(JSON.stringify(JSON.parse(renameRequest.postData())) === JSON.stringify({ title: '048C 持久化课程' }) && renameRequest.headers()['if-match'] === '"1"', 'Course rename body/CAS mismatch');
  ensure((await get(`courses/${courseId}`)).title === '048C 持久化课程', 'Course title was not persisted');
  ensure(JSON.stringify(await classroomEvidence()) === JSON.stringify(originalClassroom), 'Course rename changed classroom/deck/pack');
  evidence.courseRename = { version: 2, body: JSON.parse(renameRequest.postData()), ifMatch: renameRequest.headers()['if-match'], classroomUnchanged: true };
  checks.push('course rename loaded-baseline PATCH If-Match 1 → current GET v2; classroom/deck/pack unchanged');

  // 048CR: the page holds a v2 draft while a second real request advances the course to v3.
  // Saving must use the old v2 CAS, receive a real 409, and leave the other window's title intact.
  await button(teacher, '修改课程名称').click(); await teacher.getByLabel('课程名称', { exact: true }).fill('048CR 本窗口旧草稿');
  const otherWindowCourse = await patchCourse('048CR 另一窗口已改名', 2);
  ensure(otherWindowCourse.version === 3 && otherWindowCourse.title === '048CR 另一窗口已改名', 'External rename did not advance v2→v3');
  const staleResponsePromise = teacher.waitForResponse((response: any) => response.request().method() === 'PATCH' && response.url().endsWith(`/courses/${courseId}`));
  await button(teacher, '保存课程名称').click(); const staleResponse = await staleResponsePromise;
  ensure(staleResponse.status() === 409 && staleResponse.request().headers()['if-match'] === '"2"', `Stale draft did not use v2 CAS/409: ${staleResponse.status()} ${staleResponse.request().headers()['if-match']}`);
  await teacher.getByText(/保存冲突（409）.*已读取最新课程 v3/).waitFor();
  ensure(await teacher.getByLabel('课程名称', { exact: true }).inputValue() === '048CR 本窗口旧草稿', 'Conflict did not retain old draft');
  await teacher.getByText(/草稿与当前编辑基线一致|有未保存修改/).waitFor();
  await teacher.getByText(/实际 CAS 基线 v2/).waitFor();
  const independentAfterConflict = await get(`courses/${courseId}`);
  ensure(independentAfterConflict.version === 3 && independentAfterConflict.title === '048CR 另一窗口已改名', 'Stale draft overwrote other window');
  await capture(teacher, 'D-course-concurrent-conflict', 1280); await capture(teacher, 'D-course-concurrent-conflict', 390);

  teacher.once('dialog', (dialog: any) => dialog.accept());
  await button(teacher, '修改课程名称').click(); await teacher.getByText(/已读取当前课程 v3/).waitFor();
  ensure(await teacher.getByLabel('课程名称', { exact: true }).inputValue() === '048CR 另一窗口已改名', 'Explicit reload did not use latest title');
  await teacher.getByLabel('课程名称', { exact: true }).fill('048CR 重载后保存');
  const reloadedSavePromise = teacher.waitForResponse((response: any) => response.request().method() === 'PATCH' && response.url().endsWith(`/courses/${courseId}`));
  await button(teacher, '保存课程名称').click(); const reloadedSave = await reloadedSavePromise;
  ensure(reloadedSave.status() === 200 && reloadedSave.request().headers()['if-match'] === '"3"', 'Explicitly reloaded edit did not use v3 CAS');
  await teacher.getByText(/课程 v4 已持久化并通过当前 GET 核对/).waitFor();
  const finalCourse = await get(`courses/${courseId}`);
  ensure(finalCourse.version === 4 && finalCourse.title === '048CR 重载后保存', 'Reloaded rename did not persist v4');
  ensure(JSON.stringify(await classroomEvidence()) === JSON.stringify(originalClassroom), 'Concurrent rename changed classroom/deck/pack');
  evidence.courseConcurrency = { draftVersion: 2, oldDraft: '048CR 本窗口旧草稿', otherWindow: otherWindowCourse, staleRequestIfMatch: staleResponse.request().headers()['if-match'], staleStatus: staleResponse.status(), latestAfterConflict: independentAfterConflict, explicitReloadVersion: 3, reloadedRequestIfMatch: reloadedSave.request().headers()['if-match'], reloadedStatus: reloadedSave.status(), finalCourse, classroomUnchanged: true };
  checks.push('048CR real concurrent rename: v2 draft + external v3 → stale If-Match 2 gets real 409; old draft/base and other title retained → explicit reload v3 → save v4 succeeds');

  await button(teacher, `编辑课次 ${teachingLessonId}`).click(); await teacher.getByLabel('课次标题', { exact: true }).fill('048C 当前授课课次'); await teacher.getByLabel('预计分钟数', { exact: true }).fill('40');
  await button(teacher, '保存课次新版本').click(); await teacher.getByText(new RegExp(`课次 v${initialTeachingVersion + 1} 已持久化并通过当前 GET 核对`)).waitFor();
  const teachingAfter = await get(`lessons/${teachingLessonId}`);
  ensure(teachingAfter.version === initialTeachingVersion + 1 && teachingAfter.title === '048C 当前授课课次' && teachingAfter.planned_minutes === 40, 'Teaching lesson edit mismatch');
  ensure(JSON.stringify(await classroomEvidence()) === JSON.stringify(originalClassroom), 'Teaching lesson edit changed classroom binding');
  evidence.teachingEdit = teachingAfter; checks.push(`teaching lesson v${initialTeachingVersion}→v${teachingAfter.version} title/minutes persisted; snapshot lesson ID and frozen resources unchanged`);

  // The first real create commits and returns 201, but its response is withheld. Replay uses the
  // same request; the first post-write current GET then fails once, forcing a read-only retry.
  const courseVersionBeforeCreate = (await get(`courses/${courseId}`)).version;
  await button(teacher, '新建课次').click(); await teacher.getByLabel('课次标题', { exact: true }).fill('048C 另一课次'); await teacher.getByLabel('预计分钟数', { exact: true }).fill('50');
  let createAttempts = 0, currentGetAttempts = 0, dropped: any;
  const createPath = `/courses/${courseId}/lessons`;
  await teacher.route(`**/api/classroom/v1${createPath}`, async (route: any) => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    createAttempts++;
    if (createAttempts === 1) {
      const response = await route.fetch(); ensure(response.status() === 201, `Committed create ${response.status()}`);
      dropped = { response: await response.json(), request: { body: route.request().postData(), headers: route.request().headers() } };
      await route.abort('internetdisconnected');
    } else await route.continue();
  });
  await button(teacher, '创建课次（不切换）').click(); await teacher.getByText(/网络失败，写入结果未知/).waitFor();
  ensure(dropped.response.version === 1 && dropped.response.course_id === courseId, 'Original create did not commit expected lesson');
  const createdId = dropped.response.id as string;
  ensure(await button(teacher, '新建课次').isDisabled() && await button(teacher, '修改课程名称').isDisabled() && await button(teacher, `编辑课次 ${teachingLessonId}`).isDisabled(), 'Unknown create did not lock other writes');
  await teacher.route(`**/api/classroom/v1/lessons/${createdId}`, async (route: any) => {
    if (route.request().method() !== 'GET') { await route.continue(); return; }
    currentGetAttempts++;
    if (currentGetAttempts === 1) await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'INJECTED_LESSON_VERIFICATION_FAILURE', message: '048C lesson current GET 503', request_id: '048C-lesson', details: {} } }) });
    else await route.continue();
  });
  const replayPromise = teacher.waitForResponse((response: any) => response.request().method() === 'POST' && response.url().endsWith(createPath));
  await button(teacher, '使用原课程课次请求重试').click(); const replay = await replayPromise; const replayRequest = replay.request();
  ensure(replay.headers()['idempotency-replayed'] === 'true' && replayRequest.postData() === dropped.request.body && replayRequest.headers()['if-match'] === dropped.request.headers['if-match'] && replayRequest.headers()['idempotency-key'] === dropped.request.headers['idempotency-key'], 'Create replay changed original request');
  await teacher.getByText(/写入已返回，核对未完成.*048C lesson current GET 503/).waitFor();
  ensure(await button(teacher, '重试课程课次核对').isEnabled() && await button(teacher, '新建课次').isDisabled(), 'Read-only recovery unavailable or writes unlocked');
  await capture(teacher, 'D-create-verification-failure', 1280); await capture(teacher, 'D-create-verification-failure', 390);
  const writesBeforeRecovery = createAttempts;
  await button(teacher, '重试课程课次核对').click(); await teacher.getByText(/课次 v1 已持久化并通过当前 GET 核对/).waitFor();
  ensure(createAttempts === 2 && writesBeforeRecovery === 2 && currentGetAttempts === 2, 'Create recovery request counts mismatch');
  const createdRows = teacher.getByTestId('course-lesson').filter({ hasText: createdId }); ensure(await createdRows.count() === 1, 'Recovery created duplicate lesson rows');
  const created = await get(`lessons/${createdId}`), parentAfterCreate = await get(`courses/${courseId}`);
  ensure(created.title === '048C 另一课次' && created.planned_minutes === 50 && parentAfterCreate.version === courseVersionBeforeCreate + 1, 'Created lesson/parent version mismatch');
  ensure(await teacher.getByTestId('snapshot-lesson-id').innerText() === teachingLessonId, 'Create switched teaching lesson');
  ensure(JSON.stringify(await classroomEvidence()) === JSON.stringify(originalClassroom), 'Create/recovery changed classroom/deck/pack');
  evidence.createRecovery = { id: createdId, committedStatus: 201, responseWithheld: true, createAttempts, currentGetAttempts, originalRequest: dropped.request, replayRequest: { body: replayRequest.postData(), headers: replayRequest.headers() }, idempotencyReplayed: true, sameBody: true, sameIfMatch: true, sameIdempotencyKey: true, readOnlyRecoveryExtraWrites: 0, parentVersion: parentAfterCreate.version, lessonRows: 1, classroomUnchanged: true };
  checks.push('committed POST response loss → identical same-key replay → current GET 503 → GET/list/course-only recovery; two POSTs/two current GETs, exactly one lesson and parent +1');
  await teacher.unroute(`**/api/classroom/v1${createPath}`); await teacher.unroute(`**/api/classroom/v1/lessons/${createdId}`);

  await button(teacher, `编辑课次 ${createdId}`).click(); await teacher.getByLabel('课次标题', { exact: true }).fill('048C 另一课次已编辑'); await teacher.getByLabel('预计分钟数', { exact: true }).fill('70');
  await button(teacher, '保存课次新版本').click(); await teacher.getByText(/课次 v2 已持久化并通过当前 GET 核对/).waitFor();
  const otherAfter = await get(`lessons/${createdId}`), teachingAfterOther = await get(`lessons/${teachingLessonId}`);
  ensure(otherAfter.version === 2 && otherAfter.title === '048C 另一课次已编辑' && otherAfter.planned_minutes === 70, 'Other lesson edit did not persist');
  ensure(JSON.stringify(teachingAfterOther) === JSON.stringify(teachingAfter), 'Editing another lesson changed the teaching lesson');
  ensure(await teacher.getByTestId('snapshot-lesson-id').innerText() === teachingLessonId, 'Other lesson edit switched teaching lesson');
  evidence.otherLessonEdit = { target: otherAfter, teachingLessonUnchanged: true, teachingLesson: teachingAfterOther };
  checks.push('edit the other lesson v1→v2 refreshes its row only; original teaching lesson object and snapshot selection remain unchanged');

  await capture(teacher, 'D-final', 1280); await capture(teacher, 'D-final', 390);
  await teacher.reload(); await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await button(teacher, 'D 准备与修订').click();
  await teacher.getByTestId('course-lesson').filter({ hasText: createdId }).waitFor();
  ensure((await teacher.getByRole('heading', { name: '048CR 重载后保存', exact: true }).count()) > 0, 'Renamed course missing after reload');
  ensure(await teacher.getByTestId('course-lesson').count() === 2, 'Lesson list did not persist exactly two rows');
  ensure(await teacher.getByTestId('course-lesson').filter({ hasText: createdId }).getAttribute('data-version') === '2', 'Edited other lesson version missing after reload');
  ensure(await teacher.getByTestId('course-lesson').filter({ hasText: teachingLessonId }).getAttribute('data-version') === String(teachingAfter.version), 'Teaching lesson version missing after reload');
  ensure(JSON.stringify(await classroomEvidence()) === JSON.stringify(originalClassroom), 'Reload/final classroom/deck/pack changed');
  evidence.reload = { courseTitle: '048CR 重载后保存', lessons: (await get(`courses/${courseId}/lessons?limit=100`)).items, classroomUnchanged: true };
  checks.push('teacher reload reads renamed course and both persisted lessons; classroom lesson/deck/term-pack/status still byte-equal in selected evidence');
  await vite.close(); vite = undefined;

  mock = await startHarness(); const mockTeacher = await context.newPage(); mockTeacher.setDefaultTimeout(25000); mockTeacher.on('pageerror', (error: Error) => errors.push(error.message));
  await mockTeacher.goto(`${mock.origin}/?user=teacher-demo&classroom=class-demo`); await mockTeacher.getByText('冻结 PPT 原文', { exact: true }).waitFor(); await button(mockTeacher, 'D 准备与修订').click();
  await mockTeacher.getByText('课程课次 · 1 项 · 分页读取完成', { exact: true }).waitFor();
  ensure(await button(mockTeacher, '修改课程名称').isDisabled() && await button(mockTeacher, '新建课次').isDisabled() && await button(mockTeacher, '编辑课次 lesson-demo').isDisabled(), 'Mock exposed enabled content writes');
  await capture(mockTeacher, 'Mock-readonly', 1280); await capture(mockTeacher, 'Mock-readonly', 390); await mockTeacher.close();
  checks.push('Mock lists read-only preparation lessons and disables course/lesson writes at desktop and 390px without overflow');

  ensure(errors.length === 0, errors.join('\n')); evidence.layoutErrors = [];
  evidence.requestCounts = { createAttempts, createCurrentVersionGets: currentGetAttempts, readOnlyRecoveryExtraWrites: 0 };
  await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  if (teacherPage) await teacherPage.screenshot({ path: `${webRoot}/test-results/048C-failure.png`, fullPage: true }).catch(() => {});
  evidence.errors = [...errors, (error as Error).message]; await mkdir(`${webRoot}/test-results`, { recursive: true }); await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); throw error;
} finally {
  await browser?.close(); await vite?.close(); await mock?.close();
  if (owned) { evidence.cleanup = await owned.demo.close(); await writeFile(evidencePath, JSON.stringify(evidence, null, 2)); await writeFile(`${webRoot}/test-results/course-lesson-editor-048C-browser-cleanup.json`, JSON.stringify(evidence.cleanup, null, 2)); }
}

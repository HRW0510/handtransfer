// 046 real Edge + owned 045 PostgreSQL/API. Normal HTTP is never intercepted.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createServer, type ViteDevServer } from 'vite';
import { persistentProxy } from '../vite.config.ts';

const webRoot = fileURLToPath(new URL('../', import.meta.url));
const serverRoot = fileURLToPath(new URL('../../server/', import.meta.url));
const helperPath = fileURLToPath(new URL('./persistent-demo-helper.py', import.meta.url));
const python = fileURLToPath(new URL('../../server/.venv/Scripts/python.exe', import.meta.url));
function ensure(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }

class OwnedDemo {
  private messages: any[] = [];
  private waiters: ((value: any) => void)[] = [];
  private child: ChildProcessWithoutNullStreams;
  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    createInterface({ input: child.stdout }).on('line', line => {
      try {
        const value = JSON.parse(line);
        const resolve = this.waiters.shift();
        if (resolve) resolve(value); else this.messages.push(value);
      } catch { /* Demo tool logs are not protocol output and are never echoed. */ }
    });
    child.stderr.on('data', () => { /* Do not print configuration from third-party tools. */ });
  }
  private next(timeout = 60000) {
    if (this.messages.length) return Promise.resolve(this.messages.shift());
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Owned Demo response timed out')), timeout);
      this.waiters.push(value => { clearTimeout(timer); value?.error ? reject(new Error(`Owned Demo failed: ${value.error}`)) : resolve(value); });
    });
  }
  static async start() {
    const child = spawn(python, ['-B', helperPath], { cwd: webRoot, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const demo = new OwnedDemo(child);
    const ids = await demo.next(120000);
    ensure(ids.root_url && ids.classroom, 'Demo did not return dynamic root_url/classroom');
    return { demo, ids };
  }
  async command(command: string) {
    const next = this.next(60000);
    this.child.stdin.write(JSON.stringify({ command }) + '\n');
    return next;
  }
  async close() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = once(this.child, 'exit');
    this.child.stdin.write(JSON.stringify({ command: 'close' }) + '\n');
    await exited;
  }
}

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
let owned: Awaited<ReturnType<typeof OwnedDemo.start>> | undefined;
let vite: ViteDevServer | undefined, browser: any;
const checks: string[] = [], errors: string[] = [], layouts: unknown[] = [];
const evidence: any = { date: '2026-11-05', task: '047', normalHttpIntercepted: false, networkFailureInjection: 'none; controlled owned API process restart only' };
try {
  owned = await OwnedDemo.start();
  const { root_url: api, classroom } = owned.ids;
  vite = await createServer({
    configFile: false, root: webRoot, envDir: false,
    define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') },
    server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) },
  });
  await vite.listen();
  const address = vite.httpServer!.address();
  ensure(address && typeof address !== 'string', 'Missing Vite port');
  const origin = `http://127.0.0.1:${address.port}`;
  Object.assign(evidence, { api, classroom, origin, ownedCluster: owned.ids.owned_cluster });
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  evidence.browser = await browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const teacher = await context.newPage(), student = await context.newPage();
  for (const page of [teacher, student]) { page.setDefaultTimeout(20000); page.on('pageerror', (error: Error) => errors.push(error.message)); }
  const headers = (user: string) => ({ 'X-Development-User': user });
  const get = async (path: string, user = 'teacher-010c') => {
    const response = await fetch(api + '/api/classroom/v1/' + path, { headers: headers(user) });
    ensure(response.ok, `GET ${path}: ${response.status}`);
    return response.json();
  };
  const snapshot = () => get(`classrooms/${classroom}/snapshot`);
  const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
  async function capture(page: any, screen: string, width: number) {
    await page.setViewportSize({ width, height: 1000 });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    ensure(layout.scrollWidth <= width, `${screen} ${width}: horizontal overflow`);
    layouts.push({ screen, ...layout });
    await page.screenshot({ path: `${webRoot}/test-results/047-${screen}-${width}.png`, fullPage: true });
  }
  await mkdir(`${webRoot}/test-results`, { recursive: true });

  // Missing and invalid IDs must not start polling or invent a classroom list endpoint.
  const snapshots: string[] = [];
  student.on('request', (request: any) => { if (request.url().includes('/snapshot')) snapshots.push(request.url()); });
  await student.goto(`${origin}/?user=student-010c`);
  await student.getByText(/尚未发起课堂轮询/).waitFor();
  await student.getByLabel('真实课堂 UUID').fill('class-demo');
  await button(student, '连接课堂').click();
  await student.getByText(/有效 classroom UUID/).waitFor();
  await student.waitForTimeout(250);
  ensure(snapshots.length === 0, 'Missing/invalid UUID started snapshot polling');
  checks.push('missing/invalid real classroom UUID shows guidance and starts no polling');

  await student.getByLabel('真实课堂 UUID').fill(classroom);
  await button(student, '连接课堂').click();
  await teacher.goto(`${origin}/?user=teacher-010c&classroom=${encodeURIComponent(classroom)}`);
  await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await student.locator('.student-term').first().waitFor();
  ensure(await student.getByLabel('开发身份').inputValue() === 'student-demo', 'Student UI role mapping failed');
  await student.getByText('实际发送：X-Development-User: student-010c', { exact: true }).waitFor();
  await teacher.getByText('实际发送：X-Development-User: teacher-010c', { exact: true }).waitFor();
  ensure(await teacher.getByLabel('虚构身份').count() === 0, 'Mock identity leaked into persistent toolbar');
  await student.getByText('持久化开发', { exact: true }).waitFor();
  await student.locator('.student-footer').getByText(/API 重启不等于数据丢失/).waitFor();
  await student.locator('.student-footer').getByText(/退出默认独立演示会清理其数据库，不承诺演示脚本跨次自动恢复/).waitFor();
  await teacher.locator('.teacher-notice').first().getByText(/数据来自本机 PostgreSQL 开发实例/).waitFor();
  await teacher.locator('.teacher-footer').getByText(/API 重启不清库；退出默认独立演示会清理其数据库/).waitFor();
  ensure(await student.locator('.student-app').getByText(/Mock/).count() === 0, 'Mock copy leaked into persistent student page');
  ensure(await teacher.locator('.teacher-app').getByText(/Mock/).count() === 0, 'Mock copy leaked into persistent teacher page');
  checks.push('real UUID loads both roles; persistent environment, PostgreSQL restart/cleanup boundaries and no Mock copy are visible');

  const writeHeaders: any[] = [];
  teacher.on('request', (request: any) => {
    if (['POST', 'PATCH'].includes(request.method()) && request.url().includes('/api/classroom/v1/')) writeHeaders.push(request.headers());
  });
  await button(teacher, '开始课堂').click();
  await teacher.getByText('操作已被持久化开发后端接受，课堂状态以同步快照为准。', { exact: true }).waitFor();
  ensure(await teacher.getByText('操作已被 Mock 接受，课堂状态以同步快照为准。', { exact: true }).count() === 0, 'Mock operation success leaked');
  await button(teacher, '下一页').click();
  ensure((await snapshot()).current_ppt_page_id === owned.ids.page2, 'Page did not advance in PostgreSQL');
  await button(teacher, '发布小测').click();
  await student.getByTestId('student-quiz').waitFor();
  await capture(student, 'B', 1280); await capture(student, 'B', 390);
  await student.reload(); await student.getByTestId('student-quiz').waitFor();
  await button(teacher, '结束小测').click();
  await student.getByTestId('student-quiz').waitFor({ state: 'detached' });
  ensure((await student.getByTestId('student-mode').textContent()).startsWith('A'), 'Close did not return A');
  ensure(writeHeaders.length >= 4 && writeHeaders.every(h => h['x-development-user'] === 'teacher-010c' && h['x-csrf-token'] === 'development-placeholder' && !h['x-mock-user']), 'Persistent write headers incorrect');
  checks.push('start/page/publish → B → reload B → close → A; every write has development identity and placeholder CSRF');

  await capture(student, 'A', 1280);
  await button(student, '课堂反馈').click();
  await student.getByLabel('反馈内容（1–1000字）').fill('046 持久化上下文反馈：请核对冻结原文与术语');
  await student.getByLabel('关联术语', { exact: true }).selectOption({ index: 1 });
  const feedbackResponsePromise = student.waitForResponse((r: any) => r.request().method() === 'POST' && r.url().endsWith(`/classrooms/${classroom}/feedback`));
  await button(student, '提交反馈').click();
  const feedbackResponse = await feedbackResponsePromise;
  ensure(feedbackResponse.status() === 201, `Feedback POST ${feedbackResponse.status()}`);
  const originalFeedback = await feedbackResponse.json();
  const feedbackRequest = feedbackResponse.request();
  const originalWrite = {
    path: new URL(feedbackRequest.url()).pathname,
    body: feedbackRequest.postData(),
    headers: {
      'Content-Type': 'application/json', 'X-Development-User': 'student-010c', 'X-CSRF-Token': 'development-placeholder',
      'If-Match': feedbackRequest.headers()['if-match'], 'Idempotency-Key': feedbackRequest.headers()['idempotency-key'],
    },
  };
  ensure(originalFeedback.ppt_page_id === owned.ids.page2 && originalFeedback.term_id === owned.ids.term && originalFeedback.term_version === 1, 'Frozen feedback context missing');
  await student.getByText('反馈已提交至本机 PostgreSQL 开发实例。', { exact: true }).waitFor();
  ensure(await student.getByText('反馈已提交至 Mock。', { exact: true }).count() === 0, 'Mock feedback success leaked');
  await capture(student, 'feedback', 1280); await capture(student, 'feedback', 390);
  await button(student, '关闭反馈').click();

  await button(teacher, 'D 准备与修订').click(); await button(teacher, '课后修订').click();
  await teacher.getByText(originalFeedback.text, { exact: true }).waitFor();
  await teacher.getByText('已从本机 PostgreSQL 开发实例读取反馈', { exact: true }).waitFor();
  await teacher.getByLabel(`处理说明 ${originalFeedback.id}`, { exact: true }).fill('046 已核对冻结原文与术语，记录后续修订。');
  await button(teacher, `确认处理 ${originalFeedback.id}`).click();
  await teacher.getByText('处理成功，已重新读取并验证。', { exact: true }).waitFor();
  await button(teacher, '刷新反馈').click();
  await teacher.getByText(/实际处理说明：046 已核对冻结原文与术语/).waitFor();
  const resolved = (await get(`classrooms/${classroom}/feedback`)).items.find((f: any) => f.id === originalFeedback.id);
  ensure(resolved?.status === 'resolved' && resolved.version === originalFeedback.version + 1, 'PATCH→GET did not persist resolution');
  await capture(teacher, 'D', 1280); await capture(teacher, 'D', 390);
  checks.push('student frozen page/term feedback POST → teacher D PATCH → GET confirms resolved version');

  await owned.demo.command('restart');
  await teacher.reload(); await student.reload();
  await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await student.locator('.student-term').first().waitFor();
  ensure((await snapshot()).version === 4, 'Classroom state changed across API restart');
  await button(teacher, 'D 准备与修订').click(); await button(teacher, '课后修订').click();
  await teacher.getByText(/实际处理说明：046 已核对冻结原文与术语/).waitFor();
  const replay = await fetch(api + originalWrite.path, { method: 'POST', headers: originalWrite.headers, body: originalWrite.body });
  const replayBody = await replay.json();
  ensure(replay.status === 201 && replay.headers.get('idempotency-replayed') === 'true', 'Original feedback idempotency record did not survive restart');
  evidence.replayDebug = { originalFeedback, replayBody };
  ensure(isDeepStrictEqual(replayBody, originalFeedback), 'Replay returned a different original JSON value');
  checks.push('owned API restart on same PostgreSQL preserves page recovery, resolved feedback and exact original idempotent replay');
  await button(teacher, 'C 授课').click(); await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await capture(teacher, 'C', 1280); await capture(teacher, 'C', 390); await capture(student, 'A', 390);

  ensure(errors.length === 0, errors.join('\n'));
  Object.assign(evidence, { checks, layouts, originalFeedback, resolved, replay: { status: replay.status, idempotencyReplayed: true, sameBody: true }, errors, cleanup: 'pending' });
  await writeFile(`${webRoot}/test-results/persistent-browser-evidence.json`, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  evidence.errors = [...errors, (error as Error).message];
  evidence.checks = checks; evidence.layouts = layouts;
  await mkdir(`${webRoot}/test-results`, { recursive: true });
  await writeFile(`${webRoot}/test-results/persistent-browser-evidence.json`, JSON.stringify(evidence, null, 2));
  throw error;
} finally {
  await browser?.close();
  await vite?.close();
  if (owned) {
    await owned.demo.close();
    evidence.cleanup = 'owned API/PostgreSQL stopped and data deleted by 045 Demo';
    if (owned.ids) {
      await writeFile(`${webRoot}/test-results/persistent-browser-evidence.json`, JSON.stringify(evidence, null, 2));
      await writeFile(`${webRoot}/test-results/persistent-browser-cleanup.json`, JSON.stringify({ ownedCluster: owned.ids.owned_cluster, cleanup: evidence.cleanup }, null, 2));
    }
  }
}

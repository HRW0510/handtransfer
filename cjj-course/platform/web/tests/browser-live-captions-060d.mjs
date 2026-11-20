// Use the seed link of an isolated start-demo.ps1 project to create a fresh classroom.
import { deepStrictEqual, equal, match, ok } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const seed = new URL(process.argv[2]);
const results = process.argv[3] ?? 'platform/web/test-results/060D';
ok(seed.hostname === '127.0.0.1' && seed.port && seed.port !== '8080', 'Use an isolated non-default Docker port');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const launcher = 'platform/deploy/090a/start-live-captions.ps1';
const wav = join(tmpdir(), 'cjj-local-stt-060a', 'official-two-pauses.wav');
const evidence = { seedLink: seed.href, rejected: {}, pageErrors: [] };
const teacher = { 'X-Development-User': 'teacher-010c' };
const student = { 'X-Development-User': 'student-010c' };
const api = '/api/classroom/v1';
const seedPath = '/classrooms/' + seed.searchParams.get('classroom');
const read = async (path, headers = teacher) => {
  const response = await fetch(seed.origin + api + path, { headers, signal: AbortSignal.timeout(5000) });
  equal(response.status, 200, path);
  return response.json();
};
const launch = (link, ...options) => {
  const child = spawn('pwsh', ['-NoProfile', '-File', launcher, '-TeacherLink', link, '-WavPath', wav, ...options],
    { cwd: root, windowsHide: true, timeout: 35_000, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done };
};
const reject = async (label, link, message) => {
  const result = await launch(link, '-PythonPath', join(results, 'must-not-reach-python.exe')).done;
  evidence.rejected[label] = result;
  equal(result.code, 1, label);
  match(result.stderr, message, label);
  equal(result.stdout, '', label);
};
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
await mkdir(results, { recursive: true });
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const original = await read(seedPath + '/snapshot');
  const lesson = await read('/lessons/' + original.lesson_id);
  const create = await fetch(seed.origin + api + '/lessons/' + lesson.id + '/classrooms', {
    method: 'POST',
    headers: { ...teacher, 'Content-Type': 'application/json', 'X-CSRF-Token': 'development-placeholder',
      'If-Match': `"${lesson.version}"`, 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ teacher_id: 'teacher-010c', deck_id: original.deck_id, deck_version: original.deck_version,
      ppt_page_id: original.current_ppt_page_id, term_refs: [] }),
  });
  equal(create.status, 201, await create.clone().text());
  const room = await create.json();
  const path = '/classrooms/' + room.id;
  const link = new URL(seed);
  link.searchParams.set('classroom', room.id);
  const studentLink = new URL(link);
  studentLink.searchParams.set('user', 'student-010c');
  evidence.teacherLink = link.href;
  evidence.studentLink = studentLink.href;
  await reject('student', studentLink.href, /请使用 user=teacher-010c/);
  await reject('badUuid', link.href.replace(room.id, 'invalid'), /课堂 UUID 缺失或无效/);
  await reject('unknownUuid', link.href.replace(room.id, randomUUID()), /未找到该课堂/);
  await reject('duplicateUser', link.href + '&user=teacher-010c', /必须明确包含一个 user/);
  await reject('notStarted', link.href, /课堂尚未开始/);
  const closedPort = createServer();
  await new Promise(resolve => closedPort.listen(0, '127.0.0.1', resolve));
  const unreachable = new URL(link);
  unreachable.port = closedPort.address().port;
  await new Promise(resolve => closedPort.close(resolve));
  await reject('unreachable', unreachable.href, /无法读取 .*课堂快照/);
  equal((await read(path + '/snapshot')).last_seq, 0);

  const teacherPage = await browser.newPage();
  const studentPage = await browser.newPage();
  for (const page of [teacherPage, studentPage]) {
    page.on('pageerror', error => evidence.pageErrors.push(error.message));
  }
  await Promise.all([teacherPage.goto(link.href), studentPage.goto(studentLink.href)]);
  await teacherPage.getByRole('button', { name: '开始课堂', exact: true }).click();
  await studentPage.getByText('课堂进行中', { exact: true }).waitFor();
  const begin = performance.now();
  const live = launch(teacherPage.url());
  const caption = studentPage.locator('.student-caption p');
  await caption.filter({ hasNotText: '等待教师字幕' }).waitFor({ timeout: 13_000 });
  evidence.firstVisibleSeconds = (performance.now() - begin) / 1000;
  equal(live.child.exitCode, null, 'First caption should arrive during playback');
  const first = await read(path + '/snapshot', student);
  equal(first.captions.length, 1);
  equal(await caption.textContent(), first.captions[0].text);
  await studentPage.screenshot({ path: join(results, 'student-first-caption.png') });
  evidence.normal = await live.done;
  equal(evidence.normal.code, 0);
  match(evidence.normal.stdout, /字幕进程已正常结束/);
  match(evidence.normal.stderr, /done segments=2/);
  equal([...evidence.normal.stderr.matchAll(/accepted event_id=/g)].length, 2);
  const last = await read(path + '/snapshot', student);
  equal(last.captions.length, 2);
  const events = await read(path + '/events?after_seq=0', student);
  deepStrictEqual(events.events.map(event => event.type), ['classroom_started', 'caption_appended', 'caption_appended']);
  deepStrictEqual(events.events.slice(1).map(event => event.payload.caption), last.captions);
  await studentPage.reload();
  await caption.filter({ hasText: last.captions[1].text }).waitFor();
  await studentPage.getByRole('button', { name: '课堂反馈', exact: true }).click();
  const history = studentPage.getByLabel('关联字幕', { exact: true });
  await history.locator(`option[value="${last.captions[1].id}"]`).waitFor({ state: 'attached' });
  evidence.studentHistory = await history.locator('option').evaluateAll(options => options.map(option => option.value).filter(Boolean));
  deepStrictEqual(evidence.studentHistory, last.captions.map(item => item.id));
  await studentPage.getByRole('button', { name: '关闭反馈', exact: true }).click();
  await studentPage.screenshot({ path: join(results, 'student-last-caption.png') });
  const racingEnd = launch(teacherPage.url());
  const [startup] = await once(racingEnd.child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
  match(startup, /课堂授课中，启动字幕/);
  teacherPage.once('dialog', dialog => dialog.accept());
  await teacherPage.getByRole('button', { name: '结束课堂', exact: true }).click();
  await studentPage.locator('.student-meta').getByText('课堂已结束', { exact: true }).waitFor();
  evidence.relayRejected = await racingEnd.done;
  equal(evidence.relayRejected.code, 1);
  match(evidence.relayRejected.stderr, /HTTP 409 INVALID_STATE/);
  await reject('ended', teacherPage.url(), /课堂已结束/);
  const ended = await read(path + '/snapshot', student);
  equal(ended.status, 'ended');
  deepStrictEqual(ended.captions, last.captions);
  deepStrictEqual(evidence.pageErrors, []);
  Object.assign(evidence, { browser: browser.version(), events: events.events, finalCaptions: last.captions, passed: true });
} finally {
  await browser.close();
  await writeFile(join(results, 'browser-060d.json'), JSON.stringify(evidence, null, 2));
}

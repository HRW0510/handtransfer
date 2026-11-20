import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [project, port, work] = process.argv.slice(2);
assert(/^cjj-050i-[a-z0-9-]+$/.test(project) && Number(port) >= 1024 && Number(port) <= 65535 && work);
const root = resolve(work);
const base = `http://127.0.0.1:${port}`, prefix = '/api/classroom/v1';
const teacher = 'teacher-010c', student = 'student-010c', lesson = '/lessons/demo045-lesson';
const python = resolve('platform/server/.venv/Scripts/python.exe');
const entry = resolve('platform/deploy/090a/publish-page-images.ps1');
const compose = (...args) => execFileSync('docker', ['compose', '-p', project, ...args], {
  encoding: 'utf8', env: { ...process.env, DEMO_WEB_PORT: port, DEMO_SECRET_DIR: `.demo090a/${project}` },
}).trim();
assert.equal(compose('port', 'web', '8080'), `127.0.0.1:${port}`);
const seed = JSON.parse(compose('logs', '--no-log-prefix', 'init').split(/\r?\n/).find(line => line.startsWith('{"classroom":')));
const fixture = resolve(root, 'fixture');
const source = resolve(fixture, '两页 050I.pptx');
const wrong = resolve(fixture, 'fixture-source.pptx');
const scratch = resolve(root, 'scratch');
const out = resolve(root, 'evidence');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const evidence = { project, base, migration: seed.migration, cases: {}, pages: [], pageErrors: [] };
await mkdir(scratch, { recursive: true });
await mkdir(out, { recursive: true });
execFileSync(python, ['-B', 'platform/web/tests/ppt-frames-050g/prepare.py', fixture]);
const pptx = await readFile(resolve(fixture, 'fixture.pptx'));
await writeFile(source, pptx);
const original = hash(pptx);

async function api(path, expected, { actor = teacher, method = 'GET', version, type, body } = {}) {
  const response = await fetch(base + prefix + path, { method, body, redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'X-Development-User': actor,
      ...(method === 'POST' ? { 'X-CSRF-Token': 'development-placeholder', 'Idempotency-Key': randomUUID() } : {}),
      ...(version === undefined ? {} : { 'If-Match': `"${version}"` }),
      ...(type ? { 'Content-Type': type } : {}) },
  });
  assert.equal(response.status, expected, `${method} ${path}: ${response.status === expected ? '' : await response.text()}`);
  return response;
}
const read = async path => (await api(path, 200)).json();
const version = async () => (await read(lesson)).version;
async function upload(bytes, wanted) {
  const form = new FormData();
  form.set('file', new Blob([bytes]), 'fixture.pptx');
  const queued = await (await api(lesson + '/ppt-imports', 202, { method: 'POST', version: await version(), body: form })).json();
  for (let i = 0; i < 100; i++) {
    const task = await read('/ppt-imports/' + queued.id);
    if (!['queued', 'processing'].includes(task.status)) {
      assert.equal(task.status, wanted);
      return task;
    }
    await delay(200);
  }
  assert.fail('PPTX import did not reach a terminal state');
}
const url = (id, user) => `${base}/?user=${user}&classroom=${id}`;
const ownedTemp = async () => (await readdir(scratch)).filter(name => name.startsWith('cjj-050i-'));
async function command(name, id, { path = source, address = ['-Origin', base], error, driver } = {}) {
  assert.deepEqual(await ownedTemp(), []);
  const args = driver ? ['-Command', driver] : ['-File', entry, '-Pptx', path, '-TaskId', id, ...address];
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', ...args], {
    encoding: 'utf8', timeout: 120000, windowsHide: true,
    env: { ...process.env, TEMP: scratch, TMP: scratch, CJJ_TEST_ENTRY: entry, CJJ_TEST_PPTX: path,
      CJJ_TEST_TASK: id, CJJ_TEST_ORIGIN: base },
  });
  if (result.error) throw result.error;
  const output = (result.stdout + result.stderr).replace(/\x1b\[[0-9;]*m/g, '').trim();
  evidence.cases[name] = { exit: result.status, output };
  assert.equal(result.status, error ? 1 : 0, output);
  if (error) assert.match(output, error);
  assert.deepEqual(await ownedTemp(), []);
  assert.equal(hash(await readFile(source)), original);
  return output;
}

let browser;
try {
  const task = await upload(pptx, 'ready');
  const file = await read('/files/' + task.file_id);
  assert.equal(file.sha256, original);
  assert.equal(task.ppt_page_ids.length, 2);
  const [first, second] = task.ppt_page_ids;
  const room = await (await api(lesson + '/classrooms', 201, { method: 'POST', version: await version(),
    type: 'application/json', body: JSON.stringify({ teacher_id: teacher, deck_id: task.deck_id, deck_version: task.deck_version,
      ppt_page_id: first, term_refs: [] }) })).json();
  evidence.task = task;
  evidence.file = file;
  evidence.classroom = room.id;

  await command('wrongSource', task.id, { path: wrong, error: /SHA-256 与上传文件不符/ });
  const failed = await upload(pptx.subarray(0, 64), 'failed');
  await command('notReady', failed.id, { error: /当前状态为 failed/ });
  await command('studentLink', task.id, { address: ['-TeacherLink', url(room.id, student)], error: /重新复制 user=/ });
  await command('missingClassroom', task.id, { address: ['-TeacherLink', url(randomUUID(), teacher)], error: /HTTP 404/ });

  const call = '& $env:CJJ_TEST_ENTRY -Pptx $env:CJJ_TEST_PPTX -TaskId $env:CJJ_TEST_TASK -Origin $env:CJJ_TEST_ORIGIN';
  await command('unavailablePowerPoint', task.id, { error: /无法启动 PowerPoint.*安装或修复/s,
    driver: `$ErrorActionPreference = 'Stop'; function global:New-Object { param($ComObject); throw '050I injected COM activation failure' }; ${call}` });
  await command('busyPowerPoint', task.id, { error: /PowerPoint 正在运行.*保存并退出/s,
    driver: `$ErrorActionPreference = 'Stop'
      if (Get-Process POWERPNT -ErrorAction SilentlyContinue) { throw 'Test requires PowerPoint to start closed' }
      $app = New-Object -ComObject PowerPoint.Application
      try {
        $originalId = (Get-Process POWERPNT).Id
        try { ${call} } catch {
          if ((Get-Process POWERPNT).Id -ne $originalId) { throw 'The busy PowerPoint process changed' }
          throw
        }
      } finally { $app.Quit(); [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($app) }` });

  const initial = await command('publishByTeacherLink', task.id, { address: ['-TeacherLink', url(room.id, teacher)] });
  assert.match(initial, new RegExp(`已发布 v${task.deck_version}，共 2 页`));
  assert.equal(await command('sameCommandRetry', task.id, { address: ['-TeacherLink', url(room.id, teacher)] }), initial);
  assert.equal(await command('retryByOrigin', task.id), initial);

  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  evidence.browser = browser.version();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const teaching = await browser.newPage();
  for (const tab of [page, teaching]) tab.on('pageerror', error => evidence.pageErrors.push(error.message));
  let secondPng;
  for (const [index, pageId] of task.ppt_page_ids.entries()) {
    const path = `/classrooms/${room.id}/ppt-pages/${pageId}/image`;
    const waiting = page.waitForResponse(response => response.url() === base + prefix + path);
    if (index === 0) {
      await page.goto(url(room.id, student));
    } else {
      await teaching.goto(url(room.id, teacher));
      await teaching.getByRole('button', { name: '开始课堂', exact: true }).click();
      await teaching.getByRole('button', { name: '下一页', exact: true }).click();
    }
    const response = await waiting;
    assert.equal(response.status(), 200);
    assert.equal(response.headers()['content-type'], 'image/png');
    assert.equal(response.headers()['cache-control'], 'private, no-store');
    assert.equal(await response.request().headerValue('X-Development-User'), student);
    const image = page.locator(`.student-ppt-image[data-page-id="${pageId}"]`);
    await image.waitFor();
    const shown = await image.evaluate(async el => ({ size: [el.naturalWidth, el.naturalHeight],
      bytes: Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer())) }));
    assert.deepEqual(shown.size, [1600, 800]);
    const bytes = Buffer.from(await (await api(path, 200, { actor: student })).arrayBuffer());
    assert.equal(hash(Buffer.from(shown.bytes)), hash(bytes));
    evidence.pages.push({ pageId, requestId: response.headers()['x-request-id'], status: response.status(),
      size: shown.size, bytes: bytes.length, sha256: hash(bytes) });
    await page.screenshot({ path: resolve(out, `student-page-${index + 1}.png`), fullPage: true });
    if (index === 1) secondPng = bytes;
  }
  assert.notEqual(evidence.pages[0].sha256, evidence.pages[1].sha256);
  assert.deepEqual(evidence.pageErrors, []);

  const conflict = await upload(pptx, 'ready');
  const manifest = { source_sha256: original, deck_id: conflict.deck_id, deck_version: conflict.deck_version,
    pages: conflict.ppt_page_ids.map(page_id => ({ page_id, sha256: hash(secondPng) })) };
  const alternate = resolve(root, 'alternate.png'), zip = resolve(root, 'alternate.zip');
  await writeFile(alternate, secondPng);
  execFileSync(python, ['-B', '-c', 'import sys; from zipfile import ZipFile\n'
    + 'with ZipFile(sys.argv[1], "x") as z:\n'
    + ' for n in (1, 2): z.write(sys.argv[2], f"{n}.png")\n'
    + ' z.writestr("manifest.json", sys.stdin.read())', zip, alternate], { input: JSON.stringify(manifest) });
  const seeded = await (await api(lesson + '/ppt-imports/' + conflict.id + '/page-images', 200,
    { method: 'POST', type: 'application/zip', body: await readFile(zip) })).json();
  evidence.conflict = seeded;
  await command('differentContent', conflict.id, { error: /HTTP 409.*已发布不同页图/s });
  assert.deepEqual(await (await api(lesson + '/ppt-imports/' + conflict.id + '/page-images', 200,
    { method: 'POST', type: 'application/zip', body: await readFile(zip) })).json(), seeded);
  evidence.ownedTempEntries = await ownedTemp();
  evidence.originalSha256 = hash(await readFile(source));
} finally {
  if (browser) await browser.close();
  await writeFile(resolve(out, 'verification.json'), JSON.stringify(evidence, null, 2));
}

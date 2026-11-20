import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [project, port, work, oldBackend] = process.argv.slice(2);
assert(/^cjj-048l-[a-z0-9-]+$/.test(project) && Number(port) > 1024 && Number(port) < 65536 && work);
const run = resolve(work);
const output = resolve(run, 'evidence');
await mkdir(output, { recursive: true });
const base = `http://127.0.0.1:${port}`;
const prefix = '/api/classroom/v1';
const env = { ...process.env, DEMO_WEB_PORT: port, DEMO_SECRET_DIR: process.env.DEMO_SECRET_DIR ?? `.demo090a/${project}` };
const compose = (...args) => execFileSync('docker', ['compose', '-p', project, ...args], { env, encoding: 'utf8' }).trim();
assert.equal(compose('port', 'web', '8080'), `127.0.0.1:${port}`);
const seed = JSON.parse(compose('logs', '--no-log-prefix', 'init').split(/\r?\n/).find(line => line.startsWith('{"classroom":')));
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const teacher = 'teacher-010c', student = 'student-010c';
const lesson = '/lessons/demo045-lesson';
const termName = '缓慢重复', explanation = '放慢节奏，再完整做一遍同一个动作。';
const caption = '048L 隔离课堂字幕：缓慢重复。';
const evidence = { project, base, seed: seed.classroom, migration: seed.migration, cases: {}, errors: [] };
const pathFor = (id, suffix) => `/classrooms/${id}${suffix}`;
const imagePath = (id, pageId) => pathFor(id, `/ppt-pages/${pageId}/image`);
const link = (id, user) => `${base}/?classroom=${id}&user=${user}`;

async function request(path, status, { method = 'GET', actor = teacher, version, body, headers } = {}) {
  const response = await fetch(base + prefix + path, { method, signal: AbortSignal.timeout(10000), body,
    headers: { ...(actor ? { 'X-Development-User': actor } : {}),
      ...(method === 'GET' ? {} : { 'X-CSRF-Token': 'development-placeholder', 'Idempotency-Key': randomUUID() }),
      ...(version === undefined ? {} : { 'If-Match': `"${version}"` }), ...headers },
  });
  assert.equal(response.status, status, `${method} ${path}: ${response.status}`);
  return response;
}
const read = async (path, actor) => (await request(path, 200, { actor })).json();
const write = async (path, status, data, version, method = 'POST') =>
  (await request(path, status, { method, version, body: JSON.stringify(data), headers: { 'Content-Type': 'application/json' } })).json();

const browser = await chromium.launch({ channel: 'msedge', headless: true });
evidence.browser = browser.version();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const teaching = await context.newPage();
for (const tab of [page, teaching]) tab.on('pageerror', err => evidence.errors.push(err.message));
const image = page.locator('.student-ppt-image');
const button = (tab, name) => tab.getByRole('button', { name, exact: true });
const capture = (name, fullPage = true) => page.screenshot({ path: resolve(output, `${name}.png`), fullPage });
const expectPage = async (id, kind) => {
  const wanted = page.locator(`${kind === 'image' ? '.student-ppt-image' : '.student-ppt-text'}[data-page-id="${id}"]`);
  await wanted.waitFor();
  assert.equal(await page.locator('.student-ppt-image, .student-ppt-text').count(), 1);
  return wanted;
};
const imageResponse = (id, pageId) => page.waitForResponse(response => response.url() === base + prefix + imagePath(id, pageId));

try {
  if (oldBackend) {
    const response = imageResponse(seed.classroom, 'demo045-page1');
    await page.goto(link(seed.classroom, student));
    await expectPage('demo045-page1', 'text');
    const got = await response;
    assert.equal(got.status(), 404);
    assert.equal(await image.count(), 0);
    evidence.cases.oldBackend = { image: oldBackend, status: got.status(), page: 'demo045-page1' };
    await writeFile(resolve(output, 'old-backend.json'), JSON.stringify(evidence, null, 2));
    await capture('old-backend');
  } else {
    const source = resolve(run, 'fixture.pptx');
    const exported = JSON.parse(await readFile(resolve(run, 'export.json'), 'utf8'));
    const form = new FormData();
    form.set('file', new Blob([await readFile(source)]), 'fixture.pptx');
    const queued = await (await request(lesson + '/ppt-imports', 202, {
      method: 'POST', version: (await read(lesson)).version, body: form,
    })).json();
    let task;
    for (let i = 0; i < 100; i++) {
      task = await read('/ppt-imports/' + queued.id);
      if (task.status === 'ready') break;
      assert(['queued', 'processing'].includes(task.status));
      await delay(200);
    }
    assert.equal(task.status, 'ready');
    const file = await read('/files/' + task.file_id);
    await writeFile(resolve(run, 'task.json'), JSON.stringify(task));
    await writeFile(resolve(run, 'file.json'), JSON.stringify(file));
    const bundlePath = resolve(run, `page-images-${task.id}.zip`);
    execFileSync(resolve('platform/server/.venv/Scripts/python.exe'), ['-B', '-m', 'scripts.prepare_page_images',
      '--pptx', source, '--export', resolve(run, 'export.json'), '--frames', resolve(run, 'frames'),
      '--task', resolve(run, 'task.json'), '--file', resolve(run, 'file.json'), '--out', bundlePath],
    { cwd: resolve('platform/server'), stdio: 'inherit' });
    const bundle = await readFile(bundlePath);
    const published = await (await request(lesson + '/ppt-imports/' + task.id + '/page-images', 200,
      { method: 'POST', body: bundle, headers: { 'Content-Type': 'application/zip' } })).json();
    const { deck_id, deck_version, ppt_page_ids: [first, second] } = task;
    const imported = await read(lesson + `/ppt-pages?deck_id=${deck_id}&deck_version=${deck_version}`);
    assert.deepEqual(imported.items.map(item => item.id), [first, second]);
    const region = imported.items[1].regions.find(item => item.text.includes(termName));
    assert(region);
    const term = { name: termName, english: '', code: '', aliases: [], explanation,
      sources: [{ ppt_page_id: second, deck_version, region_id: region.id, quote: termName }] };
    const course = '/courses/demo045-course';
    const draft = await write(course + '/terms', 201, term, (await read(course)).version);
    const included = await write('/terms/' + draft.id, 200, { ...term, inclusion: 'included' }, draft.version, 'PATCH');
    const confirmed = await write('/terms/' + draft.id + '/review', 200, { decision: 'confirmed' }, included.version);
    const room = await write(lesson + '/classrooms', 201, { teacher_id: teacher, ppt_page_id: first, deck_id, deck_version,
      term_refs: [{ term_id: confirmed.id, term_version: confirmed.version }] }, (await read(lesson)).version);
    const id = room.id;
    const deck = await read(pathFor(id, '/deck'), student);
    assert.deepEqual(deck.items.map(item => item.id), [first, second]);
    evidence.setup = { exported, bundleBytes: bundle.length, task: task.id, published, classroom: id, deck_id, deck_version, pages: [first, second] };

    await page.addInitScript(() => {
      const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
      window.livePageUrls = new Set();
      URL.createObjectURL = blob => { const url = create(blob); window.livePageUrls.add(url); return url; };
      URL.revokeObjectURL = url => { window.livePageUrls.delete(url); revoke(url); };
    });
    const noImage = async () => {
      await image.waitFor({ state: 'detached' });
      await page.waitForFunction(() => window.livePageUrls.size === 0);
    };
    const awaitValid = async (response, index) => {
      const got = await response;
      const pageId = [first, second][index];
      const headers = await got.allHeaders();
      assert.equal(got.status(), 200);
      assert.equal(headers['content-type'], 'image/png');
      assert.equal(headers['cache-control'], 'private, no-store');
      assert.equal(await got.request().headerValue('X-Development-User'), student);
      const shown = await expectPage(pageId, 'image');
      const dimensions = await shown.evaluate(el => [el.naturalWidth, el.naturalHeight, getComputedStyle(el).objectFit]);
      assert.deepEqual(dimensions, [1600, 800, 'contain']);
      const blob = Buffer.from(await shown.evaluate(async el => Array.from(new Uint8Array(await (await fetch(el.src)).arrayBuffer()))));
      const hash = createHash('sha256').update(blob).digest('hex');
      assert.equal(hash, exported.pages[index].sha256);
      evidence.cases['PNG' + (index + 1)] = { url: got.url(), pageId, status: got.status(), actor: student,
        headers: { type: headers['content-type'], cache: headers['cache-control'] }, bytes: blob.length, hash, dimensions };
    };
    const flip = async (name, target) => {
      const response = teaching.waitForResponse(got => got.url() === base + prefix + pathFor(id, '/page') && got.status() === 200);
      await button(teaching, name).click();
      await response;
      assert.equal((await read(pathFor(id, '/snapshot'), student)).current_ppt_page_id, target);
    };
    const firstResponse = imageResponse(id, first);
    await page.goto(link(id, student));
    await awaitValid(firstResponse, 0);
    await capture('desktop-first');
    await teaching.goto(link(id, teacher));
    await button(teaching, '开始课堂').click();

    const secondResponse = imageResponse(id, second);
    await flip('下一页', second);
    await awaitValid(secondResponse, 1);
    let pollImages = 0;
    page.on('request', req => { if (req.url() === base + prefix + imagePath(id, second)) pollImages++; });
    await write(`/internal/classrooms/${id}/captions`, 201, { text: caption, event_id: randomUUID() });
    await page.locator('.student-caption p').getByText(caption, { exact: true }).waitFor();
    const pageTerm = page.getByRole('region', { name: '第 2 页术语解释' });
    await pageTerm.getByText(explanation, { exact: true }).waitFor();
    await button(pageTerm, termName).click();
    await page.getByRole('dialog', { name: '术语解释' }).getByText(explanation, { exact: true }).waitFor();
    await button(page, '关闭术语解释').click();
    await page.getByText('查看第 2 页课件文字', { exact: true }).click();
    await page.locator('.student-ppt-transcript p').getByText(/第二课/).waitFor();
    await capture('desktop-second');
    await page.getByText('查看第 2 页课件文字', { exact: true }).click();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.student-player').scrollIntoViewIfNeeded();
    assert(await image.evaluate(el => {
      const bounds = el.getBoundingClientRect(), pip = document.querySelector('.student-pip').getBoundingClientRect();
      return bounds.x >= 0 && bounds.right <= innerWidth && bounds.top >= pip.bottom && document.documentElement.scrollWidth === innerWidth;
    }));
    await capture('narrow-second');
    await button(page, '交换主次画面').click();
    assert.equal(await page.locator('.student-pip .student-ppt-image').count(), 1);
    await capture('narrow-pip');
    await button(page, '交换主次画面').click();
    await page.setViewportSize({ width: 1280, height: 900 });
    await button(page, '复位小窗').click();
    await page.bringToFront();
    await button(page, '全屏').click();
    await page.waitForFunction(() => document.fullscreenElement?.classList.contains('student-app'));
    await page.locator('.student-player').scrollIntoViewIfNeeded();
    await capture('fullscreen-second', false);
    await button(page, '全屏').click();
    await page.waitForFunction(() => !document.fullscreenElement);
    await button(page, '复位小窗').click();
    assert.equal(pollImages, 0);
    evidence.cases.layoutAndContent = { caption, explanation, narrow: [390, 844], fullscreen: true, pip: true, repeatedPage2Requests: pollImages };

    async function hold(path) {
      const entered = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
      await page.route(base + prefix + path, async route => {
        try {
          const upstream = await route.fetch();
          entered.resolve(upstream.status());
          await release.promise;
          await route.fulfill({ response: upstream }).catch(() => {});
        } finally { finished.resolve(); }
      }, { times: 1 });
      return { arrived: entered.promise, async release() { release.resolve(); await finished.promise; } };
    }
    const oldFirst = await hold(imagePath(id, first));
    await flip('上一页', first);
    assert.equal(await oldFirst.arrived, 200);
    await expectPage(first, 'text');
    await noImage();
    await flip('下一页', second);
    const currentImage = await expectPage(second, 'image');
    const currentUrl = await currentImage.getAttribute('src');
    await page.evaluate(() => {
      const seen = new Set();
      const sample = () => seen.add(document.querySelector('.student-ppt-image')?.dataset.pageId ?? 'text');
      const observer = new MutationObserver(sample);
      observer.observe(document.querySelector('.student-screen'), { subtree: true, childList: true, attributes: true });
      sample();
      window.imageTrace = () => { observer.disconnect(); return [...seen]; };
    });
    await oldFirst.release();
    await delay(1100);
    assert.equal(await image.getAttribute('src'), currentUrl);
    assert.deepEqual(await page.evaluate(() => window.imageTrace()), [second]);
    await page.waitForFunction(() => window.livePageUrls.size === 1);
    evidence.cases.latePage = [first + ': text', second + ': image', second + ': same image after late first PNG'];

    for (const [label, response] of [
      ['unauthorized', { status: 401, body: '{}' }],
      ['missing', { status: 404, body: '{}' }],
      ['unavailable', { status: 503, body: '{}' }],
      ['nonPngType', { status: 200, contentType: 'text/html', body: '<html>not a PNG</html>' }],
      ['invalidSignature', { status: 200, contentType: 'image/png', body: 'not a PNG' }],
      ['decodeError', { status: 200, contentType: 'image/png', body: Buffer.from('89504e470d0a1a0a', 'hex') }],
    ]) {
      await page.route(base + prefix + imagePath(id, second), route => route.fulfill(response), { times: 1 });
      const pending = imageResponse(id, second);
      await button(page, '重新同步').click();
      assert.equal((await pending).status(), response.status);
      await expectPage(second, 'text');
      await noImage();
      await page.locator('.student-caption p').getByText(caption, { exact: true }).waitFor();
      await pageTerm.getByText(explanation, { exact: true }).waitFor();
      evidence.cases[label] = { status: response.status, fallbackPage: second };
    }
    await capture('second-fallback');
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.locator('.student-ppt-text').evaluate(el =>
      el.getBoundingClientRect().top >= document.querySelector('.student-pip').getBoundingClientRect().bottom));
    await capture('narrow-fallback');
    await page.setViewportSize({ width: 1280, height: 900 });

    const recover = imageResponse(id, second);
    await button(page, '重新同步').click();
    await awaitValid(recover, 1);
    const connect = async classroom => {
      await page.getByLabel('真实课堂 UUID').fill(classroom);
      await button(page, '连接课堂').click();
    };
    const oldRoom = await hold(imagePath(id, second));
    await button(page, '重新同步').click();
    assert.equal(await oldRoom.arrived, 200);
    const seedResponse = imageResponse(seed.classroom, 'demo045-page1');
    await connect(seed.classroom);
    await expectPage('demo045-page1', 'text');
    assert.equal((await seedResponse).status(), 404);
    await oldRoom.release();
    await noImage();
    await capture('old-deck');
    evidence.cases.classroomSwitch = { latePng: id, fallbackPage: 'demo045-page1', status: 404 };

    const oldIdentity = await hold(imagePath(id, second));
    await connect(id);
    assert.equal(await oldIdentity.arrived, 200);
    await page.getByLabel('开发身份').selectOption('teacher-demo');
    await button(page, 'C 授课').waitFor();
    await oldIdentity.release();
    await noImage();
    await page.getByLabel('开发身份').selectOption('student-demo');
    await expectPage(second, 'image');
    evidence.cases.identitySwitch = { latePng: id, alternate: teacher, restored: student };
    assert.equal((await request(imagePath(id, second), 401, { actor: null })).status, 401);

    const revokedResponse = imageResponse(id, second);
    const beforeRevocation = await expectPage(second, 'image');
    assert(await beforeRevocation.getAttribute('src'));
    // Revoke after a successful snapshot but before forwarding the actual PNG request.
    await page.route(base + prefix + imagePath(id, second), async route => {
      compose('exec', '-T', 'db', 'sh', '-c',
        'PGPASSWORD="$(cat /run/secrets/admin_password)" psql -XAt -v ON_ERROR_STOP=1 -U classroom_admin -d classroom_demo -c "$1"',
        'sql', "UPDATE classroom_v1.course_member SET revoked_at=now() WHERE course_id='demo045-course' AND user_id='student-010c'");
      await route.continue();
    }, { times: 1 });
    await button(page, '重新同步').click();
    assert.equal((await revokedResponse).status(), 404);
    await expectPage(second, 'text');
    await noImage();
    assert.equal((await request(imagePath(id, second), 404, { actor: student })).status, 404);
    assert.equal((await request(imagePath(id, second), 200)).status, 200);
    evidence.cases.revoked = { actor: student, status: 404, fallbackPage: second, teacherStatus: 200 };
    assert.deepEqual(evidence.errors, []);
    await writeFile(resolve(output, 'browser.json'), JSON.stringify(evidence, null, 2));
  }
} finally {
  await browser.close();
}

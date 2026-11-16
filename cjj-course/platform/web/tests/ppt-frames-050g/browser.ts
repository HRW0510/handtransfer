import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import type { Classroom, Deck, EventBatch, FileMetadata, ImportTask, Lesson, Page, Snapshot, Term } from '../../src/shared/types.ts';
import { persistentProxy } from '../../vite.config.ts';

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const web = local('../../');
const run = resolve(process.argv[2]);
const playwright = process.env.PLAYWRIGHT_MODULE ?? 'playwright';
const { chromium } = await import(playwright);
type ExportedFrame = { file: string; page_number: number; width: number; height: number; sha256: string };
type Binding = ExportedFrame & { ppt_page_id: string; src: string; text: string };
type Sample = { title: string; id?: string; visible: boolean; src?: string };
const exported: { source_sha256: string; source_bytes: number; pages: ExportedFrame[] } =
  JSON.parse(await readFile(join(run, 'export.json'), 'utf8'));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const pptx = await readFile(join(run, 'fixture.pptx'));
equal(hash(pptx), exported.source_sha256);
const child = spawn(local('../../../server/.venv/Scripts/python.exe'),
  ['-B', local('../student-page-explanations-048i-demo.py')], {
    cwd: web, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, CLASSROOM_DEV_CAPTION_INGEST: 'true' },
  });
const exited = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function demoMessage() {
  const line = await lines.next();
  ok(!line.done, 'Isolated demo exited before responding');
  const result = JSON.parse(line.value);
  ok(!result.error, `Isolated demo failed: ${result.error}`);
  return result;
}
function signal() {
  let notify!: () => void;
  const promise = new Promise<void>(resolve => { notify = resolve; });
  return { promise, notify };
}

let vite: ViteDevServer | undefined, browser: any;
const pageErrors: string[] = [];
const evidence: Record<string, unknown> = { passed: false, pageErrors };
const caption = '合成字幕仍在课堂中显示。';
const terms = [
  { quote: '手掌向前', explanation: '让手掌朝向身体前方。' },
  { quote: '缓慢重复', explanation: '放慢节奏再做一次。' },
];
try {
  const { root_url: api, lesson, course, owned_cluster } = await demoMessage();
  ok(api && lesson && course, 'Isolated demo stopped before serving HTTP');
  const base = `${api}/api/classroom/v1/`;
  const teacherUser = 'teacher-010c', studentUser = 'student-010c';
  async function get<T>(path: string, user = studentUser): Promise<T> {
    const response = await fetch(base + path, { headers: { 'X-Development-User': user } });
    ok(response.ok, `GET ${path}: ${response.status}`);
    return response.json();
  }
  async function write<T>(method: 'POST' | 'PATCH', path: string, body: object, status: number, version?: number): Promise<T> {
    const headers = new Headers({
      'X-Development-User': teacherUser, 'X-CSRF-Token': 'development-placeholder',
      'Idempotency-Key': crypto.randomUUID(),
    });
    if (version !== undefined) headers.set('If-Match', `"${version}"`);
    if (!(body instanceof FormData)) headers.set('Content-Type', 'application/json');
    const response = await fetch(base + path, {
      method, headers, body: body instanceof FormData ? body : JSON.stringify(body),
    });
    const result = await response.json();
    equal(response.status, status, `${method} ${path}: ${JSON.stringify(result)}`);
    return result;
  }
  const lessonVersion = async () => (await get<Lesson>(`lessons/${lesson}`, teacherUser)).version;
  const form = new FormData();
  form.append('file', new Blob([pptx], {
    type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  }), '050G-synthetic.pptx');
  const queued = await write<ImportTask>('POST', `lessons/${lesson}/ppt-imports`, form, 202, await lessonVersion());
  child.stdin.write(JSON.stringify({ command: 'parse' }) + '\n');
  equal((await demoMessage()).worker_exit, 0);
  const imported = await get<ImportTask>(`ppt-imports/${queued.id}`, teacherUser);
  equal(imported.status, 'ready');
  const sourceFile = await get<FileMetadata>(`files/${imported.file_id}`, teacherUser);
  equal(sourceFile.sha256, exported.source_sha256);
  equal(sourceFile.size_bytes, exported.source_bytes);
  const { deck_id, deck_version } = imported;
  ok(deck_id && deck_version && imported.ppt_page_ids.length === 2);
  const deck = await get<Deck>(`lessons/${lesson}/ppt-pages?deck_id=${deck_id}&deck_version=${deck_version}&limit=100`, teacherUser);
  deepStrictEqual(deck.items.map(page => page.id), imported.ppt_page_ids);
  const [one, two] = deck.items;
  const refs = [];
  for (const [i, page] of deck.items.entries()) {
    const { quote, explanation } = terms[i];
    const region = page.regions.find(region => region.text.includes(quote));
    ok(region, `Missing source for ${quote}`);
    const coursePath = `courses/${course}`;
    const draft = await write<Term>('POST', `${coursePath}/terms`, {
      name: quote, explanation, english: '', code: '', aliases: [],
      sources: [{ ppt_page_id: page.id, deck_version, region_id: region.id, quote }],
    }, 201, (await get<{ version: number }>(coursePath, teacherUser)).version);
    const pending = await write<Term>('PATCH', `terms/${draft.id}`, { inclusion: 'included' }, 200, draft.version);
    const confirmed = await write<Term>('POST', `terms/${draft.id}/review`, { decision: 'confirmed' }, 200, pending.version);
    refs.push({ term_id: confirmed.id, term_version: confirmed.version });
  }
  const room = await write<Classroom>('POST', `lessons/${lesson}/classrooms`, {
    teacher_id: teacherUser, ppt_page_id: one.id, deck_id, deck_version, term_refs: refs,
  }, 201, await lessonVersion());
  const classroomPath = `classrooms/${room.id}`;
  const frozen = await get<Deck>(`${classroomPath}/deck`);
  equal(frozen.deck_id, deck_id);
  equal(frozen.deck_version, deck_version);
  deepStrictEqual(frozen.items, deck.items);
  const wrongPage = await fetch(base + `${classroomPath}/ppt-pages/demo045-page1`, {
    headers: { 'X-Development-User': studentUser },
  });
  equal(wrongPage.status, 404);
  const anonymous = await fetch(base + `${classroomPath}/ppt-pages/${one.id}`);
  equal(anonymous.status, 401);

  const assets = new Map<string, Buffer>();
  const sources: Record<string, string> = {};
  const mapping: Binding[] = [];
  for (const page of frozen.items) {
    equal(page.source_file_id, imported.file_id);
    const frame = exported.pages.find(image => image.page_number === page.page_number);
    ok(frame, `No export for page ${page.page_number}`);
    const bytes = await readFile(join(run, 'frames', frame.file));
    equal(hash(bytes), frame.sha256);
    const key = [page.deck_id, page.deck_version, page.id].map(encodeURIComponent).join('/');
    const src = `/__050g/frames/${key}.png`;
    assets.set(src, bytes);
    sources[key] = src;
    mapping.push({ ...frame, ppt_page_id: page.id, src, text: page.text });
  }
  evidence.binding = { owned_cluster, import_id: imported.id, source_file_id: imported.file_id, source_sha256: sourceFile.sha256,
    classroom_id: room.id, deck_id, deck_version, mapping };
  evidence.existingPageAcl = { wrongDeckPage: wrongPage.status, anonymous: anonymous.status };
  const oldMarker = '<small>当前展示冻结课件文本，未接入视频或课件图像。</small>';
  const textMarker = '<div className="student-ppt-text">';
  vite = await createServer({
    configFile: false, root: web, envDir: false,
    define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') },
    server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) },
    plugins: [{
      name: 'isolated-ppt-frames-050g', enforce: 'pre',
      transform(code, id) {
        if (!id.replaceAll('\\', '/').endsWith('/src/student/StudentClassroom.tsx')) return;
        for (const marker of [textMarker, oldMarker]) equal(code.split(marker).length, 2, 'Student view insertion point changed');
        return `import { PageFrame } from '../../tests/ppt-frames-050g/PageFrame.tsx';\n` +
          code.replace(textMarker, `{page && <PageFrame page={page} sources={${JSON.stringify(sources)}} />}${textMarker}`)
            .replace(oldMarker, '<small>保留冻结课件原文</small>');
      },
      configureServer(server) {
        // Only generated synthetic files from this run are available on this loopback test server.
        server.middlewares.use((req, res, next) => {
          if (!req.url?.startsWith('/__050g/frames/')) return next();
          const bytes = assets.get(req.url);
          res.setHeader('Cache-Control', 'no-store');
          if (!bytes) { res.statusCode = 404; return res.end(); }
          res.setHeader('Content-Type', 'image/png');
          res.end(bytes);
        });
      },
    }],
  });
  await vite.listen();
  const address = vite.httpServer!.address();
  ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  evidence.edge = browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1050 } });
  const student = await context.newPage(), teacher = await context.newPage();
  for (const page of [student, teacher]) {
    page.setDefaultTimeout(15000);
    page.on('pageerror', (error: Error) => pageErrors.push(error.message));
  }
  const open = (page: typeof student, user: string) => page.goto(`${origin}/?user=${user}&classroom=${room.id}`);
  const button = (name: string) => teacher.getByRole('button', { name, exact: true });
  const pane = student.locator('.student-main-pane');
  const frame = pane.locator('[data-frame-page]');
  const picture = pane.locator('img');
  const snapshot = () => get<Snapshot>(`${classroomPath}/snapshot`);
  async function visibleText(page: Page) {
    const text = pane.locator('.student-ppt-text');
    await pane.getByText(`PPT 文本 · 第 ${page.page_number} 页 / 2`, { exact: true }).waitFor();
    await text.getByText(terms[page.page_number - 1].quote).waitFor();
    equal(await text.innerText(), page.text);
    await student.getByRole('region', { name: `第 ${page.page_number} 页术语解释` })
      .getByText(terms[page.page_number - 1].explanation, { exact: true }).waitFor();
    await student.locator('.student-caption').getByText(caption, { exact: true }).waitFor();
    equal((await snapshot()).current_ppt_page_id, page.id);
  }
  async function ready(page: Page) {
    await visibleText(page);
    await pane.locator(`[data-frame-page="${page.id}"][data-frame-status="ready"] img`).waitFor();
    const expected = mapping.find(row => row.ppt_page_id === page.id)!;
    deepStrictEqual(await picture.evaluate((img: HTMLImageElement) =>
      [new URL(img.currentSrc).pathname, img.naturalWidth, img.naturalHeight]),
    [expected.src, expected.width, expected.height]);
  }
  await open(teacher, teacherUser);
  await button('开始课堂').click();
  await button('下一页').waitFor();
  await write('POST', `internal/${classroomPath}/captions`, { event_id: crypto.randomUUID(), text: caption }, 201);
  await open(student, studentUser);
  await student.getByRole('button', { name: '手语开', exact: true }).click();
  await ready(one);
  await student.screenshot({ path: join(run, 'student-1.png'), fullPage: true });
  await button('下一页').click();
  await ready(two);
  await student.screenshot({ path: join(run, 'student-2.png'), fullPage: true });

  // Delay page 1 on a real teacher-driven turn, then release it after page 2 is visible.
  const firstUrl = `${origin}${mapping[0].src}`;
  const releaseFirst = signal();
  const firstFinished = signal();
  await student.route(firstUrl, async (route: any) => {
    await releaseFirst.promise;
    try {
      await route.fulfill({ contentType: 'image/png', body: assets.get(mapping[0].src) });
    } finally { firstFinished.notify(); }
  }, { times: 1 });
  try {
    await Promise.all([student.waitForRequest(firstUrl), button('上一页').click()]);
    await visibleText(one);
    equal(await frame.getAttribute('data-frame-status'), 'loading');
    equal(await pane.locator('img:visible').count(), 0);

    await student.evaluate(() => {
      const trace: Sample[] = [];
      const sample = () => {
        const pane = document.querySelector('.student-main-pane');
        const container = pane?.querySelector<HTMLElement>('[data-frame-page]');
        const img = container?.querySelector('img');
        const state = { title: pane?.querySelector('.student-eyebrow')?.textContent ?? '',
          id: container?.dataset.framePage, visible: !!img?.getClientRects().length, src: img?.getAttribute('src') ?? undefined };
        if (JSON.stringify(state) !== JSON.stringify(trace.at(-1))) trace.push(state);
      };
      const observer = new MutationObserver(sample);
      observer.observe(document.querySelector('.student-player')!, { subtree: true, attributes: true, childList: true, characterData: true });
      sample();
      Object.assign(window, { frameTrace050G: trace, stopFrameTrace050G: () => observer.disconnect() });
    });
    await button('下一页').click();
    await ready(two);
    releaseFirst.notify();
    await firstFinished.promise;
    await student.evaluate(async () => {
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    });
    await ready(two);
    const trace: Sample[] = await student.evaluate(() => {
      const probe = window as Window & { frameTrace050G?: Sample[]; stopFrameTrace050G?(): void };
      probe.stopFrameTrace050G?.();
      return probe.frameTrace050G;
    });
    const index = trace.findIndex(state => state.id === two.id);
    ok(index > 0 && trace.at(-1)?.visible);
    ok(trace.slice(index).every(state => state.id === two.id && state.title.includes('第 2 页') && state.src === mapping[1].src));
    evidence.lateResponse = { releasedAfterPage2Ready: true, trace };
  } finally {
    releaseFirst.notify();
  }

  await readyAfterMissingPage();
  async function readyAfterMissingPage() {
    await button('上一页').click();
    await ready(one);
    const secondUrl = `${origin}${mapping[1].src}`;
    await student.route(secondUrl, (route: any) => route.fulfill({ status: 404 }), { times: 1 });
    const missing = student.waitForResponse((response: any) => response.url() === secondUrl && response.status() === 404);
    await button('下一页').click();
    await missing;
    await visibleText(two);
    await pane.locator(`[data-frame-page="${two.id}"][data-frame-status="missing"]`).waitFor({ state: 'attached' });
    equal(await pane.locator('img').count(), 0);
    await student.screenshot({ path: join(run, 'student-2-missing.png'), fullPage: true });
    evidence.missing = { status: 404, pageId: two.id, text: await pane.locator('.student-ppt-text').innerText(),
      caption, explanation: terms[1].explanation };
  }
  const batch = await get<EventBatch>(`${classroomPath}/events?after_seq=0`);
  const turns = batch.events.flatMap(event => event.type === 'page_changed' ? [event.payload.ppt_page_id] : []);
  deepStrictEqual(turns, [two.id, one.id, two.id, one.id, two.id]);
  evidence.turns = turns;
  deepStrictEqual(pageErrors, []);
  evidence.passed = true;
} finally {
  try {
    await browser?.close();
    await vite?.close();
  } finally {
    child.stdin.end();
    const [code] = await exited;
    const next = await lines.next();
    const cleanup = next.done ? {} : JSON.parse(next.value);
    evidence.cleanup = { exitCode: code, ...cleanup };
    await writeFile(join(run, 'browser.json'), JSON.stringify(evidence, null, 2));
    if (evidence.passed) ok(code === 0 && cleanup.api_stopped && cleanup.pg_stopped && !cleanup.data_retained);
  }
}
console.log(JSON.stringify(evidence));

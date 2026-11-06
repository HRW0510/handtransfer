import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import type { Classroom, Deck, ImportTask, Lesson, Page, Snapshot, Term, TermPack, TermSource, TermWriteBody } from '../src/shared/types.ts';
import { persistentProxy } from '../vite.config.ts';
import { startHarness } from './harness.ts';

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const web = local('../');
const results = resolve(process.env.BROWSER_RESULTS_DIR ?? local('../../docs/evidence/048J/'));
const python = local('../../server/.venv/Scripts/python.exe');
const fixture = local('../../server/spikes/pptx_import_050c/fixture.pptx');
const prefix = '/api/classroom/v1/';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
await mkdir(results, { recursive: true });

const child = spawn(python, ['-B', local('./persistent-demo-helper.py')], {
  cwd: web, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.resume();
const exited = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function demoMessage() {
  const line = await lines.next();
  ok(!line.done, 'Owned demo exited before responding');
  const value = JSON.parse(line.value);
  ok(!value.error, `Owned demo failed: ${value.error}`);
  return value;
}
async function command(command: string, fields: object = {}) {
  child.stdin.write(JSON.stringify({ command, ...fields }) + '\n');
  return demoMessage();
}

// Keep the actual OOXML shape coordinates. A has a distinct token and a genuinely blank second slide.
function pptxVariant(variant: 'A' | 'B') {
  return execFileSync(python, ['-B', '-c', String.raw`
from io import BytesIO
import re, sys, zipfile
buffer = BytesIO()
with zipfile.ZipFile(sys.argv[1]) as source, zipfile.ZipFile(buffer, 'w') as target:
    for entry in source.infolist():
        data = source.read(entry)
        if entry.filename in ('ppt/slides/slide1.xml', 'ppt/slides/slide2.xml'):
            first = entry.filename.endswith('slide1.xml')
            if sys.argv[2] == 'A':
                data = re.sub(rb'<a:t>[^<]+</a:t>', b'<a:t/>', data)
                if first:
                    data = data.replace(b'<a:t/>', b'<a:t>A_SCOPE_TOKEN</a:t>', 1)
            else:
                suffix = b' API' if first else b' loop()'
                index = data.rindex(b'</a:t>')
                data = data[:index] + suffix + data[index:]
        target.writestr(entry, data)
sys.stdout.buffer.write(buffer.getvalue())
`, fixture, variant], { windowsHide: true });
}

const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
const explanation = '放慢节奏，再完整做一遍同一个动作。';
const unknown = '缓慢重复';
const layouts: object[] = [], pageErrors: string[] = [], requests: object[] = [];
const writes: string[] = [];
const evidence: Record<string, unknown> = { layouts, pageErrors, requests };
let vite: ViteDevServer | undefined, browser: any, teacher: any, mock: Awaited<ReturnType<typeof startHarness>> | undefined;
let releaseLate: (() => void) | undefined;

try {
  const demo = await demoMessage();
  const { root_url: api, course: courseId, lesson: lessonA, classroom: roomA } = demo;
  ok(api && courseId && lessonA && roomA, 'Owned demo did not start');
  evidence.demo = { cluster: demo.owned_cluster, courseId, lessonA, roomA };
  const coursePath = `courses/${courseId}`, glossary = `${coursePath}/terms`;
  async function get<T>(path: string, user = 'teacher-010c'): Promise<T> {
    const response = await fetch(api + prefix + path, { headers: { 'X-Development-User': user } });
    ok(response.ok, `GET ${path}: ${response.status}`);
    return response.json();
  }
  async function seed<T>(method: 'POST' | 'PATCH', path: string, version: number, body: object, status = 200): Promise<T> {
    const response = await fetch(api + prefix + path, { method, body: JSON.stringify(body), headers: {
      'X-Development-User': 'teacher-010c', 'X-CSRF-Token': 'development-placeholder', 'Content-Type': 'application/json',
      'If-Match': `"${version}"`, 'Idempotency-Key': crypto.randomUUID(),
    } });
    equal(response.status, status, `${method} ${path}: ${response.status}`);
    return response.json();
  }
  async function seedTerm(name: string, fields: Partial<TermWriteBody>, state: 'candidate' | 'pending' | 'confirmed') {
    const parent = await get<{ version: number }>(coursePath);
    const draft = await seed<Term>('POST', glossary, parent.version,
      { name, english: '', code: '', aliases: [], sources: [], explanation: '048J 测试样板术语。', ...fields }, 201);
    if (state === 'candidate') return draft;
    const included = await seed<Term>('PATCH', `terms/${draft.id}`, draft.version, { inclusion: 'included' });
    if (state === 'pending') return included;
    return seed<Term>('POST', `terms/${draft.id}/review`, included.version, { decision: 'confirmed' });
  }
  function source(page: Page, quote: string): TermSource {
    const region = page.regions.find(region => region.text.includes(quote));
    ok(region, `Page ${page.page_number} is missing source ${quote}`);
    return { ppt_page_id: page.id, deck_version: page.deck_version, region_id: region.id, quote };
  }
  const roomResources = () => Promise.all(['snapshot', 'deck', 'term-pack'].map(path => get<any>(`classrooms/${roomA}/${path}`)));
  const baseline = await roomResources();
  vite = await createServer({ configFile: false, root: web, envDir: false,
    define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') },
    server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) } });
  await vite.listen();
  const address = vite.httpServer!.address();
  ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  evidence.edge = browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, permissions: ['clipboard-read', 'clipboard-write'] });
  async function newPage() {
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    page.on('pageerror', (error: Error) => pageErrors.push(error.message));
    return page;
  }
  teacher = await newPage();
  teacher.on('request', (request: any) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith(prefix) && request.method() !== 'GET') writes.push(`${request.method()} ${pathname}`);
  });
  function responseAt(path: string, status: number, method = 'GET') {
    return teacher.waitForResponse((response: any) => new URL(response.url()).pathname === prefix + path &&
      response.request().method() === method && response.status() === status);
  }
  async function record(response: any) {
    const url = new URL(response.url());
    const request = response.request();
    requests.push({ method: request.method(), path: url.pathname + url.search, status: response.status(),
      ifMatch: request.headers()['if-match'], requestId: response.headers()['x-request-id'] });
    return response.json();
  }
  async function capture(page: any, locator: any, name: string, width: number) {
    await page.setViewportSize({ width, height: 900 });
    const layout = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    ok(layout.scrollWidth <= width, `${name}/${width} overflow`);
    layouts.push({ name, ...layout });
    await locator.screenshot({ path: resolve(results, `${name}-${width}.png`) });
  }
  await teacher.goto(`${origin}/?user=teacher-010c&classroom=${roomA}`);
  const sourceUrl = teacher.url();
  await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await button(teacher, 'D 准备与修订').click();
  const coverage = teacher.getByRole('region', { name: '课件术语覆盖', exact: true });
  const candidates = coverage.getByRole('list', { name: '术语覆盖候选', exact: true });
  const check = button(coverage, '检查术语覆盖');
  const recheck = button(coverage, '重新检查术语覆盖');
  const target = teacher.getByLabel('备课目标课次', { exact: true });
  async function selectLesson(id: string) {
    const checked = responseAt(`lessons/${id}`, 200);
    await target.selectOption(id);
    equal((await record(await checked)).id, id);
    await teacher.getByTestId('preparation-lesson').filter({ hasText: id }).waitFor();
    equal(teacher.url(), sourceUrl);
    equal(await teacher.getByTestId('snapshot-lesson-id').innerText(), lessonA);
  }
  async function importDeck(id: string, variant: 'A' | 'B') {
    equal(await check.count(), 0);
    await teacher.getByLabel('选择 PPTX 文件', { exact: true }).setInputFiles({
      name: `048J-${variant}.pptx`, mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      buffer: pptxVariant(variant),
    });
    const accepted = responseAt(`lessons/${id}/ppt-imports`, 202, 'POST');
    await button(teacher, '上传并创建解析任务').click();
    const queued: ImportTask = await record(await accepted);
    equal(queued.lesson_id, id);
    const loaded = responseAt(`lessons/${id}/ppt-pages`, 200);
    const worker = await command('worker_once');
    equal(worker.worker_exit, 0);
    const deck: Deck = await record(await loaded);
    await teacher.getByTestId('pptx-verified-preview').waitFor();
    await check.waitFor();
    const ready = await get<ImportTask>(`ppt-imports/${queued.id}`);
    equal(ready.status, 'ready');
    equal(deck.items.length, 2);
    deepStrictEqual(deck.items.map(page => page.id), ready.ppt_page_ids);
    ok(deck.items.every(page => page.lesson_id === id && page.source_file_id === ready.file_id));
    return { worker, ready, deck };
  }
  async function checkGlossary(trigger: any) {
    const read = responseAt(glossary, 200);
    await trigger.click();
    await record(await read);
  }
  function candidate(name: string) {
    return candidates.locator(':scope > li').filter({ has: teacher.getByRole('heading', { name, exact: true }) });
  }
  async function expectHits(name: string, hits: { page: Page; quote: string; manual?: boolean }[]) {
    const row = candidate(name);
    await row.waitFor();
    const list = row.getByRole('list');
    const seen = await list.locator(':scope > li').evaluateAll((items: HTMLElement[]) => items.map(item => ({
      location: [...item.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim(),
      quote: item.querySelector('blockquote')?.textContent,
    })));
    deepStrictEqual(seen, hits.map(({ page, quote, manual }) => {
      const region = source(page, quote).region_id;
      const kind = page.regions.find(item => item.id === region)!.kind;
      return { location: `第 ${page.page_number} 页 · 区块 ${region}（${kind}） · ${manual ? '手动标记' : '自动命中'}`, quote };
    }));
    return { name, hits: hits.map(hit => ({ pageNumber: hit.page.page_number, ...source(hit.page, hit.quote), manual: !!hit.manual })) };
  }

  equal(await target.inputValue(), lessonA);
  const a = await importDeck(lessonA, 'A');
  equal(a.deck.items[1].regions.length, 0);
  await checkGlossary(check);
  await coverage.getByText('课件文字区块未命中当前课程术语。', { exact: true }).waitFor();
  await coverage.getByLabel('候选所在页').selectOption(a.deck.items[1].id);
  await coverage.getByText('本页没有可核对的文字区块。', { exact: true }).waitFor();
  const oldTerm = await seedTerm('A_SCOPE_TOKEN',
    { aliases: ['手掌向前'], sources: [source(a.deck.items[0], 'A_SCOPE_TOKEN')] }, 'confirmed');
  const signFixture = await command('seed_confirmed_sign', { term_id: oldTerm.id, version: oldTerm.version });
  deepStrictEqual((await get<Term>(`terms/${oldTerm.id}`)).sign_resource, signFixture);
  await checkGlossary(recheck);
  const oldLabel = 'A_SCOPE_TOKEN · v4';
  const oldHit = await expectHits(oldLabel, [{ page: a.deck.items[0], quote: 'A_SCOPE_TOKEN' }]);
  ok((await candidate(oldLabel).innerText()).includes('此课件可选用此术语版本'));

  await button(teacher, '新建课次').click();
  await teacher.getByLabel('课次标题', { exact: true }).fill('048J 备课课次 B');
  await teacher.getByLabel('预计分钟数', { exact: true }).fill('45');
  const createdLesson = responseAt(`${coursePath}/lessons`, 201, 'POST');
  await button(teacher, '创建课次（不切换）').click();
  const lessonB: Lesson = await record(await createdLesson);
  await teacher.getByText(/课次 v1 已持久化并通过当前 GET 核对/).waitFor();
  equal(lessonB.course_id, courseId);
  let lateReady!: (value: { status: number; names: string[] }) => void, lateDone!: () => void;
  const held = new Promise<{ status: number; names: string[] }>(resolve => { lateReady = resolve; });
  const release = new Promise<void>(resolve => { releaseLate = resolve; });
  const delivered = new Promise<void>(resolve => { lateDone = resolve; });
  const glossaryRoute = `**${prefix}${glossary}?*`;
  await teacher.route(glossaryRoute, async (route: any) => {
    try {
      const response = await route.fetch();
      const { items } = await response.json();
      lateReady({ status: response.status(), names: items.map((term: Term) => term.name) });
      await release;
      await route.fulfill({ response }).catch(() => {});
    } finally { lateDone(); }
  }, { times: 1 });
  const lateRequest = teacher.waitForRequest((request: any) => new URL(request.url()).pathname === prefix + glossary);
  await recheck.click();

import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer, type ViteDevServer } from 'vite';
import type { Classroom, Deck, ImportTask, Lesson, Page, Snapshot, Term, TermPack, TermRef } from '../src/shared/types.ts';
import { persistentProxy } from '../vite.config.ts';

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const web = local('../'), results = local('../../docs/evidence/048I/');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
await mkdir(results, { recursive: true });
const child = spawn(local('../../server/.venv/Scripts/python.exe'), ['-B', local('./student-page-explanations-048i-demo.py')],
  { cwd: web, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.resume();
const exited = once(child, 'exit');
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function demoMessage() {
  const next = await lines.next();
  ok(!next.done, 'Owned demo exited before responding');
  const result = JSON.parse(next.value);
  ok(!result.error, `Owned demo failed: ${result.error}`);
  return result;
}
async function command(value: object) {
  child.stdin.write(JSON.stringify(value) + '\n');
  return demoMessage();
}

let vite: ViteDevServer | undefined, browser: any;
const layouts: unknown[] = [], pageErrors: string[] = [], studentReads: string[] = [];
const evidence: Record<string, unknown> = { layouts, pageErrors, studentReads };
const title = (number: number) => `第 ${number} 页术语解释`;
const firstLabel = '手掌向前', secondLabel = '缓慢重复', sharedLabel = '动作';
const firstExplanation = '让手掌朝向身体前方，保持手腕自然。';
const secondExplanation = '放慢节奏，再做一遍同一个动作。';
const sharedExplanation = '用手和身体做出的可观察变化。';
const currentExplanation = '课程新版本：让掌心面向正前方。';

try {
  const demo = await demoMessage();
  const { root_url: api, lesson, course } = demo;
  evidence.cluster = demo.owned_cluster;
  const base = `${api}/api/classroom/v1/`;
  async function get<T>(path: string, user = 'teacher-010c'): Promise<T> {
    const response = await fetch(base + path, { headers: { 'X-Development-User': user } });
    ok(response.ok, `GET ${path}: ${response.status}`);
    return response.json();
  }
  async function write<T>(method: 'POST' | 'PATCH', path: string, version: number, body: object, status = 200): Promise<T> {
    const headers = new Headers({
      'X-Development-User': 'teacher-010c', 'X-CSRF-Token': 'development-placeholder',
      'If-Match': `"${version}"`, 'Idempotency-Key': crypto.randomUUID(),
    });
    if (!(body instanceof FormData)) headers.set('Content-Type', 'application/json');
    const response = await fetch(base + path, {
      method, headers, body: body instanceof FormData ? body : JSON.stringify(body),
    });
    equal(response.status, status, `${method} ${path}: ${response.status}`);
    return response.json();
  }
  const form = new FormData();
  form.append('file', new Blob([await readFile(local('../../server/spikes/pptx_import_050c/fixture.pptx'))],
    { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }), '048I.pptx');
  const lessonVersion = async () => (await get<Lesson>(`lessons/${lesson}`)).version;
  const queued = await write<ImportTask>('POST', `lessons/${lesson}/ppt-imports`, await lessonVersion(), form, 202);
  equal((await command({ command: 'parse' })).worker_exit, 0);
  const imported = await get<ImportTask>(`ppt-imports/${queued.id}`);
  equal(imported.status, 'ready');
  equal(imported.ppt_page_ids.length, 2);
  const deck = await get<Deck>(`lessons/${lesson}/ppt-pages?deck_id=${imported.deck_id}&deck_version=${imported.deck_version}&limit=100`);
  deepStrictEqual(deck.items.map(page => page.id), imported.ppt_page_ids);
  const [first, second] = deck.items;
  const source = (page: Page, quote: string) => {
    const region = page.regions.find(region => region.text.includes(quote));
    ok(region, `Missing source quote ${quote}`);
    return { ppt_page_id: page.id, deck_version: page.deck_version, region_id: region.id, quote };
  };
  async function approve(name: string, explanation: string, sources: Term['sources']) {
    const path = `courses/${course}`;
    const parent = await get<{ version: number }>(path);
    const draft = await write<Term>('POST', `${path}/terms`, parent.version,
      { name, explanation, sources, english: '', code: '', aliases: [] }, 201);
    const termPath = `terms/${draft.id}`;
    const pending = await write<Term>('PATCH', termPath, draft.version, { inclusion: 'included' });
    const confirmed = await write<Term>('POST', `${termPath}/review`, pending.version, { decision: 'confirmed' });
    equal(confirmed.explanation_review, 'confirmed');
    return { pending, confirmed };
  }
  const one = await approve(firstLabel, firstExplanation, [source(first, firstLabel)]);
  const two = await approve(secondLabel, secondExplanation, [source(second, secondLabel)]);
  const shared = await approve(sharedLabel, sharedExplanation, [source(first, sharedLabel), source(second, sharedLabel)]);
  const ref = (term: Term) => ({ term_id: term.id, term_version: term.version });
  const create = async (terms: TermRef[]) => write<Classroom>('POST', `lessons/${lesson}/classrooms`,
    await lessonVersion(), { teacher_id: 'teacher-010c', ppt_page_id: first.id, deck_id: imported.deck_id,
      deck_version: imported.deck_version, term_refs: terms }, 201);
  const room = await create([one.confirmed, two.confirmed, shared.confirmed].map(ref));
  const empty = await create([]), legacy = await create([]);
  const pack = (id: string) => get<TermPack>(`classrooms/${id}/term-pack`, 'student-010c');
  const snapshot = (id: string) => get<Snapshot>(`classrooms/${id}/snapshot`, 'student-010c');
  const frozen = await pack(room.id);
  deepStrictEqual(frozen.entries.map(entry => ({ term_id: entry.term_id, term_version: entry.term_version }))
    .sort((a, b) => a.term_id.localeCompare(b.term_id)), [one.confirmed, two.confirmed, shared.confirmed].map(ref)
    .sort((a, b) => a.term_id.localeCompare(b.term_id)));
  deepStrictEqual((await pack(empty.id)).entries, []);
  const rejected = await write<Term>('POST', `terms/${shared.confirmed.id}/review`, shared.confirmed.version, { decision: 'rejected' });
  const legacyEntries = [one.pending, rejected].map(term => ({ ...ref(term), explanation: term.explanation,
    explanation_review: term.explanation_review, sign_resource: term.sign_resource, sources: term.sources }));
  equal((await command({ command: 'legacy', room_id: legacy.id, entries: legacyEntries })).legacy_entries, 2);
  const legacyPack = await pack(legacy.id);
  deepStrictEqual(legacyPack.entries.map(entry => entry.explanation_review).sort(), ['pending', 'rejected']);
  evidence.rooms = { room: room.id, empty: empty.id, legacy: legacy.id };
  evidence.imported = imported;

  vite = await createServer({ configFile: false, root: web, envDir: false,
    define: { 'import.meta.env.VITE_CLASSROOM_MODE': JSON.stringify('persistent-development') },
    server: { host: '127.0.0.1', port: 0, proxy: persistentProxy(api) } });
  await vite.listen();
  const address = vite.httpServer!.address();
  ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  evidence.edge = browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const student = await context.newPage(), teacher = await context.newPage();
  for (const page of [student, teacher]) {
    page.setDefaultTimeout(20000);
    page.on('pageerror', (error: Error) => pageErrors.push(error.message));
  }
  student.on('request', (request: any) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/classroom/v1/')) studentReads.push(`${request.method()} ${path}`);
  });
  const connect = (page: any, user: string, id: string) => page.goto(`${origin}/?user=${user}-010c&classroom=${id}`);
  const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
  const panel = (number: number) => student.getByRole('region', { name: title(number), exact: true });
  const caption = student.locator('.student-caption').getByText('等待教师字幕', { exact: true });
  async function checkPage(page: Page, expected: { label: string; text: string }, absent: string) {
    const region = panel(page.page_number);
    await region.getByText(expected.text, { exact: true }).waitFor();
    await caption.waitFor();
    await student.locator('.student-main-pane .student-eyebrow')
      .getByText(`PPT 文本 · 第 ${page.page_number} 页 / 2`, { exact: true }).waitFor();
    equal(await button(region, expected.label).count(), 1);
    equal(await button(region, sharedLabel).count(), 1);
    equal(await region.getByText(sharedExplanation, { exact: true }).count(), 1);
    equal(await region.getByText('暂无已确认手语资源', { exact: true }).count(), 2);
    equal(await region.getByText(absent, { exact: true }).count(), 0);
    equal(await region.getByRole('listitem').count(), 2);
    const state = await snapshot(room.id);
    equal(state.current_ppt_page_id, page.id);
    deepStrictEqual(state.captions, []);
    return state;
  }
  async function checkLayout(name: string, capture = false) {
    for (const width of [1280, 390]) {
      await student.setViewportSize({ width, height: 900 });
      const layout = await student.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
      ok(layout.scrollWidth <= width, `${name}: horizontal overflow at ${width}`);
      layouts.push({ name, ...layout });
      if (capture) {
        if (width === 1280) await button(student, '复位小窗').click();
        await student.screenshot({ path: `${results}${name}-${width}.png`, fullPage: true });
      }
    }
  }
  await connect(student, 'student', room.id);
  await connect(teacher, 'teacher', room.id);
  await button(teacher, '开始课堂').click();
  await teacher.getByRole('button', { name: '下一页', exact: true }).waitFor();
  const updated = await write<Term>('PATCH', `terms/${one.confirmed.id}`, one.confirmed.version, { explanation: currentExplanation });
  const latest = await write<Term>('POST', `terms/${updated.id}/review`, updated.version, { decision: 'confirmed' });
  deepStrictEqual(await get<Term>(`terms/${latest.id}`), latest);
  await student.reload();
  evidence.page1 = await checkPage(first, { label: firstLabel, text: firstExplanation }, secondExplanation);
  equal(await student.getByText(currentExplanation, { exact: true }).count(), 0);
  const opener = button(panel(1), firstLabel);
  await opener.click();
  const card = student.getByRole('dialog', { name: '术语解释' });
  await card.getByText(firstExplanation, { exact: true }).waitFor();
  await student.keyboard.press('Escape');
  await card.waitFor({ state: 'hidden' });
  ok(await opener.evaluate((element: HTMLElement) => document.activeElement === element));
  await checkLayout('A-page-1', true);

  await button(teacher, '下一页').click();
  evidence.page2 = await checkPage(second, { label: secondLabel, text: secondExplanation }, firstExplanation);
  equal(await panel(1).count(), 0);
  await checkLayout('A-page-2', true);
  await button(teacher, '上一页').click();
  await checkPage(first, { label: firstLabel, text: firstExplanation }, secondExplanation);
  deepStrictEqual(await pack(room.id), frozen);
  evidence.versions = { frozen: one.confirmed.version, current: latest.version };
  evidence.frozen = frozen;
  evidence.legacyReviews = legacyPack.entries.map(entry => entry.explanation_review);

  for (const [name, id] of [['empty', empty.id], ['legacy-reviews', legacy.id]]) {
    await connect(student, 'student', id);
    await panel(1).getByText('本页暂无已确认的术语解释', { exact: true }).waitFor();
    equal(await panel(1).getByRole('listitem').count(), 0);
    for (const entry of legacyEntries) equal(await student.getByText(entry.explanation, { exact: true }).count(), 0);
    if (name === 'legacy-reviews') {
      for (const label of [firstLabel, sharedLabel]) {
        await student.locator('.student-terms').getByRole('button', { name: new RegExp(label) }).click();
        await card.getByText('该术语解释待确认', { exact: true }).waitFor();
        for (const entry of legacyEntries) equal(await card.getByText(entry.explanation, { exact: true }).count(), 0);
        await student.keyboard.press('Escape');
      }
    }
    await checkLayout(`A-${name}`);
  }
  deepStrictEqual(pageErrors, []);
  ok(studentReads.some(request => request === `GET /api/classroom/v1/classrooms/${room.id}/term-pack`));
  ok(studentReads.every(request => request.startsWith('GET ') && !request.includes('/terms/')));
  evidence.passed = true;
} finally {
  try {
    await browser?.close();
    await vite?.close();
  } finally {
    child.stdin.end();
    const [code] = await exited;
    const line = await lines.next();
    const cleanup = line.done ? {} : JSON.parse(line.value);
    evidence.cleanup = { exitCode: code, ...cleanup };
    await writeFile(`${results}browser-evidence.json`, JSON.stringify(evidence, null, 2));
    if (evidence.passed) {
      ok(code === 0 && cleanup.api_stopped && cleanup.pg_stopped && !cleanup.data_retained, 'Demo cleanup failed');
    }
  }
}
console.log(JSON.stringify({ passed: evidence.passed, layouts, pageErrors, cleanup: evidence.cleanup }));

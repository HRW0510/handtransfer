// 090B. Creates and removes only its own randomly named Compose project.
import { deepStrictEqual, equal, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Classroom, EventBatch, Feedback, ImportTask, List, Page, Quiz, Snapshot, Term, TermPack } from '../src/shared/types.ts';
import { checkDockerCaptions, captionInput } from './docker-demo-captions.ts';

const local = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const root = local('../../../');
const results = resolve(process.env.DEMO_090B_RESULTS_DIR ?? local('../test-results/090B/')) + sep;
const fixture = local('../../server/spikes/pptx_import_050c/fixture.pptx');
const project = 'cjj-090b-' + randomUUID().replaceAll('-', '');
const secrets = '.demo090a/' + project;
const probe = createServer();
await new Promise<void>((resolve, reject) => probe.once('error', reject).listen(0, '127.0.0.1', resolve));
const address = probe.address();
ok(address && typeof address !== 'string');
const port = String(address.port);
await new Promise<void>(resolve => probe.close(() => resolve()));
const env = { ...process.env, COMPOSE_FILE: local('../../../compose.yaml'), DEMO_WEB_PORT: port, DEMO_SECRET_DIR: secrets,
  CLASSROOM_DEV_CAPTION_INGEST: 'true' };
const run = (program: string, ...args: string[]) => execFileSync(program, args, {
  cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 600_000,
}).trim();
const compose = (...args: string[]) => run('docker', 'compose', '-p', project, ...args);
const localEndpoint = /^(npipe:\/\/\/\/\.\/pipe\/|unix:\/\/\/)/;
ok(localEndpoint.test(run('docker', 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')), 'Local Docker endpoint required');
ok(!process.env.DOCKER_HOST || localEndpoint.test(process.env.DOCKER_HOST), 'Local DOCKER_HOST required');
const projectLabel = `label=com.docker.compose.project=${project}`;
equal(run('docker', 'ps', '-aq', '--filter', projectLabel), '');
equal(run('docker', 'volume', 'ls', '--quiet', '--filter', projectLabel), '');
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const base = `http://127.0.0.1:${port}`, prefix = '/api/classroom/v1';
const errors: string[] = [];
const evidence: Record<string, unknown> = { project, base, errors };
const lesson = 'demo045-lesson';
const headers = { 'X-Development-User': 'teacher-010c' };
const pathFor = (path: string) => base + prefix + path;
const read = async <T = any>(path: string, user = 'teacher-010c'): Promise<T> => {
  const result = await fetch(pathFor(path), { headers: { 'X-Development-User': user }, signal: AbortSignal.timeout(5000) });
  ok(result.ok, `${path}: HTTP ${result.status}`);
  return result.json();
};
const seedFrom = (output: string) => JSON.parse(output.split(/\r?\n/).filter(line => line.startsWith('{"classroom":')).at(-1)!);
const seedLog = () => seedFrom(compose('logs', '--no-log-prefix', 'init'));
const readState = async (id: string) => {
  const { server_time, ...snapshot } = await read(`/classrooms/${id}/snapshot`);
  return snapshot;
};
const button = (page: any, name: string) => page.getByRole('button', { name, exact: true });
const audio = await captionInput();
const waitReady = async () => {
  for (let i = 0; i < 30; i++) {
    const response = await fetch(base + '/readiness', { signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (response?.ok && (await response.json()).status === 'ready') return;
    await delay(500);
  }
  throw new Error('Web proxy readiness did not recover');
};

async function checkUploadLimits() {
  const version = (await read(`/lessons/${lesson}`)).version;
  const writeHeaders = () => ({ ...headers, 'If-Match': `"${version}"`, 'X-CSRF-Token': 'development-placeholder', 'Idempotency-Key': randomUUID() });
  const upload = pathFor(`/lessons/${lesson}/ppt-imports`);
  async function oversized(size: number) {
    const bytes = new Uint8Array(size);
    bytes.set([80, 75, 3, 4]);
    const body = new FormData();
    body.append('file', new Blob([bytes]), 'limit-probe.pptx');
    return fetch(upload, { method: 'POST', headers: writeHeaders(), body, signal: AbortSignal.timeout(15000) });
  }
  const appLimit = await oversized(40 * 1024 ** 2 + 1);
  equal(appLimit.status, 413);
  equal((await appLimit.json()).error.code, 'FILE_TOO_LARGE');
  ok(appLimit.headers.get('x-request-id'));
  const proxyLimit = await oversized(41 * 1024 ** 2);
  equal(proxyLimit.status, 413);
  equal(proxyLimit.headers.get('x-request-id'), null);
  await proxyLimit.body?.cancel();

  const boundary = '090a-boundary';
  const started = Date.now();
  const slow = await new Promise<{ status?: number; body: string; elapsed: number }>((resolve, reject) => {
    const client = request(upload, { method: 'POST', headers: {
      ...writeHeaders(), 'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Transfer-Encoding': 'chunked',
    } }, response => {
      const elapsed = Date.now() - started;
      clearInterval(trickle);
      response.setEncoding('utf8');
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => { resolve({ status: response.statusCode, body, elapsed }); client.destroy(); });
      response.on('error', reject);
    });
    const deadline = setTimeout(() => client.destroy(new Error('Upload receive deadline was not enforced')), 45_000);
    const trickle = setInterval(() => client.write(Buffer.alloc(1024)), 1000);
    client.on('error', reject);
    client.on('close', () => { clearTimeout(deadline); clearInterval(trickle); });
    client.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.pptx"\r\n\r\nPK\x03\x04`);
  });
  equal(slow.status, 400);
  equal(JSON.parse(slow.body).error.code, 'BAD_REQUEST');
  ok(slow.elapsed >= 25_000 && slow.elapsed < 42_000, `Unexpected receive deadline ${slow.elapsed} ms`);
  equal((await read(`/lessons/${lesson}`)).version, version);
  return { appLimit: 413, proxyLimit: 413, receiveTimeout: slow };
}

let browser: any;
await mkdir(results, { recursive: true });
try {
  const startup = run('pwsh', '-NoProfile', '-File', 'platform/deploy/090a/start-demo.ps1', '-Project', project, '-Port', port);
  const links = Object.fromEntries(startup.split(/\r?\n/).flatMap(line => {
    const match = /^(Teacher|Student) (http:\/\/\S+)$/.exec(line);
    return match ? [[match[1], match[2]]] : [];
  }));
  const seed = seedLog(), cid = seed.classroom;
  equal(seed.migration, '050h_001');
  ok(/^050d-[a-f0-9]{32}-$/.test(seed.storage_scope));
  for (const [role, user] of [['Teacher', 'teacher-010c'], ['Student', 'student-010c']]) {
    const url = new URL(links[role]);
    equal(url.origin, base);
    equal(url.searchParams.get('classroom'), cid);
    equal(url.searchParams.get('user'), user);
  }
  evidence.seed = seed;
  evidence.ps = compose('ps', '-a', '--format', 'json');
  evidence.engine = run('docker', 'version', '--format', '{{.Server.Version}}');
  evidence.compose = run('docker', 'compose', 'version', '--short');
  for (const service of ['db', 'api']) {
    equal(run('docker', 'inspect', '--format', '{{.State.Health.Status}}', compose('ps', '-q', service)), 'healthy');
  }
  equal(run('docker', 'inspect', '--format', '{{.State.Status}}', compose('ps', '-q', 'worker')), 'running');

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  evidence.edge = await browser.version();
  const page = async () => {
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: 1280, height: 1000 } });
    const tab = await context.newPage();
    tab.setDefaultTimeout(35_000);
    tab.on('pageerror', (error: Error) => errors.push(error.message));
    return tab;
  };
  const teacher = await page(), student = await page();
  const probeOldQuiz = process.env.DEMO_090B_PROBE_OLD_QUIZ === '1';
  const publishRequests: { path: string; body: { quiz_id: string; quiz_version: number }; ifMatch: string }[] = [];
  function observePublishes(tab: any) {
    tab.on('request', (request: any) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && path.endsWith('/quizzes/publish')) {
        publishRequests.push({ path, body: request.postDataJSON(), ifMatch: request.headers()['if-match'] });
      }
    });
  }
  observePublishes(teacher);
  evidence.publishRequests = publishRequests;
  const capture = (tab: any, label: string) => tab.screenshot({ path: results + label + '.png', fullPage: true });
  const writes: unknown[] = [];
  evidence.writes = writes;
  async function write<T = any>(tab: any, method: string, path: string, status: number, click: () => Promise<void>): Promise<T> {
    const [result] = await Promise.all([
      tab.waitForResponse((r: any) => r.request().method() === method && r.url() === pathFor(path)),
      click(),
    ]);
    const requestId = result.headers()['x-request-id'];
    const body = await result.json();
    writes.push({ method, path, status: result.status(), requestId, ifMatch: result.request().headers()['if-match'],
      ...(result.ok() ? {} : { error: body.error }) });
    equal(result.status(), status, path);
    ok(requestId, 'Upstream request ID must survive the proxy');
    return body;
  }
  const post = <T = any>(tab: any, path: string, status: number, click: () => Promise<void>) => write<T>(tab, 'POST', path, status, click);
  await teacher.goto(links.Teacher);
  await student.goto(links.Student);
  await teacher.getByText('Fictional source 1', { exact: true }).waitFor();
  const studentBody = (text: string) => student.locator('.student-ppt-text').getByText(text, { exact: true });
  await studentBody('Fictional source 1').waitFor();
  await capture(teacher, 'teacher-seed');
  await capture(student, 'student-seed');
  const classroomPath = `/classrooms/${cid}`;
  await post(teacher, classroomPath + '/start', 200, () => button(teacher, '开始课堂').click());
  await post(teacher, classroomPath + '/page', 200, () => button(teacher, '下一页').click());
  await studentBody('Fictional source 2').waitFor();
  await post(teacher, classroomPath + '/quizzes/publish', 200, () => button(teacher, '发布小测').click());
  await student.getByTestId('student-quiz').getByText('Fictional quiz', { exact: true }).waitFor();
  await capture(student, 'student-quiz');
  await post(teacher, classroomPath + '/quizzes/close', 200, () => button(teacher, '结束小测').click());
  await studentBody('Fictional source 2').waitFor();
  await button(student, '课堂反馈').click();
  await student.getByLabel('反馈类型', { exact: true }).selectOption('other');
  await student.getByLabel('反馈内容（1–1000字）').fill('090A 复验：学生已看到翻页和小测。');
  const feedback = await post(student, classroomPath + '/feedback', 201, () => button(student, '提交反馈').click());
  equal(feedback.ppt_page_id, 'demo045-page2');

  const uploads = `/lessons/${lesson}/ppt-imports`;
  const openPrepare = async () => {
    await button(teacher, 'D 准备与修订').click();
    await teacher.getByRole('heading', { name: 'PPTX 上传与解析预览' }).waitFor();
  };
  const upload = async () => {
    await teacher.getByLabel('选择 PPTX 文件', { exact: true }).setInputFiles(fixture);
    const task = await post<ImportTask>(teacher, uploads, 202, () => button(teacher, '上传并创建解析任务').click());
    equal(task.status, 'queued');
    return task;
  };
  await openPrepare();
  const queued = await upload();
  await teacher.getByTestId('pptx-verified-preview').waitFor();
  const ready = await read<ImportTask>(`/ppt-imports/${queued.id}`);
  equal(ready.status, 'ready');
  equal(ready.ppt_page_ids.length, 2);
  const file = await read(`/files/${ready.file_id}`);
  const fixtureBytes = await readFile(fixture);
  equal(file.sha256, createHash('sha256').update(fixtureBytes).digest('hex'));
  equal(file.size_bytes, fixtureBytes.length);
  equal(await teacher.getByTestId('pptx-source-name').innerText(), file.filename);
  const firstText = '第一课：动作方向\n手掌向前';
  await teacher.getByText(firstText, { exact: true }).waitFor();
  await teacher.getByRole('button', { name: /第 2 页 · 第二课：动作节奏/ }).click();
  const chinese = '第二课：动作节奏\n缓慢重复';
  await teacher.getByText(chinese, { exact: true }).waitFor();
  await capture(teacher, 'pptx-ready');
  const oldQuiz = (await read<List<Quiz>>(classroomPath + '/quizzes')).items.find(quiz => quiz.title === 'Fictional quiz' && quiz.version === 1)!;
  deepStrictEqual(oldQuiz.ppt_page_ids, ['demo045-page1']);
  if (probeOldQuiz) {
    await button(teacher, 'C 授课').click();
    await teacher.getByLabel('选择小测版本', { exact: true }).selectOption({ label: 'Fictional quiz · v1' });
    await teacher.getByText('所选版本的全部关联页均在当前课堂冻结课件中。', { exact: true }).waitFor();
    await post(teacher, classroomPath + '/quizzes/publish', 200, () => button(teacher, '发布小测').click());
    await student.getByTestId('student-quiz').getByText('Fictional quiz', { exact: true }).waitFor();
    await capture(teacher, 'teacher-old-quiz-original-classroom');
    await post(teacher, classroomPath + '/quizzes/close', 200, () => button(teacher, '结束小测').click());
    await button(teacher, 'D 准备与修订').click();
  }
  const original = await readState(cid);
  ok(ready.deck_id && ready.deck_version);
  const deckQuery = new URLSearchParams({ deck_id: ready.deck_id, deck_version: String(ready.deck_version) });
  const imported = await read<List<Page>>(`/lessons/${lesson}/ppt-pages?${deckQuery}`);
  deepStrictEqual(imported.items.map(page => page.id), ready.ppt_page_ids);
  const [first, second] = imported.items;
  const termName = '缓慢重复', explanation = '放慢节奏，再完整做一遍同一个动作。';
  const region = second.regions.find(item => item.text.includes(termName));
  ok(region);
  const source = { ppt_page_id: second.id, deck_version: second.deck_version, region_id: region.id, quote: termName };
  const coverage = teacher.getByRole('region', { name: '课件术语覆盖', exact: true });
  await button(coverage, '检查术语覆盖').click();
  await coverage.getByText('课件文字区块未命中当前课程术语。', { exact: true }).waitFor();
  await coverage.getByLabel('候选所在页').selectOption(second.id);
  await coverage.getByLabel('候选所在区块').selectOption(region.id);
  await coverage.getByLabel('候选引文', { exact: true }).fill(termName);
  await button(coverage, '标记候选').click();
  const candidate = (name: string) => coverage.getByRole('list', { name: '术语覆盖候选' }).locator(':scope > li')
    .filter({ has: teacher.getByRole('heading', { name, exact: true }) });
  await candidate(termName).getByText(`第 2 页 · 区块 ${region.id}（${region.kind}） · 手动标记`, { exact: false }).waitFor();
  await capture(teacher, 'teacher-manual-coverage');

  await button(teacher, '课程术语').click();
  await button(teacher, '新建术语').click();
  const sourceTarget = teacher.getByTestId('term-source-target');
  const targetValue = await sourceTarget.locator('option').filter({ hasText: '本次导入课件' }).getAttribute('value');
  ok(targetValue);
  await sourceTarget.selectOption(targetValue);
  await teacher.getByLabel('术语名称', { exact: true }).fill(termName);
  await teacher.getByLabel('专业解释', { exact: true }).fill(explanation);
  await button(teacher, '新增本次导入课件来源').click();
  await teacher.getByLabel('来源页与区块 1', { exact: true }).selectOption(`${second.id}\0${region.id}`);
  await teacher.getByLabel('原文引文 1', { exact: true }).fill(termName);
  const draft = await post<Term>(teacher, `/courses/${original.course_id}/terms`, 201, () => button(teacher, '保存术语新版本').click());
  await teacher.getByText(/术语 v1 已持久化并通过指定版本 GET 核对/).waitFor();
  equal(draft.inclusion, 'candidate');
  await teacher.getByLabel('收录状态', { exact: true }).selectOption('included');
  const included = await write<Term>(teacher, 'PATCH', `/terms/${draft.id}`, 200, () => button(teacher, '保存术语新版本').click());
  await teacher.getByText(/术语 v2 已持久化并通过指定版本 GET 核对/).waitFor();
  equal(included.explanation_review, 'pending');
  const term = await post<Term>(teacher, `/terms/${draft.id}/review`, 200, () => button(teacher, `确认专业解释 ${draft.id}`).click());
  await teacher.getByText(/术语 v3 的专业解释审核已持久化并核对/).waitFor();
  equal(term.version, 3);
  equal(term.explanation_review, 'confirmed');
  deepStrictEqual(term.sources, [source]);
  evidence.term = { draft, included, term };

  await button(teacher, '课件与课堂').click();
  await button(coverage, '检查术语覆盖').click();
  const termLabel = `${termName} · v${term.version}`;
  await candidate(termLabel).getByText(`第 2 页 · 区块 ${region.id}（${region.kind}） · 自动命中`, { exact: false }).waitFor();
  ok((await candidate(termLabel).innerText()).includes('此课件可选用此术语版本'));
  await capture(teacher, 'teacher-reviewed-coverage');
  await button(teacher, '读取课程术语（仅 GET）').click();
  await teacher.getByRole('checkbox', { name: termLabel, exact: true }).check();
  await teacher.getByLabel('初始页', { exact: true }).selectOption(first.id);
  await teacher.getByRole('checkbox', { name: '我确认冻结以上术语版本及初始页', exact: true }).check();
  const newRoom = await post<Classroom>(teacher, `/lessons/${lesson}/classrooms`, 201, () => button(teacher, '创建未开课课堂').click());
  ok(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(newRoom.id));
  ok(newRoom.id !== cid);
  await teacher.getByText(/创建成功 · 未开课/).waitFor();
  equal(await teacher.getByTestId('created-classroom-id').innerText(), newRoom.id);
  const teacherLink = teacher.getByRole('link', { name: '进入新课堂' });
  const newTeacherLink = new URL(await teacherLink.getAttribute('href'), base).href;
  await button(teacher, '复制学生连接链接').click();
  await teacher.getByText('已复制学生连接链接', { exact: true }).waitFor();
  const newStudentLink = await teacher.evaluate(() => navigator.clipboard.readText());
  for (const [href, user] of [[newTeacherLink, 'teacher-010c'], [newStudentLink, 'student-010c']]) {
    const url = new URL(href);
    equal(url.origin, base);
    equal(url.searchParams.get('classroom'), newRoom.id);
    equal(url.searchParams.get('user'), user);
  }
  await student.goto(newStudentLink);
  await teacherLink.click();
  equal(teacher.url(), newTeacherLink);
  equal(student.url(), newStudentLink);
  await teacher.getByText(firstText, { exact: true }).waitFor();
  await studentBody(firstText).waitFor();
  await capture(teacher, 'teacher-new');
  await capture(student, 'student-new');
  const created = await readState(newRoom.id);
  equal(created.lesson_id, lesson);
  equal(created.status, 'not_started');
  equal(created.version, 0);
  equal(created.last_seq, 0);
  equal(created.current_ppt_page_id, first.id);
  const roomPath = `/classrooms/${newRoom.id}`;
  const studentRead = <T>(suffix: string) => read<T>(roomPath + suffix, 'student-010c');
  const pack = await studentRead<TermPack>('/term-pack');
  deepStrictEqual(pack.entries, [{ term_id: term.id, term_version: term.version, explanation,
    explanation_review: 'confirmed', sign_resource: term.sign_resource, sources: [source] }]);
  evidence.browser = { links, queued, ready, file, seedFeedback: feedback, newRoom, created, pack, newTeacherLink, newStudentLink };

  const pageTerms = (number: number) => student.getByRole('region', { name: `第 ${number} 页术语解释`, exact: true });
  await pageTerms(1).getByText('本页暂无已确认的术语解释', { exact: true }).waitFor();
  await post(teacher, roomPath + '/start', 200, () => button(teacher, '开始课堂').click());
  await student.getByText('课堂进行中', { exact: true }).waitFor();
  await checkDockerCaptions({ audio, base, roomId: newRoom.id, teacher, student, first, second, evidence,
    snapshot: () => studentRead<Snapshot>('/snapshot'), events: () => studentRead<EventBatch>('/events?after_seq=0'),
    webLogs: () => compose('logs', '--no-log-prefix', 'web'), capture: label => capture(student, label) });
  await studentBody(chinese).waitFor();
  await pageTerms(2).getByText(explanation, { exact: true }).waitFor();
  await capture(student, 'student-page-2-explanation');
  await post(teacher, roomPath + '/page', 200, () => button(teacher, '上一页').click());
  await studentBody(firstText).waitFor();
  await pageTerms(1).getByText('本页暂无已确认的术语解释', { exact: true }).waitFor();
  equal(await student.getByText(explanation, { exact: true }).count(), 0);
  await capture(student, 'student-return-page-1');

  const quizPicker = teacher.getByLabel('选择小测版本', { exact: true });
  const roomPublishes = () => publishRequests.filter(request => request.path === prefix + roomPath + '/quizzes/publish');
  const publishButton = button(teacher, '发布小测');
  if (probeOldQuiz) {
    await quizPicker.selectOption({ label: 'Fictional quiz · v1' });
    const warning = teacher.getByText(/此小测版本关联其他课件/);
    await warning.waitFor();
    const before = await readState(newRoom.id);
    equal(before.active_quiz_id, null);
    equal(before.active_publication_id, null);
    equal(await publishButton.isDisabled(), true);
    await publishButton.evaluate((element: HTMLButtonElement) => element.click());
    await capture(teacher, 'teacher-old-quiz-blocked');
    const after = await readState(newRoom.id);
    deepStrictEqual(after, before);
    equal(roomPublishes().length, 0);
    evidence.oldQuizProbe = {
      publishPostCount: 0, reason: await warning.innerText(), quiz: oldQuiz,
      before: { activeQuiz: before.active_quiz_id, version: before.version, lastSeq: before.last_seq },
      after: { activeQuiz: after.active_quiz_id, version: after.version, lastSeq: after.last_seq },
    };
    await button(teacher, '前往 D 小测准备').click();
    await teacher.getByText(/正在只读预览.*关联页 demo045-page1/).waitFor();
    await capture(teacher, 'teacher-old-quiz-preview');
    await button(teacher, '编辑当前版本').click();
    await button(teacher, '从草稿移除关联页 demo045-page1').click();
    await button(teacher, '新增跟练步骤').click();
  } else {
    await button(teacher, 'D 准备与修订').click();
    await button(teacher, '小测准备').click();
    await button(teacher, '新建小测').click();
  }
  const quizTitle = '090B 动作方向跟练';
  await teacher.getByLabel('小测标题', { exact: true }).fill(quizTitle);
  await teacher.getByLabel('小测说明', { exact: true }).fill('根据当前课件跟练');
  await teacher.getByLabel('小测正文', { exact: true }).fill('保持手掌向前，做一次动作。');
  await teacher.getByLabel('跟练步骤 1', { exact: true }).fill('检查手掌方向');
  await teacher.getByRole('checkbox', { name: /第 1 页 · 第一课/ }).check();
  const saveQuiz = () => button(teacher, '保存为新版本（不发布）').click();
  const quiz = probeOldQuiz
    ? await write<Quiz>(teacher, 'PATCH', `/quizzes/${oldQuiz.id}`, 200, saveQuiz)
    : await post<Quiz>(teacher, `/lessons/${lesson}/quizzes`, 201, saveQuiz);
  if (probeOldQuiz) {
    equal(quiz.id, oldQuiz.id);
    equal(quiz.version, oldQuiz.version + 1);
    deepStrictEqual((await read<List<Quiz>>(roomPath + '/quizzes')).items.find(item => item.id === oldQuiz.id && item.version === 1), oldQuiz);
    const seedEvents = await read<EventBatch>(classroomPath + '/events?after_seq=0');
    const originalQuiz = seedEvents.events.filter(event => event.type === 'quiz_published').at(-1)?.payload.quiz;
    deepStrictEqual(originalQuiz, oldQuiz);
  }
  await teacher.getByText(new RegExp(`小测 v${quiz.version} 已持久化并通过指定版本 GET 核对`)).waitFor();
  equal(quiz.lesson_id, lesson);
  deepStrictEqual(quiz.ppt_page_ids, [first.id]);
  if (probeOldQuiz) await capture(teacher, 'teacher-relinked-quiz-saved');
  await button(teacher, 'C 授课').click();
  await quizPicker.selectOption({ label: `${quiz.title} · v${quiz.version}` });
  await post(teacher, roomPath + '/quizzes/publish', 200, () => button(teacher, '发布小测').click());
  const studentQuiz = student.getByTestId('student-quiz');
  await studentQuiz.getByRole('heading', { name: quizTitle, exact: true }).waitFor();
  await studentQuiz.getByText('检查手掌方向', { exact: false }).waitFor();
  await capture(student, 'student-quiz-B');
  await capture(teacher, 'teacher-published-quiz');
  await post(teacher, roomPath + '/quizzes/close', 200, () => button(teacher, '结束小测').click());
  await studentQuiz.waitFor({ state: 'detached' });
  await student.getByTestId('student-mode').getByText('A · 现场学习', { exact: true }).waitFor();
  await studentBody(firstText).waitFor();
  equal(roomPublishes().length, 1);
  deepStrictEqual(roomPublishes()[0].body, { quiz_id: quiz.id, quiz_version: quiz.version });
  if (probeOldQuiz) await capture(student, 'student-quiz-closed-A');
  await button(student, '课堂反馈').click();
  await student.getByText(`关联课件页：${first.id}`, { exact: true }).waitFor();
  await student.getByLabel('反馈类型', { exact: true }).selectOption('other');
  const feedbackText = '090B 跟练已完成，请再示范第 1 页的手掌方向。';
  await student.getByLabel('反馈内容（1–1000字）').fill(feedbackText);
  const submitted = await post<Feedback>(student, roomPath + '/feedback', 201, () => button(student, '提交反馈').click());
  equal(submitted.classroom_id, newRoom.id);
  equal(submitted.author_id, 'student-010c');
  equal(submitted.ppt_page_id, first.id);
  equal(submitted.status, 'open');
  await student.getByText('反馈已提交至本机 PostgreSQL 开发实例。', { exact: true }).waitFor();
  await capture(student, 'student-feedback');
  await button(teacher, 'D 准备与修订').click();
  await button(teacher, '课后修订').click();
  const feedbackCard = teacher.getByRole('article').filter({ hasText: feedbackText });
  await feedbackCard.getByRole('heading', { name: '其他反馈 · 待处理' }).waitFor();
  const resolution = '已核对第 1 页，安排再次示范。';
  await feedbackCard.getByLabel(`处理说明 ${submitted.id}`).fill(resolution);
  const [resolved, feedbackReadback] = await Promise.all([
    write<Feedback>(teacher, 'PATCH', `/feedback/${submitted.id}`, 200, () => button(teacher, `确认处理 ${submitted.id}`).click()),
    teacher.waitForResponse((r: any) => r.ok() && r.request().method() === 'GET' && new URL(r.url()).pathname === prefix + roomPath + '/feedback'),
  ]);
  deepStrictEqual((await feedbackReadback.json()).items, [resolved]);
  await feedbackCard.getByText(`实际处理说明：${resolution} · 处理人 teacher-010c`, { exact: true }).waitFor();
  equal(resolved.status, 'resolved');
  equal(resolved.resolved_by, 'teacher-010c');
  equal(resolved.resolution, resolution);
  equal(resolved.version, submitted.version + 1);
  equal(resolved.classroom_id, newRoom.id);
  equal(resolved.ppt_page_id, first.id);
  await capture(teacher, 'teacher-feedback-resolved');
  await button(teacher, 'C 授课').click();
  teacher.once('dialog', (dialog: any) => dialog.accept());
  await post(teacher, roomPath + '/end', 200, () => button(teacher, '结束课堂').click());
  await student.locator('.student-meta').getByText('课堂已结束', { exact: true }).waitFor();
  await capture(student, 'student-ended');
  const ended = await readState(newRoom.id);
  equal(ended.classroom_id, newRoom.id);
  equal(ended.status, 'ended');
  equal(ended.current_ppt_page_id, first.id);
  equal(ended.active_quiz_id, null);
  equal(ended.active_publication_id, null);
  const { events } = await studentRead<EventBatch>('/events?after_seq=0');
  deepStrictEqual(events.map(event => event.type), ['classroom_started', 'caption_appended', 'page_changed', 'caption_appended',
    'page_changed', 'quiz_published', 'quiz_closed', 'classroom_ended']);
  deepStrictEqual(events.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
  ok(events.every(event => event.classroom_id === newRoom.id));
  const published = events.find(event => event.type === 'quiz_published')!;
  const closed = events.find(event => event.type === 'quiz_closed')!;
  const quizContent = ({ created_at, updated_at, ...saved }: Quiz) => saved;
  deepStrictEqual(quizContent(published.payload.quiz), quizContent(quiz));
  equal(closed.payload.publication_id, published.payload.publication_id);
  equal(closed.payload.reason, 'teacher_closed');
  equal(ended.last_seq, events.at(-1)?.seq);
  evidence.mainFlow = { quiz, submitted, resolved, feedbackReadbackRequestId: feedbackReadback.headers()['x-request-id'], ended, events };
  evidence.limits = await checkUploadLimits();

  async function verifyRetained() {
    deepStrictEqual(await readState(cid), original);
    deepStrictEqual(await readState(newRoom.id), ended);
    deepStrictEqual((await read<List<Feedback>>(roomPath + '/feedback')).items, [resolved]);
    deepStrictEqual(await studentRead<TermPack>('/term-pack'), pack);
    const saved = (await read(classroomPath + '/feedback')).items.find((item: any) => item.id === feedback.id);
    deepStrictEqual(saved, feedback);
  }
  compose('stop');
  compose('up', '-d');
  await waitReady();
  await verifyRetained();
  compose('stop', 'worker');
  await teacher.goto(links.Teacher);
  await teacher.getByText('Fictional source 2', { exact: true }).waitFor();
  await openPrepare();
  const pending = await upload();
  equal((await read(`/ppt-imports/${pending.id}`)).status, 'queued');
  const dbBefore = compose('ps', '-q', 'db');
  compose('up', '-d', '--force-recreate', 'db', 'init', 'api', 'web');
  const dbAfter = compose('ps', '-q', 'db');
  ok(dbBefore && dbAfter && dbBefore !== dbAfter, 'Database container was not replaced');
  await waitReady();
  deepStrictEqual(seedLog(), seed);
  await verifyRetained();
  equal((await read(`/ppt-imports/${pending.id}`)).status, 'queued');
  compose('up', '-d', '--force-recreate', '--no-deps', 'worker');
  let finalTask;
  for (let i = 0; i < 60; i++) {
    finalTask = await read(`/ppt-imports/${pending.id}`);
    if (['ready', 'failed'].includes(finalTask.status)) break;
    await delay(500);
  }
  equal(finalTask.status, 'ready', JSON.stringify(finalTask));
  equal(finalTask.ppt_page_ids.length, 2);
  const preservedFile = await read(`/files/${finalTask.file_id}`);
  equal(preservedFile.sha256, file.sha256);
  const beforeRerun = await read(`/lessons/${lesson}`);
  deepStrictEqual(seedFrom(compose('run', '--rm', '--no-deps', 'init')), seed);
  deepStrictEqual(await read(`/lessons/${lesson}`), beforeRerun);
  await verifyRetained();
  evidence.recreation = { dbBefore, dbAfter, pending, finalTask, preservedFile, seed, feedbackPreserved: true };
  deepStrictEqual(errors, []);
  evidence.passed = true;
} catch (error) {
  evidence.failure = (error as Error).stack;
  throw error;
} finally {
  try {
    await browser?.close();
  } finally {
    try {
      compose('down', '--volumes', '--rmi', 'local');
      for (const name of ['admin-password', 'runtime-password']) {
        await unlink(local(`../../../${secrets}/${name}`)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
      await rmdir(local(`../../../${secrets}`)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      const cleanup = {
        containers: run('docker', 'ps', '-aq', '--filter', projectLabel),
        volumes: run('docker', 'volume', 'ls', '--quiet', '--filter', projectLabel),
        networks: run('docker', 'network', 'ls', '--quiet', '--filter', projectLabel),
        secretDirectoryAbsent: await access(local(`../../../${secrets}`)).then(() => false, error => {
          if (error.code !== 'ENOENT') throw error;
          return true;
        }),
      };
      evidence.cleanup = cleanup;
      deepStrictEqual(cleanup, { containers: '', volumes: '', networks: '', secretDirectoryAbsent: true });
    } finally {
      await writeFile(results + 'docker-demo-090B-evidence.json', JSON.stringify(evidence, null, 2));
    }
  }
}

// Unified-root real Edge acceptance. A single deck read is intercepted for fault injection.
import { mkdir, writeFile } from 'node:fs/promises';
import { preview } from 'vite';
import { mockProxy } from '../vite.config.ts';
import { startHarness } from './harness.ts';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
const h = await startHarness();
let browser: any, built: Awaited<ReturnType<typeof preview>> | undefined;
const checks: string[] = [], errors: string[] = [], layouts: unknown[] = [];
function ensure(value: unknown, message: string) { if (!value) throw new Error(message); }
try {
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const teacher = await context.newPage(), student = await context.newPage();
  for (const p of [teacher, student]) { p.setDefaultTimeout(15000); p.on('pageerror', (e: Error) => errors.push(e.message)); }
  const headers = { 'X-Mock-User': 'teacher-demo' };
  const get = async (path: string) => (await context.request.get(h.origin + '/api/classroom/v1/' + path, { headers })).json();
  const snapshot = () => get('classrooms/class-demo/snapshot');
  async function drive(action: string, data: object) {
    const s = await snapshot();
    const r = await context.request.post(h.origin + '/api/classroom/v1/classrooms/class-demo/' + action, { headers: { ...headers, 'If-Match': `"${s.version}"`, 'Idempotency-Key': crypto.randomUUID() }, data });
    ensure(r.ok(), 'Mock driver failed');
  }
  const button = (p: any, name: string) => p.getByRole('button', { name, exact: true });
  async function capture(p: any, screen: string, width: number) {
    await p.setViewportSize({ width, height: 1000 });
    await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const layout = await p.evaluate(() => { const s = getComputedStyle(document.querySelector('main')!); return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, mainMargin: s.marginTop, mainMaxWidth: s.maxWidth }; });
    ensure(layout.scrollWidth <= width, `${screen} ${width}: overflow`);
    ensure(layout.mainMaxWidth === 'none' && layout.mainMargin === (screen.includes('C') || screen === 'D' ? (width <= 600 ? '12px' : '24px') : '0px'), `${screen}: old main CSS leaked`);
    layouts.push({ screen, ...layout });
    await p.screenshot({ path: `test-results/031-${screen}-${width}.png`, fullPage: true });
  }
  await mkdir('test-results', { recursive: true });
  await teacher.goto(h.origin + '/?user=teacher-demo&classroom=class-demo');
  await student.goto(h.origin + '/?user=student-demo&classroom=class-demo');
  await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await student.locator('.student-term').first().waitFor();
  ensure(await teacher.locator('.student-app').count() === 0 && await student.locator('.teacher-app').count() === 0, 'Role navigation leaked');
  ensure(await teacher.getByLabel('虚构身份').inputValue() === 'teacher-demo' && await student.getByLabel('虚构身份').inputValue() === 'student-demo', 'Identity leaked');
  ensure(await button(teacher, '发布小测').isDisabled(), 'Waiting permits publishing');
  checks.push('root renders new TeacherClassroom/StudentClassroom with isolated identity and role navigation; waiting controls disabled');
  await button(teacher, '开始课堂').click(); await button(teacher, '下一页').click();
  ensure((await snapshot()).current_ppt_page_id === 'page-demo-2', 'Page did not advance');
  await button(teacher, '发布小测').click(); await student.getByTestId('student-quiz').waitFor();
  const publication = (await snapshot()).active_publication_id;
  await student.getByRole('checkbox').first().check();
  await capture(student, 'B', 1280); await capture(student, 'B', 390);
  await student.reload(); await student.getByTestId('student-quiz').waitFor();
  ensure(!await student.getByRole('checkbox').first().isChecked(), 'Reload retained local checks');
  await student.getByRole('checkbox').first().check();
  await button(teacher, '结束小测').click(); await student.getByTestId('student-quiz').waitFor({ state: 'detached' });
  ensure((await student.getByTestId('student-mode').textContent()).startsWith('A'), 'Close failed to return A');
  await button(teacher, '发布小测').click(); await student.getByTestId('student-quiz').waitFor();
  ensure((await snapshot()).active_publication_id !== publication && !await student.getByRole('checkbox').first().isChecked(), 'Publication leaked checks');
  checks.push('start/page/publish → B; reload B clears local checks; close → A; new publication clears checks');
  await context.setOffline(true);
  await student.getByText(/旧快照仅供参考/).waitFor();
  ensure(await student.getByTestId('student-quiz').count() === 0, 'Offline B still active');
  await context.setOffline(false);
  await button(student, '重新同步').focus(); await button(student, '重新同步').press('Enter'); await button(teacher, '重新同步').click();
  await student.getByTestId('student-quiz').waitFor();
  await button(teacher, '结束小测').click(); await student.getByTestId('student-quiz').waitFor({ state: 'detached' });
  checks.push('actual browser offline pauses stale B; network recovery and resync restore B');
  await drive('simulate/caption', { text: '031字幕：请按原文操作。', ppt_page_id: 'page-demo-2', term_refs: [{ term_id: 'term-demo', term_version: 1 }] });
  await student.getByText('031字幕：请按原文操作。', { exact: true }).waitFor();
  const caption = (await snapshot()).captions.at(-1);
  await drive('simulate/sign', { caption_id: caption.id, text_version: caption.text_version, sign: { status: 'failed', source_text_version: caption.text_version, resource_id: null, resource_version: null, error_code: 'MOCK_FAILURE_031' } });
  await student.getByText('手语转换失败', { exact: true }).waitFor();
  ensure(await student.locator('.student-ppt-text').isVisible(), 'Sign failure lost PPT');
  await capture(student, 'A', 1280); await capture(student, 'A', 390);
  await capture(teacher, 'C', 1280); await capture(teacher, 'C', 390);
  await button(student, '课堂反馈').click();
  await student.getByLabel('反馈内容（1–1000字）').fill('031 双端真实反馈：请核对原文与字幕');
  await student.getByLabel('关联术语', { exact: true }).selectOption({ index: 1 });
  await student.getByLabel('关联字幕', { exact: true }).selectOption(caption.id);
  const feedbackWrites: { body: string; key: string; version: string }[] = [];
  student.on('request', (r: any) => {
    if (r.method() === 'POST' && r.url().endsWith('/classrooms/class-demo/feedback')) feedbackWrites.push({ body: r.postData(), key: r.headers()['idempotency-key'], version: r.headers()['if-match'] });
  });
  await context.setOffline(true);
  await button(student, '提交反馈').click(); await button(student, '使用原幂等请求重试').waitFor();
  ensure(await student.getByLabel('反馈内容（1–1000字）').inputValue() === '031 双端真实反馈：请核对原文与字幕', 'Failed write lost draft');
  ensure(await student.getByText('反馈已提交至 Mock。', { exact: true }).count() === 0, 'False success offline');
  await context.setOffline(false);
  await button(student, '重新同步').focus(); await button(student, '重新同步').press('Enter'); await button(teacher, '重新同步').click();
  await button(student, '使用原幂等请求重试').click();
  await student.getByText('反馈已提交至 Mock。', { exact: true }).waitFor();
  ensure(feedbackWrites.length === 2 && JSON.stringify(feedbackWrites[0]) === JSON.stringify(feedbackWrites[1]), 'Retry changed original request');
  checks.push('offline feedback retains input, no false success; recovery retries identical body/If-Match/idempotency key');
  const feedback = (await get('classrooms/class-demo/feedback')).items[0];
  ensure(feedback.ppt_page_id === 'page-demo-2' && feedback.term_version === 1 && feedback.caption_id === caption.id && feedback.caption_text_version === caption.text_version, 'Missing feedback context');
  await button(student, '关闭反馈').click();
  await button(teacher, 'D 准备与修订').click(); await button(teacher, '课后修订').click();
  await teacher.getByText(feedback.text, { exact: true }).waitFor();
  await teacher.getByLabel(`处理说明 ${feedback.id}`, { exact: true }).fill('已核对原文与字幕，下次课修订。');
  await button(teacher, `确认处理 ${feedback.id}`).click();
  await teacher.getByText('处理成功，已重新读取并验证。', { exact: true }).waitFor();
  await button(teacher, '刷新反馈').click(); await teacher.getByText(/实际处理说明：已核对原文与字幕/).waitFor();
  const resolved = (await get('classrooms/class-demo/feedback')).items[0];
  ensure(resolved.status === 'resolved' && resolved.version === feedback.version + 1, 'Resolution not persisted');
  await capture(teacher, 'D', 1280); await capture(teacher, 'D', 390);
  checks.push('sign failure retains PPT/caption; student contextual POST → D GET → PATCH → GET resolved with incremented version');
  await button(student, '课堂反馈').click(); await student.getByLabel('反馈内容（1–1000字）').fill('旧身份草稿031');
  await student.getByLabel('虚构身份').selectOption('student-peer');
  ensure(await student.locator('.student-feedback').count() === 0, 'Old drawer survived identity');
  await button(student, '课堂反馈').click();
  ensure(await student.getByLabel('反馈内容（1–1000字）').inputValue() === '', 'Old draft survived identity');
  await button(student, '关闭反馈').click();
  await student.getByLabel('课堂', { exact: true }).selectOption('class-empty'); await student.getByText('本课堂暂无术语', { exact: true }).waitFor();
  ensure(await student.getByText('031字幕：请按原文操作。', { exact: true }).count() === 0, 'Old caption survived classroom');
  await student.reload(); await student.getByText('本课堂暂无术语', { exact: true }).waitFor();
  ensure(await student.getByLabel('虚构身份').inputValue() === 'student-peer' && await student.getByLabel('课堂', { exact: true }).inputValue() === 'class-empty', 'Reload lost scope');
  ensure(await teacher.getByLabel('虚构身份').inputValue() === 'teacher-demo' && await teacher.getByLabel('课堂', { exact: true }).inputValue() === 'class-demo', 'Other tab scope overwritten');
  const publish = button(teacher, '发布小测');
  const publishPosts: string[] = [];
  teacher.on('request', (request: any) => {
    if (request.method() === 'POST' && request.url().endsWith('/quizzes/publish')) publishPosts.push(request.url());
  });
  await button(teacher, 'C 授课').click();
  await teacher.getByText('所选版本的全部关联页均在当前课堂冻结课件中。', { exact: true }).waitFor();
  const emptyDeck = '**/api/classroom/v1/classrooms/class-empty/deck';
  let failDeck!: () => void;
  const pendingDeck = new Promise<void>(resolve => { failDeck = resolve; });
  await teacher.route(emptyDeck, async (route: any) => {
    await pendingDeck;
    await route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  }, { times: 1 });
  try {
    await teacher.getByLabel('课堂', { exact: true }).selectOption('class-empty');
    await teacher.getByText('等待核对当前课堂冻结课件与小测版本。', { exact: true }).waitFor();
    ensure(await publish.isDisabled(), 'Publish enabled with the previous classroom deck');
    await publish.evaluate((element: HTMLButtonElement) => element.click());
    await capture(teacher, 'C-quiz-switch-loading', 1280);
  } finally { failDeck(); }
  await teacher.getByText('冻结内容读取失败，暂不能发布小测。', { exact: true }).waitFor();
  ensure(await publish.isDisabled(), 'Publish enabled after a failed deck read');
  await publish.evaluate((element: HTMLButtonElement) => element.click());
  await capture(teacher, 'C-quiz-read-failed', 1280);
  ensure(publishPosts.length === 0, 'A publish POST escaped after a classroom switch or failed read');
  await button(teacher, '重读冻结内容').click();
  await teacher.getByText('当前冻结包为空，不影响授课。', { exact: true }).waitFor();
  checks.push('switch with pending deck read and injected 503 both disable publication and send zero POSTs; retry reloads content');
  await button(teacher, 'D 准备与修订').click(); await button(teacher, '课后修订').click(); await teacher.getByText('本课堂暂无反馈。', { exact: true }).waitFor();
  ensure(await teacher.getByText(feedback.text, { exact: true }).count() === 0, 'Old feedback survived classroom');
  await student.getByLabel('虚构身份').selectOption('teacher-demo'); await student.locator('.teacher-app').waitFor();
  ensure(await student.locator('.student-app').count() === 0, 'Role switch retained student navigation');
  checks.push('identity clears draft; classroom clears caption/feedback; URL reload restores scope; role switch clears previous navigation; other tab unchanged');
  await teacher.getByLabel('课堂', { exact: true }).selectOption('class-demo');
  teacher.once('dialog', (d: any) => void d.accept()); await button(teacher, '结束课堂').click();
  await teacher.locator('.teacher-top .teacher-chip').filter({ hasText: /^已结束$/ }).waitFor(); ensure((await snapshot()).status === 'ended', 'End failed');
  checks.push('ended state visible and server confirmed');
  built = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0, proxy: mockProxy(h.target) } });
  const address = built.httpServer.address(); ensure(address && typeof address !== 'string', 'Missing static address');
  const builtOrigin = `http://127.0.0.1:${(address as any).port}`;
  await teacher.goto(builtOrigin + '/?user=teacher-demo'); await teacher.getByText('冻结 PPT 原文', { exact: true }).waitFor();
  await student.goto(builtOrigin + '/?user=student-demo'); await student.locator('.student-term').first().waitFor();
  await capture(teacher, 'built-C', 1280); await capture(student, 'built-A', 1280);
  await teacher.goto(builtOrigin + '/src/teacher/preview.html'); await teacher.locator('.teacher-app').waitFor();
  await student.goto(builtOrigin + '/src/student/preview.html'); await student.locator('.student-app').waitFor();
  checks.push('actual dist root renders both pages/styles; built student/teacher independent previews remain accessible');
  ensure(errors.length === 0, errors.join('\n'));
  const evidence = { browser: await browser.version(), origin: h.origin, mock: h.target, builtOrigin, checks, layouts, feedback, resolved, errors,
    quizFaultInjection: { path: emptyDeck, status: 503, publishPostCount: publishPosts.length }, normalHttpIntercepted: false };
  await writeFile('test-results/browser-evidence.json', JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence, null, 2));
} finally { await browser?.close(); await built?.close(); await h.close(); }




import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { classroomEnvironment, professionalReviewBoundary, type ClassroomController, type ClassroomView, type Commands, type Course, type Deck, type Feedback, type Lesson, type Quiz, type Term, type TermPack } from '../shared';
import { CourseLessonEditorSession, validLesson, type CourseLessonUpdate } from './course-lesson-editor';
import { CourseLessonEditorPanel } from './CourseLessonEditorPanel';
import { permissions, quizCompatibility, quizKey, selectedVersion, TeacherOperations } from './operations';
import { currentQuizVersion, QuizEditorSession } from './quiz-editor';
import { QuizEditorPanel, QuizVersionStatus } from './QuizEditorPanel';
import { PptxImportPanel } from './PptxImportPanel';
import { ClassroomCreatePanel } from './ClassroomCreatePanel';
import { PreparationSession } from './preparation';
import { TermEditorSession, type TermSourceTarget } from './term-editor';
import { TermEditorPanel } from './TermEditorPanel';
import { TermCoveragePanel } from './TermCoveragePanel';
import './teacher.css';

interface Content { course: Course; lesson: Lesson; deck: Deck; pack: TermPack; quizzes: Quiz[] }
const connectionLabels = { waiting: '等待开课', syncing: '同步中', connected: '已连接 · HTTP 轮询', recovering: '恢复中', failed: '连接失败 · 持续重试', ended: '已结束' };
const statusLabels = { not_started: '未开始', live: '上课中', ended: '已结束' };
const signs = { missing: '资源缺失', pending: '处理中 / 待确认', available: '资源可用（状态占位，无实际媒体）', failed: '转换失败', text_only: '仅文本' };
const reviews = { confirmed: '已确认', pending: '待确认', rejected: '已拒绝' };
const usage = { unseen: '未出现', current: '正在讲解', seen: '已出现' };
const tabs = ['课件与课堂', '课程术语', '小测准备', '课后修订'];
const controllerKeys = new WeakMap<ClassroomController, number>();
let nextControllerKey = 0;

export function TeacherClassroom({ controller }: { controller: ClassroomController }) {
  const view = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  if (!controllerKeys.has(controller)) controllerKeys.set(controller, ++nextControllerKey);
  // Remount all local state on a controller/identity generation change, including retries and dialogs.
  return <TeacherSession key={`${controllerKeys.get(controller)}:${view.generation}:${view.snapshot?.course_id ?? ''}:${view.snapshot?.lesson_id ?? ''}`} controller={controller} view={view}/>;
}
function TeacherSession({ controller, view }: { controller: ClassroomController; view: ClassroomView }) {
  const s = view.snapshot, cid = controller.classroomId, api = controller.api;
  const environment = classroomEnvironment(api?.mode);
  const [, redraw] = useState(0);
  const [operations] = useState(() => new TeacherOperations(controller, () => redraw(n => n + 1)));
  const [content, setContent] = useState<Content | null>(null);
  const [lessons, setLessons] = useState<Lesson[] | null>(null);
  const [lessonStatus, setLessonStatus] = useState('等待课堂与课程核对…');
  const [lessonLoad, setLessonLoad] = useState(0);
  const [courseLessonEditor] = useState(() => new CourseLessonEditorSession(controller, () => redraw(n => n + 1), applyCourseLessonUpdate));
  const [preparation] = useState(() => new PreparationSession(controller, () => redraw(n => n + 1)));
  const { imported: pptxImportEditor, creation: classroomCreate } = preparation;
  const preparationLesson = lessons?.find(lesson => lesson.id === preparation.lessonId) ?? preparation.target ?? content?.lesson;
  const [quizEditor] = useState(() => new QuizEditorSession(controller, () => redraw(n => n + 1), refreshSavedQuizzes));
  const [terms, setTerms] = useState<Term[] | null>(null);
  const [termStatus, setTermStatus] = useState('等待核对课堂、课程与教师身份…');
  const [termVerified, setTermVerified] = useState<Record<string, number>>({});
  const [termLoad, setTermLoad] = useState(0);
  const [termEditor] = useState(() => new TermEditorSession(controller, () => redraw(n => n + 1), refreshCourseTerms, () => preparation.lessonId));
  const liveTermSourceTargets = useRef<TermSourceTarget[]>([]);
  const [contentError, setContentError] = useState('');
  const [load, setLoad] = useState(0);
  const [screen, setScreen] = useState<'C' | 'D'>('C');
  const [tab, setTab] = useState(0);
  const [selection, setSelection] = useState('');
  const [preview, setPreview] = useState<Quiz | null>(null);
  const [pageId, setPageId] = useState('');
  const [filter, setFilter] = useState('');
  const [reviewFilter, setReviewFilter] = useState('all');
  const [feedback, setFeedback] = useState<Feedback[]>([]);
  const [feedbackState, setFeedbackState] = useState(environment.feedbackLoading);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const feedbackAbort = useRef<AbortController | null>(null);
  const feedbackSeq = useRef(0);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    operations.activate(); quizEditor.activate(); termEditor.activate(); courseLessonEditor.activate(); preparation.activate();
    const warning = (event: BeforeUnloadEvent) => { if (preparation.locked || termEditor.retry) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', warning);
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => { clearInterval(timer); window.removeEventListener('beforeunload', warning); operations.dispose(); quizEditor.dispose(); termEditor.dispose(); courseLessonEditor.dispose(); preparation.dispose(); feedbackAbort.current?.abort(); };
  }, [operations, quizEditor, termEditor, courseLessonEditor, preparation]);
  async function applyCourseLessonUpdate(update: CourseLessonUpdate, signal: AbortSignal) {
    const snapshot = controller.getSnapshot().snapshot;
    if (!api || !snapshot || !courseLessonEditor.current() || signal.aborted || snapshot.course_id !== (update.operation === 'course' ? update.current.id : update.current.course_id)) throw new Error('教师课堂或课程已切换，不能应用旧课程课次结果');
    if (update.operation === 'course') setContent(old => old ? { ...old, course: update.current } : old);
    else {
      setLessons(update.lessons);
      setLessonStatus(`课程课次已刷新 · ${update.lessons.length} 项`);
      setContent(old => {
        if (!old) return old;
        const course = update.operation === 'createLesson' ? update.course : old.course;
        const listedCurrentLesson = update.lessons.find(lesson => lesson.id === old.lesson.id);
        const readCurrentLesson = old.lesson.id === update.current.id ? update.current : null;
        const latestCurrentLesson = readCurrentLesson && (!listedCurrentLesson || readCurrentLesson.version >= listedCurrentLesson.version) ? readCurrentLesson : listedCurrentLesson;
        return { ...old, course, lesson: latestCurrentLesson ?? old.lesson };
      });
    }
  }
  async function refreshSavedQuizzes(saved: Quiz, signal: AbortSignal) {
    const currentSnapshot = controller.getSnapshot().snapshot;
    if (!api || !currentSnapshot || !quizEditor.current()) throw new Error('教师课堂会话已切换，不能更新旧内容列表');
    const result = await api.quizzes(cid, signal);
    if (signal.aborted || !quizEditor.current()) throw new DOMException('旧小测列表刷新已取消', 'AbortError');
    if (result.items.some(q => q.lesson_id !== currentSnapshot.lesson_id) || !result.items.some(q => quizKey(q) === quizKey(saved))) throw new Error('保存后的小测列表未包含已核对版本');
    setContent(old => old ? { ...old, quizzes: result.items } : old);
    setSelection(quizKey(saved));
  }
  async function refreshCourseTerms(saved: Term, signal: AbortSignal) {
    const currentSnapshot = controller.getSnapshot().snapshot;
    if (!api || !currentSnapshot || !termEditor.current()) throw new Error('教师课堂会话已切换，不能更新旧术语列表');
    const result = await api.terms(currentSnapshot.course_id, signal);
    if (signal.aborted || !termEditor.current()) throw new DOMException('旧术语列表刷新已取消', 'AbortError');
    if (result.items.some(term => term.course_id !== currentSnapshot.course_id)) throw new Error('课程术语列表包含其他课程条目');
    const current = result.items.find(term => term.id === saved.id);
    if (!current || current.version < saved.version) throw new Error('保存后的课程术语列表未包含已核对版本');
    setTerms(result.items);
    setTermVerified(old => ({ ...old, [saved.id]: saved.version }));
    setTermStatus(`课程当前术语已刷新 · ${result.items.length} 项`);
  }
  useEffect(() => {
    if (!s || !api) return;
    const abort = new AbortController(), signal = abort.signal;
    setContent(null); setContentError('');
    Promise.all([api.course(s.course_id, signal), api.lesson(s.lesson_id, signal), api.deck(cid, signal), api.termPack(cid, signal), api.quizzes(cid, signal)])
      .then(([course, lesson, deck, pack, quizzes]) => {
        if (signal.aborted || !operations.current()) return;
        if (course.id !== s.course_id || lesson.id !== s.lesson_id || lesson.course_id !== course.id || pack.classroom_id !== cid || pack.id !== s.term_pack_id || deck.deck_id !== s.deck_id || deck.deck_version !== s.deck_version || !Array.isArray(quizzes.items) || quizzes.items.some(q => q.lesson_id !== s.lesson_id)) throw new Error('课程或冻结资源与课堂快照不匹配');
        setContent({ course, lesson, deck, pack, quizzes: quizzes.items });
        setSelection(old => selectedVersion(quizzes.items, old) ? old : quizzes.items[0] ? quizKey(quizzes.items[0]) : '');
        setPageId(old => deck.items.some(p => p.id === old) ? old : deck.items[0]?.id ?? '');
      }).catch(e => { if (!signal.aborted && operations.current()) setContentError(`内容读取失败：${e.message}`); });
    return () => abort.abort();
  }, [api, cid, s?.course_id, s?.lesson_id, s?.deck_id, s?.deck_version, s?.term_pack_id, load, operations]);

  useEffect(() => {
    if (!s || !content || !api) return;
    const abort = new AbortController();
    setLessons(null); setLessonStatus('正在分页读取当前课程课次…');
    api.lessons(s.course_id, abort.signal).then(result => {
      if (abort.signal.aborted || !courseLessonEditor.current()) return;
      for (const lesson of result.items) validLesson(lesson, lesson?.id, s.course_id);
      if (new Set(result.items.map(lesson => lesson.id)).size !== result.items.length) throw new Error('课次列表包含重复条目');
      setLessons(result.items); setLessonStatus(result.items.length ? `课程课次 · ${result.items.length} 项 · 分页读取完成` : '当前课程课次为空');
    }).catch(error => { if (!abort.signal.aborted && courseLessonEditor.current()) setLessonStatus(`读取失败：${(error as Error).message}`); });
    return () => abort.abort();
  }, [api, cid, s?.course_id, content?.course.id, lessonLoad, courseLessonEditor]);

  async function readFeedback() {
    if (!api || !s || !operations.current()) return [];
    feedbackAbort.current?.abort();
    const abort = new AbortController(); feedbackAbort.current = abort;
    const sequence = ++feedbackSeq.current;
    setFeedbackState(environment.feedbackLoading);
    try {
      const result = await api.feedback(cid, abort.signal);
      if (abort.signal.aborted || !operations.current() || sequence !== feedbackSeq.current) return [];
      if (!Array.isArray(result.items) || result.items.some(f => f.classroom_id !== cid)) throw new Error('反馈课堂不匹配');
      setFeedback(result.items); setFeedbackState(environment.feedbackLoaded); return result.items;
    } catch (e) {
      if (!abort.signal.aborted && operations.current()) setFeedbackState(`读取失败：${(e as Error).message}`);
      throw e;
    }
  }
  useEffect(() => { void readFeedback().catch(() => {}); }, [api, cid, !!s, tab]);
  const can = permissions(view, api?.user === 'teacher-demo', operations.busy || !!operations.retry);
  const termEditingEnabled = api?.mode === 'persistent-development' && api.user === 'teacher-demo' && !!content && content.course.owner_teacher_id === api.identity.value && can.ready && !!s;
  const verifiedImport = pptxImportEditor.verifiedSource;
  const coverageTarget = termEditingEnabled && !pptxImportEditor.busy && !pptxImportEditor.needsRecovery &&
    verifiedImport?.lessonId === preparation.lessonId ? {
      ...verifiedImport, classroomId: cid, courseId: content.course.id, lessonTitle: preparationLesson?.title,
    } : null;
  const importedTask = pptxImportEditor.task;
  const importUnavailableReason = !termEditingEnabled ? '需要持久化开发 owner、当前课堂课程课次与同步就绪'
    : pptxImportEditor.locked ? '上传结果待核对'
      : !importedTask ? '尚未选择导入任务'
        : importedTask.status !== 'ready' ? `任务 ${importedTask.status}，尚未 ready`
          : !verifiedImport ? '来源文件或完整有序页尚未核对完成' : '';
  const termSourceTargets: TermSourceTarget[] = content && s ? [
    { key: `frozen:${content.lesson.id}:${content.deck.deck_id}:${content.deck.deck_version}`, kind: 'frozen', classroomId: cid, courseId: content.course.id,
      lessonId: content.lesson.id, lessonTitle: content.lesson.title, deckId: content.deck.deck_id, deckVersion: content.deck.deck_version,
      pages: content.deck.items, available: true },
    { key: `imported:${preparation.lessonId}:${importedTask?.id ?? 'unselected'}:${importedTask?.deck_id ?? 'pending'}:${importedTask?.deck_version ?? 0}`, kind: 'imported', classroomId: cid, courseId: content.course.id,
      lessonId: preparation.lessonId, lessonTitle: preparationLesson?.title ?? '', deckId: importedTask?.deck_id ?? '', deckVersion: importedTask?.deck_version ?? 0,
      pages: verifiedImport?.pages ?? [], available: !!verifiedImport && !!termEditingEnabled, unavailableReason: importUnavailableReason,
      taskId: importedTask?.id, sourceFileId: verifiedImport?.sourceFileId ?? importedTask?.file_id },
  ] : [];
  // Saving reads this committed projection again after its asynchronous course preflight.
  useLayoutEffect(() => { liveTermSourceTargets.current = termSourceTargets; });
  function readTermSourceTargets() {
    const verified = preparation.imported.verifiedSource;
    return liveTermSourceTargets.current.filter(target => target.kind === 'frozen' ||
      (target.lessonId === preparation.lessonId && (!target.available || target.pages === verified?.pages)));
  }
  const courseLessonEditingEnabled = api?.mode === 'persistent-development' && api.user === 'teacher-demo' && !!content && content.course.owner_teacher_id === api.identity.value && can.ready && !!s;
  const targetLocked = preparation.locked || !!termEditor.retry;
  const preparationSelector = <div className="teacher-actions teacher-preparation-target">
    <label>备课目标课次 <select aria-label="备课目标课次" value={preparation.lessonId}
      disabled={!courseLessonEditingEnabled || !lessons || targetLocked}
      onChange={event => void preparation.select(event.target.value, lessons, content?.course, () => !!termEditor.retry,
        () => window.confirm('切换备课课次将清除当前未提交的文件、初始页和术语选入。确定切换？'))}>
      {!lessons?.some(lesson => lesson.id === preparation.lessonId) && <option value={preparation.lessonId}>{preparationLesson?.title ?? '等待课次核对'}</option>}
      {lessons?.map(lesson => <option key={lesson.id} value={lesson.id}>{lesson.title} · {lesson.id}{lesson.id === s?.lesson_id ? ' · 当前授课课次' : ''}</option>)}
    </select></label>
    {targetLocked && <p role="status">请先恢复原写请求或完成只读核对，再切换备课目标。</p>}
    {preparation.checking && <p role="status">正在核对备课目标课次归属…</p>}
    {preparation.error && <p className="teacher-error" role="alert">{preparation.error}</p>}
  </div>;
  useEffect(() => {
    if (!s || !content || !api) return;
    if (!termEditingEnabled) {
      setTerms(null);
      setTermStatus(api.mode === 'mock' ? 'Mock：课堂冻结包只读，课程当前术语工作区不可用。' : can.ready ? '无权限：仅有效 owner 教师可读取和编辑课程当前术语。' : '等待课堂同步与课程核对完成…');
      return;
    }
    const abort = new AbortController();
    setTermStatus('正在分页读取课程当前术语…');
    api.terms(s.course_id, abort.signal).then(result => {
      if (abort.signal.aborted || !termEditor.current()) return;
      if (result.items.some(term => term.course_id !== s.course_id)) throw new Error('课程术语列表与当前课程不匹配');
      setTerms(result.items); setTermStatus(result.items.length ? `课程当前术语 · ${result.items.length} 项` : '课程当前术语为空，可新建候选术语。');
    }).catch(error => { if (!abort.signal.aborted && termEditor.current()) setTermStatus(`读取失败：${(error as Error).message}`); });
    return () => abort.abort();
  }, [api, cid, s?.course_id, content?.course.id, termEditingEnabled, termLoad, termEditor]);
  const chosen = selectedVersion(content?.quizzes ?? [], selection);
  const publishDeck = quizEditor.retry ? undefined : content?.deck;
  const compatibility = quizCompatibility(s, publishDeck, chosen);
  const openQuizPreparation = () => { setScreen('D'); setTab(2); };
  const chosenCurrentVersion = chosen ? currentQuizVersion(content?.quizzes ?? [], chosen.id) : 0;
  const quizEditingEnabled = api?.mode === 'persistent-development' && api.user === 'teacher-demo' && !!content && can.ready && !!s;
  const pageIndex = content?.deck.items.findIndex(p => p.id === s?.current_ppt_page_id) ?? -1;
  const page = content?.deck.items[pageIndex];
  const preparePage = content?.deck.items.find(p => p.id === pageId);
  const elapsed = s?.started_at ? Math.max(0, Math.floor(((s.ended_at ? Date.parse(s.ended_at) : ['connected', 'waiting'].includes(view.connection) ? now : Date.parse(s.server_time)) - Date.parse(s.started_at)) / 1000)) : 0;
  const command = <K extends keyof Commands,>(action: K, body: Commands[K]) => {
    if (s && api && (action === 'start' ? can.start : can.live)) void operations.send(api.prepare(cid, action, body, s.version));
  };
  const turnPage = (target: string) => {
    if (s && content && can.live) void operations.turnPage(target, s, content.deck);
  };
  function resolve(item: Feedback) {
    const resolution = drafts[item.id]?.trim();
    if (!api || !can.ready || !resolution || item.status !== 'open') return;
    void operations.send(api.prepareResolution(item.id, resolution, item.version), async () => {
      const fresh = await readFeedback();
      const saved = fresh.find(f => f.id === item.id);
      if (!saved || saved.status !== 'resolved' || saved.resolution !== resolution) throw new Error('尚未核实本次处理结果；保留输入，请核对最新反馈');
    });
  }
  const quizPicker = <div className="teacher-actions"><label>已保存小测 <select aria-label="选择小测版本" value={selection} disabled={!content} onChange={e => setSelection(e.target.value)}><option value="" disabled>请选择</option>{content?.quizzes.map(q => <option key={quizKey(q)} value={quizKey(q)}>{q.title} · v{q.version}</option>)}</select></label><button disabled={!chosen} onClick={() => setPreview(chosen!)}>预览所选版本</button></div>;
  const termCards = content?.pack.entries.filter(t => (reviewFilter === 'all' || t.explanation_review === reviewFilter) && `${t.term_id} ${t.explanation} ${t.sources.map(x => x.quote).join(' ')}`.toLowerCase().includes(filter.toLowerCase()));
  return <div className="teacher-app">
    <header className="teacher-top"><strong className="teacher-brand">手语课程平台</strong><div className="teacher-identity"><h1>{content?.course.title ?? s?.course_id ?? '教师课堂'}</h1><span>{screen === 'C' ? '实时授课控制台' : '课前查看与课后修订'} · {content?.lesson.title ?? s?.lesson_id}</span></div><span className="teacher-chip">{s ? statusLabels[s.status] : '等待快照'}</span><nav aria-label="教师页面"><button aria-pressed={screen === 'C'} onClick={() => setScreen('C')}>C 授课</button><button aria-pressed={screen === 'D'} onClick={() => setScreen('D')}>D 准备与修订</button></nav></header>
    <div className="teacher-meta"><span>授课教师 <b>{content?.course.owner_teacher_id ?? '—'}</b></span><span>计划 <b>{content?.lesson.planned_minutes ?? '—'} 分钟</b></span><span>已进行 <b>{String(Math.floor(elapsed / 60)).padStart(2, '0')}:{String(elapsed % 60).padStart(2, '0')}</b></span><span>{cid || '未连接'} · v{s?.version ?? '—'}</span><span className="teacher-chip">{connectionLabels[view.connection]}</span><button onClick={() => controller.refresh()}>重新同步</button></div>
    <div className="teacher-notice">{environment.teacherNotice}</div>
    {!can.ready && !operations.busy && !operations.retry && s && <p className="teacher-notice">{view.connection === 'ended' ? '课堂已结束，保留内容供课后核对。' : view.connection === 'waiting' && s.status === 'not_started' ? '等待开课。' : '同步尚未就绪或身份无控制权限；上次有效快照仅供参考。'}</p>}
    {view.error && <p className="teacher-error" role="alert">{view.error}</p>}
    {contentError && <p className="teacher-error" role="alert">{contentError} <button onClick={() => setLoad(n => n + 1)}>重读冻结内容</button></p>}
    {!s && <p className="teacher-notice">正在等待课堂快照…</p>}
    {s && !content && !contentError && <p className="teacher-notice">正在加载课程与冻结内容…</p>}
    <div className="teacher-notice" role="status">{operations.message}{operations.retry && <div className="teacher-actions"><button disabled={operations.busy || !operations.current() || !['connected', 'waiting', 'ended'].includes(view.connection)} onClick={() => void operations.retryOriginal()}>使用原请求重试</button><button disabled={operations.busy} onClick={() => { operations.retry = null; operations.message = '已放弃本地重试入口；写入结果可能未知，请重新同步核对。'; controller.refresh(); redraw(n => n + 1); }}>放弃重试并核对</button></div>}</div>
    {screen === 'C' && s && <main className="teacher-workspace">
      <section className="teacher-panel teacher-ppt"><div className="teacher-panel-head"><h2>当前课件</h2><span>第 {page?.page_number ?? '—'} 页 / 共 {content?.deck.items.length ?? '—'} 页</span></div><div className="teacher-slide"><small>{content?.lesson.title}</small><h3>冻结 PPT 原文</h3><p>{page?.text ?? '等待冻结页面…'}</p><small>{s.deck_id} v{s.deck_version} · {page?.source_file_id} · {s.current_ppt_page_id}</small></div><div className="teacher-actions"><button disabled={!can.live || pageIndex <= 0} onClick={() => turnPage(content!.deck.items[pageIndex - 1].id)}>上一页</button><span className="teacher-grow">下一页：{content?.deck.items[pageIndex + 1]?.text.slice(0, 48) ?? '已到最后一页'}</span><button disabled={!can.live || !content || pageIndex < 0 || pageIndex >= content.deck.items.length - 1} onClick={() => turnPage(content!.deck.items[pageIndex + 1].id)}>下一页</button></div></section>
      <section className="teacher-panel"><div className="teacher-panel-head"><h2>实时字幕与术语</h2><span className="teacher-chip">{environment.captionStream}</span></div><div className="teacher-caption-stream">{!s.captions.length && <p>等待字幕，课件文本仍可查看。</p>}{s.captions.map(c => <article className="teacher-caption" key={c.id}><small>{c.id} · 文本 v{c.text_version} · 来源页 {c.ppt_page_id ?? '未关联'}</small><p>{c.text}</p><div>{c.term_refs.map(t => <span className="teacher-chip" key={t.term_id}>术语 {t.term_id} v{t.term_version}</span>)}</div><small>手语：{signs[c.sign.status]} {c.sign.error_code}</small></article>)}</div><p className="teacher-notice">{professionalReviewBoundary}</p></section>
      <section className="teacher-panel teacher-wide"><div className="teacher-control-grid"><div><h2>课堂术语提示</h2>{content && !content.pack.entries.length && <p>当前冻结包为空，不影响授课。</p>}{content?.pack.entries.map(t => <p key={t.term_id}><b>{t.term_id} v{t.term_version}</b> · {usage[s.term_usage.find(u => u.term_id === t.term_id)?.state ?? 'unseen']}<br/><small>解释{reviews[t.explanation_review]} · 手语{signs[t.sign_resource.status]}</small></p>)}</div><div><h2><button className="teacher-link" onClick={openQuizPreparation}>发布课堂小测</button></h2>{quizPicker}
        <p role="status" id="quiz-deck-status">{compatibility === 'other-deck'
          ? '此小测版本关联其他课件，有关联页不在当前课堂冻结课件中。请前往 D 小测准备，另存关联本课堂冻结页的小测版本。'
          : compatibility === 'compatible'
            ? chosen?.ppt_page_ids.length ? '所选版本的全部关联页均在当前课堂冻结课件中。' : '所选版本无关联页，可按课堂状态发布。'
            : contentError ? '冻结内容读取失败，暂不能发布小测。'
              : quizEditor.retry ? '请先在 D 小测准备完成保存核对。'
                : content && !chosen ? '请选择已保存的小测版本。' : '等待核对当前课堂冻结课件与小测版本。'}</p>
        {compatibility === 'other-deck' && <button onClick={openQuizPreparation}>前往 D 小测准备</button>}
        <div className="teacher-actions"><button className="teacher-primary" aria-describedby="quiz-deck-status"
          disabled={!can.live || !!s.active_quiz_id || compatibility !== 'compatible'}
          onClick={() => { if (chosen && !quizEditor.retry) void operations.publishQuiz(chosen, publishDeck, s.version); }}>发布小测</button><button disabled={!can.live || !s.active_publication_id} onClick={() => command('quizzes/close', { publication_id: s.active_publication_id! })}>结束小测</button></div><p>{s.active_quiz ? `活动：${s.active_quiz.title} v${s.active_quiz_version} · ${s.active_publication_id}` : '当前没有活动小测'}；发布后学生 A 进入 B。</p></div></div><div className="teacher-actions"><button className="teacher-primary" disabled={!can.start} onClick={() => command('start', {})}>开始课堂</button><button className="teacher-danger" disabled={!can.live} onClick={() => { if (window.confirm(s.active_quiz_id ? '结束课堂会由服务端同时原子关闭活动小测，学生退出 B。确定结束？' : '课堂结束后不能重新开始，确定结束？')) command('end', {}); }}>结束课堂</button></div></section>
    </main>}
    {screen === 'D' && <main className="teacher-prepare"><nav className="teacher-tabs" aria-label="准备工作分区">{tabs.map((t, i) => <button key={t} aria-current={tab === i ? 'page' : undefined} onClick={() => setTab(i)}>{t}</button>)}</nav>
      {tab === 0 && <><section className="teacher-panel course-lesson-panel"><CourseLessonEditorPanel editor={courseLessonEditor} course={content?.course} lessons={lessons} currentLessonId={s?.lesson_id ?? ''} status={lessonStatus} enabled={!!courseLessonEditingEnabled} refresh={() => setLessonLoad(n => n + 1)}/>{preparationSelector}</section>
        {s && <PptxImportPanel key={preparation.lessonId} editor={pptxImportEditor} lesson={preparationLesson}
          frozenDeck={content?.deck} enabled={!!courseLessonEditingEnabled} creationLocked={classroomCreate.busy || classroomCreate.locked}>
          <TermCoveragePanel target={coverageTarget} api={termEditingEnabled ? api : undefined}/>
          <ClassroomCreatePanel session={classroomCreate} imported={pptxImportEditor} course={content?.course}
            lesson={preparationLesson} enabled={!!courseLessonEditingEnabled}/>
        </PptxImportPanel>}
        <div className="teacher-prepare-grid"><aside className="teacher-panel"><h2>当前课堂冻结 PPT 页面 · 只读</h2><p>冻结 deck {content?.deck.deck_id} · v{content?.deck.deck_version}</p>{content?.deck.items.map(p => <button className="teacher-page" aria-pressed={pageId === p.id} key={p.id} onClick={() => setPageId(p.id)}>第 {p.page_number} 页 · {p.text.slice(0, 30)}</button>)}</aside><section className="teacher-panel"><h2>第 {preparePage?.page_number ?? '—'} 页 · 冻结原文</h2><p className="teacher-pre">{preparePage?.text}</p><p className="teacher-muted">来源 {preparePage?.source_file_id} / {preparePage?.id} · deck v{preparePage?.deck_version}</p>{preparePage?.regions.map(r => <blockquote key={r.id}>{r.text}<small>{r.id} · {r.kind} · 坐标 {r.bbox.join(', ')}</small></blockquote>)}<h3>课堂准备状态</h3><p>课程：{content?.course.title} · v{content?.course.version}<br/>当前授课课次：{content?.lesson.title} · {content?.lesson.id} v{content?.lesson.version}<br/>已冻结术语：{content?.pack.entries.length ?? '—'} 个<br/>已保存小测：{content?.quizzes.length ?? '—'} 个</p><p className="teacher-notice">{content ? '冻结内容读取完成，可供课堂使用。' : '等待内容加载。'} 专业解释与手语审核见课程术语。在上方使用已核对的导入版本可创建独立课堂。</p></section><aside className="teacher-panel"><h2>小测正确率分析</h2><p className="teacher-notice">未启用真实统计</p><p>当前提供发布、查看和跟练，无作答与评分接口。</p></aside></div></>}
      {tab === 1 && <div className="teacher-terms-layout"><section className="teacher-panel teacher-frozen-terms"><h2>课堂冻结术语包 · 只读历史</h2><p>{content?.pack.id} v{content?.pack.version} · 冻结于 {content?.pack.frozen_at}</p><div className="teacher-actions"><label>本地搜索 <input value={filter} onChange={e => setFilter(e.target.value)} placeholder="术语 ID、原文或解释"/></label><label>专业审核 <select value={reviewFilter} onChange={e => setReviewFilter(e.target.value)}><option value="all">全部</option><option value="confirmed">已确认</option><option value="pending">待确认</option><option value="rejected">已拒绝</option></select></label><span>{termCards?.length ?? 0} 个术语</span></div><p className="teacher-notice">此处始终是本课堂冻结快照。课程当前术语的新建、编辑和专业审核不会改写此包或学生 A；重新冻结留待后续任务。</p>{termCards?.map(t => <article className="teacher-term" key={t.term_id} data-testid="frozen-term" data-term-id={t.term_id} data-version={t.term_version}><h3>{t.term_id} v{t.term_version}</h3><p>专业审核：{reviews[t.explanation_review]} · 手语：{signs[t.sign_resource.status]} · 资源审核：{reviews[t.sign_resource.review]}</p><p>{t.explanation_review === 'confirmed' ? t.explanation : `待确认原文（非确定知识）：${t.explanation}`}</p>{t.sources.map((source, i) => <blockquote key={i}>“{source.quote}”<small>来源页 {source.ppt_page_id} · deck v{source.deck_version} · 区域 {source.region_id}</small></blockquote>)}<p className="teacher-muted">手语资源 {t.sign_resource.resource_id ?? '无'} · v{t.sign_resource.resource_version ?? '—'}</p></article>)}{content && !termCards?.length && <p>当前筛选下无术语。</p>}</section><section className="teacher-panel"><TermEditorPanel editor={termEditor} terms={terms} status={termStatus} pages={content?.deck.items ?? []} sourceTargets={readTermSourceTargets} courseId={s?.course_id ?? ''} enabled={!!termEditingEnabled} verified={termVerified} refresh={() => setTermLoad(n => n + 1)}/></section></div>}
      {tab === 2 && <section className="teacher-panel"><h2>小测准备 · 已保存版本与编辑草稿</h2>{quizPicker}{content && !content.quizzes.length && <p>暂无已保存小测。</p>}<QuizVersionStatus chosen={chosen} currentVersion={chosenCurrentVersion} published={s?.active_quiz}/>{chosen && <><p>正在只读预览 {chosen.id} v{chosen.version} · 关联页 {chosen.ppt_page_ids.join('、') || '无'}</p><QuizContent quiz={chosen}/></>}<QuizEditorPanel editor={quizEditor} pages={content?.deck.items ?? []} lessonId={s?.lesson_id ?? ''} enabled={!!quizEditingEnabled} currentVersion={chosenCurrentVersion} published={s?.active_quiz} editId={chosen?.id ?? ''}/><p className="teacher-notice">保存只追加内容版本并更新 C/D 列表，不自动发布；历史版本保持只读。课堂发布请前往 C 明确选择具体版本。</p></section>}
      {tab === 3 && <section className="teacher-panel"><div className="teacher-panel-head"><h2>课后反馈 · {cid}</h2><button disabled={operations.busy} onClick={() => void readFeedback().catch(() => {})}>刷新反馈</button></div><p role={feedbackState.startsWith('读取失败') ? 'alert' : 'status'}>{feedbackState}</p>{feedbackState === environment.feedbackLoaded && !feedback.length && <p>本课堂暂无反馈。</p>}{feedback.map(f => <article className="teacher-feedback" key={f.id}><h3>{f.type === 'explanation_unclear' ? '解释不清楚' : f.type === 'sign_unclear' ? '手语不清楚' : '其他反馈'} · {f.status === 'resolved' ? '已处理' : '待处理'}</h3><p>{f.text}</p><small>课堂 {f.classroom_id} · {f.id} v{f.version} · {f.created_at}</small><p>页 {f.ppt_page_id ?? '未关联'}：{content?.deck.items.find(p => p.id === f.ppt_page_id)?.text ?? '无页原文'}</p><p>字幕 {f.caption_id ?? '未关联'} · 文本 v{f.caption_text_version ?? '—'}：{s?.captions.find(c => c.id === f.caption_id && c.text_version === f.caption_text_version)?.text ?? '当前快照无对应历史版本，保留版本定位'}</p><p>术语 {f.term_id ?? '未关联'} · v{f.term_version ?? '—'}</p>{f.status === 'resolved' && <p className="teacher-notice">实际处理说明：{f.resolution} · 处理人 {f.resolved_by}</p>}<label>处理说明（{f.id}）<textarea aria-label={`处理说明 ${f.id}`} value={drafts[f.id] ?? ''} onChange={e => setDrafts(old => ({ ...old, [f.id]: e.target.value }))} disabled={operations.busy} maxLength={2000}/></label><button className="teacher-primary" disabled={!can.ready || f.status !== 'open' || !drafts[f.id]?.trim() || feedbackState !== environment.feedbackLoaded} onClick={() => resolve(f)}>确认处理 {f.id}</button><small>失败或冲突保留输入；成功后重新 GET 核对状态。</small></article>)}</section>}
    </main>}
    {preview && <QuizPreview quiz={preview} close={() => setPreview(null)}/>}
    <footer className="teacher-footer">{environment.teacherFooter}</footer>
  </div>;
}
export function QuizContent({ quiz }: { quiz: Quiz }) {
  return <div className="teacher-quiz-layout" data-testid="teacher-quiz-version" data-version={quiz.version} data-quiz-id={quiz.id}><aside><h3>跟练步骤 · 30%</h3><ol>{quiz.steps.map(step => <li key={step.id}>{step.text}</li>)}</ol></aside><section><small>{quiz.id} v{quiz.version} · 只读</small><h2>{quiz.title}</h2><p>{quiz.instruction}</p><p className="teacher-pre">{quiz.content}</p><pre>{quiz.code}</pre></section></div>;
}
function QuizPreview({ quiz, close }: { quiz: Quiz; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => { dialog.current?.close(); previous?.focus(); };
  }, []);
  return <dialog className="teacher-dialog" ref={dialog} aria-labelledby="teacher-preview-title" onCancel={e => { e.preventDefault(); close(); }}><div className="teacher-panel-head"><h2 id="teacher-preview-title">教师 B 式预览 · {quiz.title} v{quiz.version}</h2><button autoFocus onClick={close}>关闭预览</button></div><p className="teacher-notice">只读已保存版本，不改变活动小测；关闭返回原选择。</p><QuizContent quiz={quiz}/></dialog>;
}

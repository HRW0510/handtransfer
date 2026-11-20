import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react';
import { classroomEnvironment, professionalReviewBoundary, type ClassroomController, type ClassroomView, type Course, type Deck, type FeedbackBody, type Lesson, type TermPack } from '../shared';
import { constrain, dragged, elapsed, explanation, FeedbackDraft, gesture, isCurrent, pageExplanations, practiceKey, studentMode, termLabel, termSignCoverage, toggleStep, type Rect } from './logic';
import { usePageImage } from './page-image';
import './student.css';

const signLabels = { missing: '暂无手语资源', pending: '手语转换中', available: '手语资源可用（当前未接入媒体播放）', failed: '手语转换失败', text_only: '仅文字支持' };
const connectionLabels = { waiting: '等待课堂开始', syncing: '正在同步', connected: '已连接 · HTTP 轮询', recovering: '恢复中', failed: '连接失败 · 持续重试', ended: '课堂已结束' };
interface Preferences { captions: boolean; sign: boolean; primary: 'ppt' | 'sign' }
export function StudentClassroom({ controller }: { controller: ClassroomController }) {
  const view = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const [prefs, setPrefs] = useState<Preferences>({ captions: true, sign: true, primary: 'ppt' });
  return <div className="student-app"><Classroom key={`${view.generation}:${controller.classroomId}:${controller.api?.user}`} controller={controller} view={view} prefs={prefs} setPrefs={setPrefs} /></div>;
}
function Classroom({ controller, view, prefs, setPrefs }: { controller: ClassroomController; view: ClassroomView; prefs: Preferences; setPrefs: (p: Preferences) => void }) {
  const s = view.snapshot, current = isCurrent(view), mode = studentMode(view);
  const environment = classroomEnvironment(controller.api?.mode);
  const [content, setContent] = useState<{ course: Course; lesson: Lesson; deck: Deck; pack: TermPack } | null>(null);
  const [contentError, setContentError] = useState('');
  const [load, setLoad] = useState(0);
  const [selected, setSelected] = useState<{ term_id: string; term_version: number } | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [records, setRecords] = useState<Record<string, string[]>>({});
  const [now, setNow] = useState(Date.now());
  const termTrigger = useRef<HTMLElement | null>(null), termClose = useRef<HTMLButtonElement>(null);
  const feedbackTrigger = useRef<HTMLButtonElement>(null), feedbackClose = useRef<HTMLButtonElement>(null);
  const generation = view.generation;
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!s || !controller.api) return;
    const abort = new AbortController(), api = controller.api;
    let active = true;
    setContent(null); setContentError('');
    void Promise.all([api.course(s.course_id, abort.signal), api.lesson(s.lesson_id, abort.signal), api.deck(s.classroom_id, abort.signal), api.termPack(s.classroom_id, abort.signal)]).then(([course, lesson, deck, pack]) => {
      if (!active || generation !== controller.getSnapshot().generation) return;
      if (course.id !== s.course_id || lesson.id !== s.lesson_id || deck.deck_id !== s.deck_id || deck.deck_version !== s.deck_version || pack.id !== s.term_pack_id || pack.classroom_id !== s.classroom_id) throw new Error('冻结内容与课堂不一致，请重新加载');
      setContent({ course, lesson, deck, pack });
    }).catch(e => { if (active && !abort.signal.aborted) setContentError((e as Error).message); });
    return () => { active = false; abort.abort(); };
  }, [controller, generation, s?.classroom_id, s?.course_id, s?.lesson_id, s?.deck_id, s?.deck_version, s?.term_pack_id, load]);
  const closeTerm = () => { setSelected(null); termTrigger.current?.focus(); };
  const closeDrawer = () => { setDrawer(false); feedbackTrigger.current?.focus(); };
  useEffect(() => { if (selected) termClose.current?.focus(); }, [selected]);
  useEffect(() => { if (drawer) feedbackClose.current?.focus(); }, [drawer]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { if (drawer) closeDrawer(); else if (selected) closeTerm(); } };
    document.addEventListener('keydown', key); return () => document.removeEventListener('keydown', key);
  });
  const openTerm = (ref: { term_id: string; term_version: number }, target: HTMLElement) => { termTrigger.current = target; setSelected(ref); };
  const entry = content?.pack.entries.find(t => t.term_id === selected?.term_id && t.term_version === selected.term_version);
  const deck = content?.deck;
  const page = deck && s && deck.deck_id === s.deck_id && deck.deck_version === s.deck_version
    ? deck.items.find(p => p.id === s.current_ppt_page_id) : undefined;
  const image = usePageImage(controller.api, current && mode === 'A' ? s : null, page?.id);
  const frozenPage = !!page && controller.api?.mode === 'persistent-development';
  const pageTerms = s && content && page ? pageExplanations(content.pack, s) : [];
  const caption = s?.captions.at(-1);
  const captionBlock = prefs.captions ? <div className="student-caption"><span className="student-eyebrow">现场字幕</span><p>{caption?.text || '等待教师字幕'}</p>{caption?.term_refs.map(ref => {
    const term = content?.pack.entries.find(t => t.term_id === ref.term_id && t.term_version === ref.term_version);
    return <button key={`${ref.term_id}:${ref.term_version}`} className="student-caption-term" onClick={e => openTerm(ref, e.currentTarget)}>▤ {term ? termLabel(term) : ref.term_id}</button>;
  })}</div> : null;
  const publicationKey = s ? practiceKey(s, controller.api?.user || '') : '';
  const quiz = mode === 'B' ? s?.active_quiz : null;
  return <>
    <header className="student-header"><strong className="student-brand">手语课堂<span>ACCESSIBLE CLASSROOM</span></strong><div className="student-identity"><h1>{content?.course.title || '正在读取课程'}</h1><span>{content?.lesson.title || '现场课堂'}</span></div><span className="student-chip">{environment.badge}</span><span className="student-avatar" aria-label="学生">学</span></header>
    <div className="student-meta"><span>授课教师 <b>{content?.course.owner_teacher_id || '待加载'}{content && '（教师 ID）'}</b></span><span>计划时长 <b>{content ? `${content.lesson.planned_minutes} 分钟` : '—'}</b></span><span>已进行 <b>{s ? elapsed(s, now) : '—'}</b></span><span>{s?.status === 'live' ? '课堂进行中' : s?.status === 'ended' ? '课堂已结束' : '课堂未开始'}</span><span className="student-mode" data-testid="student-mode">{mode === 'B' ? 'B · 课堂跟练' : 'A · 现场学习'}</span></div>
    <div className={`student-status ${!current ? 'student-warning' : ''}`} role="status"><span>{connectionLabels[view.connection]}{!current && s ? ' · 旧快照仅供参考，活动小测暂停展示' : ''}{view.error ? ` · ${view.error}` : ''}</span><button onClick={() => controller.refresh()}>重新同步</button></div>
    {contentError && <div className="student-notice" role="alert">{contentError}<button onClick={() => setLoad(n => n + 1)}>重试内容加载</button></div>}
    {quiz ? <><div className="student-quiz-banner"><strong>{quiz.title}</strong><span>教师结束小测后自动返回现场学习</span></div><main className="student-b" data-testid="student-quiz"><aside className="student-panel"><h2>跟练步骤</h2><p className="student-muted">本地勾选 {records[publicationKey]?.length || 0} / {quiz.steps.length} · 不是提交或成绩</p>{quiz.steps.map((step, i) => <label className="student-step" key={step.id}><input type="checkbox" checked={!!records[publicationKey]?.includes(step.id)} onChange={() => setRecords(r => toggleStep(r, publicationKey, step.id))} /><span><b>{String(i + 1).padStart(2, '0')}</b> {step.text}</span></label>)}<button onClick={() => setRecords(r => ({ ...r, [publicationKey]: [] }))}>重置跟练勾选</button><p className="student-notice">记录仅在本页内存保存，按课堂、身份及本次发布隔离。刷新后清空。</p></aside><section className="student-panel student-question"><span className="student-eyebrow">教师发布的内容</span><h2>{quiz.title}</h2><p>{quiz.instruction}</p><div className="student-question-text">{quiz.content}</div><pre>{quiz.code || '本次小测没有代码内容'}</pre></section></main><section className="student-b-caption">{captionBlock}<p className="student-muted">手语：{signLabels[caption?.sign.status || 'missing']}</p></section></> : <main className="student-a"><aside className="student-terms"><span className="student-eyebrow">LESSON GLOSSARY</span><h2>本节课术语</h2><p className="student-muted">随教师进度同步，点击查看已确认的解释。名称暂以来源原文显示。</p>{!content && <p>{contentError ? '内容读取失败' : '冻结术语包加载中…'}</p>}{content?.pack.entries.length === 0 && <p>本课堂暂无术语</p>}{content?.pack.entries.map(t => <button className={`student-term student-term-${s?.term_usage.find(u => u.term_id === t.term_id)?.state || 'unseen'}`} key={`${t.term_id}:${t.term_version}`} onClick={e => openTerm(t, e.currentTarget)}><strong>▤ {termLabel(t)}</strong><small>{({ current: '当前正在讲', seen: '已讲到', unseen: '尚未讲到' })[s?.term_usage.find(u => u.term_id === t.term_id)?.state || 'unseen']} · {t.explanation_review === 'confirmed' ? '解释已确认' : '解释待确认'}</small></button>)}<p className="student-notice">字幕下方的 ▤ 术语按钮也可打开同一解释卡。</p></aside><section className="student-center">
      {page && <section className="student-page-terms" aria-labelledby="student-page-terms-title">
        <h2 id="student-page-terms-title">第 {page.page_number} 页术语解释</h2>
        {pageTerms.length ? <ul>{pageTerms.map(({ entry, quote }) => <li key={entry.term_id}>
          <button className="student-page-term-link" onClick={e => openTerm(entry, e.currentTarget)}>{quote}</button>
          <p>{explanation(entry)}</p>
          <small>{termSignCoverage(entry.sign_resource)}</small>
        </li>)}</ul> : <p>本页暂无已确认的术语解释</p>}
      </section>}
      <Player prefs={prefs} setPrefs={setPrefs} frozenPage={frozenPage} ppt={image && page
        ? <img className="student-ppt-image" src={image} alt={`${content?.lesson.title || '现场课件'} · 第 ${page.page_number} 页课件图`} data-page-id={page.id} />
        : <><span className="student-eyebrow">PPT 文本 · {page ? `第 ${page.page_number} 页 / ${deck?.items.length}` : '等待课件'}</span><h2>{content?.lesson.title || '现场课件'}</h2><div className="student-ppt-text" data-page-id={page?.id}>{page ? page.text || '本页暂无提取文字' : contentError ? '课件读取失败，请重试' : '正在读取冻结课件…'}</div><small>当前展示冻结课件文本。</small></>}
        sign={<><span className="student-sign-symbol" aria-hidden="true">✋</span><strong>{signLabels[caption?.sign.status || 'missing']}</strong><small>手语状态占位 · 无媒体播放</small></>} caption={captionBlock} />
      {frozenPage && page && (image || prefs.sign && prefs.primary === 'sign') && <details className="student-ppt-transcript"><summary>查看第 {page.page_number} 页课件文字</summary><p>{page.text || '本页暂无提取文字'}</p></details>}
      </section></main>}
    <div className="student-footer"><span>{environment.studentFooter}</span><div><button aria-pressed={prefs.captions} onClick={() => setPrefs({ ...prefs, captions: !prefs.captions })}>字幕{prefs.captions ? '开' : '关'}</button><button aria-pressed={prefs.sign} onClick={() => setPrefs({ ...prefs, sign: !prefs.sign })}>手语{prefs.sign ? '开' : '关'}</button><button ref={feedbackTrigger} aria-expanded={drawer} aria-controls="student-feedback" onClick={() => setDrawer(!drawer)}>课堂反馈</button></div></div>
    {selected && <section className="student-term-card" role="dialog" aria-modal="false" aria-label="术语解释"><button ref={termClose} className="student-close" aria-label="关闭术语解释" onClick={closeTerm}>×</button><span className="student-eyebrow">本课堂冻结术语包</span><h2>{entry ? termLabel(entry) : selected.term_id}</h2><p>{entry ? explanation(entry) : '当前冻结包无此术语版本，解释待确认'}</p>{entry && <><small>{entry.explanation_review === 'confirmed' ? '专业解释已确认' : '解释待确认'} · {termSignCoverage(entry.sign_resource)}</small><p className="student-muted">{professionalReviewBoundary}</p><p className="student-muted">来源：{entry.sources.map(source => `第 ${content?.deck.items.find(p => p.id === source.ppt_page_id)?.page_number || '?'} 页「${source.quote}」`).join('；') || '暂无来源记录'}</p></>}<button onClick={() => { setDrawer(true); }}>对此术语反馈</button></section>}
    <FeedbackPanel controller={controller} view={view} open={drawer} close={closeDrawer} closeRef={feedbackClose} selected={selected} pack={content?.pack} />
  </>;
}

function Player({ prefs, setPrefs, frozenPage, ppt, sign, caption }: { prefs: Preferences; setPrefs: (p: Preferences) => void; frozenPage: boolean; ppt: React.ReactNode; sign: React.ReactNode; caption: React.ReactNode }) {
  const root = useRef<HTMLDivElement>(null), screen = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<Rect>({ x: 10000, y: 16, w: 250, h: 164 });
  const [fullscreenError, setFullscreenError] = useState('');
  const action = useRef<{ id: number; x: number; y: number; rect: Rect; edge: string; moved: boolean } | null>(null);
  const suppress = useRef(false);
  useEffect(() => {
    const el = screen.current!;
    const observer = new ResizeObserver(() => setRect(r => constrain(r, el.clientWidth, el.clientHeight)));
    observer.observe(el); return () => observer.disconnect();
  }, []);
  const swap = () => setPrefs({ ...prefs, primary: prefs.primary === 'ppt' ? 'sign' : 'ppt' });
  function down(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    suppress.current = false;
    action.current = { id: e.pointerId, x: e.clientX, y: e.clientY, rect, edge: (e.target as HTMLElement).dataset.edge || '', moved: false };
    e.currentTarget.setPointerCapture(e.pointerId); e.currentTarget.focus();
  }
  function move(e: ReactPointerEvent<HTMLDivElement>) {
    const a = action.current, el = screen.current;
    if (!a || !el || a.id !== e.pointerId) return;
    const dx = e.clientX - a.x, dy = e.clientY - a.y;
    a.moved ||= dragged(dx, dy);
    if (a.moved) setRect(gesture(a.rect, dx, dy, a.edge, el.clientWidth, el.clientHeight));
  }
  const end = (e: ReactPointerEvent<HTMLDivElement>) => { if (action.current) { suppress.current = action.current.moved || !!action.current.edge; action.current = null; } if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId); };
  const primary = prefs.primary === 'sign' && prefs.sign ? 'sign' : 'ppt';
  return <div ref={root} className="student-player"><div className={`student-screen${frozenPage && primary === 'ppt' ? ' student-screen-frozen' : ''}`} ref={screen}>
    <section className={`student-main-pane student-${primary}`}>{primary === 'ppt' ? ppt : sign}</section>
    {prefs.sign && <div className={`student-pip student-${primary === 'ppt' ? 'sign' : 'ppt'}`} role="button" tabIndex={0} aria-label="小窗：点击交换；方向键移动，Shift加方向键缩放" style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }} onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onClick={() => { if (suppress.current) { suppress.current = false; return; } swap(); }} onKeyDown={e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); swap(); return; }
      if (e.key.startsWith('Arrow')) { e.preventDefault(); const dx = e.key === 'ArrowLeft' ? -12 : e.key === 'ArrowRight' ? 12 : 0, dy = e.key === 'ArrowUp' ? -12 : e.key === 'ArrowDown' ? 12 : 0; const el = screen.current!; setRect(r => gesture(r, dx, dy, e.shiftKey ? 'se' : '', el.clientWidth, el.clientHeight)); }
    }}><span className="student-pip-hint">点击交换 · 拖动 / 边缘缩放</span>{primary === 'ppt' ? sign : ppt}{['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'].map(edge => <span key={edge} data-edge={edge} className={`student-resize student-resize-${edge}`} />)}</div>}
    {caption}
  </div><div className="student-player-controls"><span>现场学习 · 无视频播放</span><button disabled={!prefs.sign} onClick={swap}>交换主次画面</button><button onClick={() => { const el = screen.current!; setRect(constrain({ x: el.clientWidth - 266, y: 16, w: 250, h: 164 }, el.clientWidth, el.clientHeight)); }}>复位小窗</button><button onClick={async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await root.current?.closest('.student-app')?.requestFullscreen(); } catch { setFullscreenError('当前浏览器无法进入全屏'); } }}>全屏</button>{fullscreenError && <span role="status">{fullscreenError}</span>}</div></div>;
}

function FeedbackPanel({ controller, view, open, close, closeRef, selected, pack }: { controller: ClassroomController; view: ClassroomView; open: boolean; close: () => void; closeRef: React.RefObject<HTMLButtonElement | null>; selected: { term_id: string; term_version: number } | null; pack?: TermPack }) {
  const draft = useMemo(() => new FeedbackDraft(request => controller.execute(request), controller.api?.mode), [controller]);
  useEffect(() => () => draft.dispose(), [draft]);
  const state = useSyncExternalStore(draft.subscribe, draft.getSnapshot);
  const [type, setType] = useState<FeedbackBody['type']>('explanation_unclear');
  const [term, setTerm] = useState(''), [captionId, setCaptionId] = useState('');
  useEffect(() => { setTerm(selected ? `${selected.term_id}:${selected.term_version}` : ''); }, [selected]);
  const s = view.snapshot;
  const termRef = pack?.entries.find(t => `${t.term_id}:${t.term_version}` === term);
  const caption = s?.captions.find(c => c.id === captionId);
  if (!open) return null;
  return <aside className="student-feedback" id="student-feedback" role="dialog" aria-modal="false" aria-labelledby="student-feedback-title"><button ref={closeRef} className="student-close" aria-label="关闭反馈" onClick={close}>×</button><span className="student-eyebrow">LEARNING FEEDBACK</span><h2 id="student-feedback-title">课堂反馈</h2><p className="student-muted">反馈用于课程修订，不计入成绩。默认关联当前页。</p><form onSubmit={e => {
    e.preventDefault();
    if (!s || !controller.api || !isCurrent(view) || state.retry || !state.text.trim() || state.text.trim().length > 1000) return;
    const body: FeedbackBody = { type, text: state.text.trim(), ppt_page_id: s.current_ppt_page_id, ...(termRef ? { term_id: termRef.term_id, term_version: termRef.term_version } : {}), ...(caption ? { caption_id: caption.id, caption_text_version: caption.text_version } : {}) };
    void draft.send(controller.api.prepare(s.classroom_id, 'feedback', body, s.version));
  }}><fieldset disabled={state.busy || !!state.retry}><label>反馈类型<select aria-label="反馈类型" value={type} onChange={e => setType(e.target.value as FeedbackBody['type'])}><option value="explanation_unclear">术语解释不清楚</option><option value="sign_unclear">手语不清楚</option><option value="other">其他问题</option></select></label><p className="student-notice">关联课件页：{s?.current_ppt_page_id || '尚未同步'}</p><label>关联术语<select aria-label="关联术语" value={term} onChange={e => setTerm(e.target.value)}><option value="">不关联术语</option>{pack?.entries.map(t => <option key={t.term_id} value={`${t.term_id}:${t.term_version}`}>{termLabel(t)}（版本 {t.term_version}）</option>)}</select></label><label>关联字幕<select aria-label="关联字幕" value={captionId} onChange={e => setCaptionId(e.target.value)}><option value="">不关联字幕</option>{s?.captions.map(c => <option key={c.id} value={c.id}>{c.text}（版本 {c.text_version}）</option>)}</select></label><label>反馈内容（1–1000字）<textarea required maxLength={1000} value={state.text} onChange={e => draft.edit(e.target.value)} /></label></fieldset><small>{state.text.length} / 1000</small><p role="status">{state.message}</p>{state.retry ? <button type="button" disabled={state.busy || !isCurrent(view)} onClick={() => void draft.send(state.retry!)}>使用原幂等请求重试</button> : <button type="submit" disabled={state.busy || !isCurrent(view) || !state.text.trim()}> {state.busy ? '提交中…' : '提交反馈'}</button>}{state.retry && <p className="student-muted">重试将复用第一次发送的关联内容、正文、版本和幂等键。</p>}</form></aside>;
}



import { useState } from 'react';
import { professionalReviewBoundary, requestIdentity, type Course, type Lesson, type MockUser, type Page, type Term } from '../shared';
import type { ClassroomCreateSession } from './classroom-create';
import type { PptxImportSession } from './pptx-import';

function classroomLink(id: string, user: MockUser) {
  const url = new URL(window.location.href);
  url.searchParams.set('classroom', id);
  url.searchParams.set('user', requestIdentity(user, 'persistent-development').value);
  return url.href;
}

const signLabels = { missing: '资源缺失', pending: '处理中', available: '资源可用', failed: '转换失败', text_only: '仅文本' };

function TermDetails({ term, pages }: { term: Term; pages: readonly Page[] }) {
  const sign = term.sign_resource;
  return <div className="pptx-create-term-details">
    <p>术语 ID {term.id}<br/>手语资源：{signLabels[sign?.status] ?? '状态未知'} · 资源审核：{sign?.review === 'confirmed' ? '已确认' : sign?.review === 'pending' ? '待确认' : '状态未知'}</p>
    {Array.isArray(term.sources) && term.sources.length > 0 && <ul>{term.sources.map((source, index) => {
      const page = pages.find(page => page.id === source?.ppt_page_id && page.deck_version === source.deck_version);
      return <li key={index}>{page ? `第 ${page.page_number} 页` : '来源页'} {source?.ppt_page_id} · deck v{source?.deck_version} · 区块 {source?.region_id}「{source?.quote}」</li>;
    })}</ul>}
  </div>;
}

export function ClassroomCreatePanel({ session, imported, course, lesson, enabled }: {
  session: ClassroomCreateSession; imported: PptxImportSession; course?: Course; lesson?: Lesson; enabled: boolean;
}) {
  const [copyStatus, setCopyStatus] = useState('');
  const room = session.classroom, pages = imported.pages;
  const choice = session.choice(pages);
  const terms = choice?.terms ?? [];
  const options = session.termOptions(pages);
  const available = enabled && session.available(course, imported);
  const disabled = !available || session.busy || session.locked;
  const studentLink = room && session.verified ? classroomLink(room.id, 'student-demo') : '';
  async function copy(value: string, label: string) {
    try { await navigator.clipboard.writeText(value); setCopyStatus(`已复制${label}`); }
    catch { setCopyStatus(`复制失败，可手动选取${label}`); }
  }
  return <section className="pptx-create" aria-label="从本次导入创建课堂">
    <h3>用此版本创建课堂</h3>
    <p>创建后课堂为未开课。进入新课堂后，可在 C 页点击「开始课堂」。</p>
    {!available && !session.locked && <p className="teacher-notice">仅持久化开发 owner 可使用已核对的本次导入课件创建课堂。</p>}
    <form onSubmit={event => { event.preventDefault(); if (!disabled) { setCopyStatus(''); void session.create(course, imported); } }}>
      <p>课次 {lesson?.title ?? '—'} · {lesson?.id ?? '—'}<br/>deck {imported.task?.deck_id ?? '—'} · v{imported.task?.deck_version ?? '—'}</p>
      <label>初始页 <select aria-label="初始页" value={choice?.pageId ?? ''} disabled={disabled}
        onChange={event => { if (pages) session.selectPage(pages, event.target.value); }}>
        <option value="" disabled>请选择初始页</option>
        {pages?.map(page => <option value={page.id} key={page.id}>第 {page.page_number} 页 · {page.text.slice(0, 36) || '空白页'}</option>)}
      </select></label>
      <fieldset className="pptx-create-terms">
        <legend>选入课程术语（可选）</legend>
        <p>默认不选入术语。可手动读取课程术语，选择来源均匹配本次课件的已收录、已确认版本。</p>
        <button type="button" disabled={disabled} onClick={() => void session.loadTerms(course, imported)}>
          {session.termListError ? '重试读取课程术语（仅 GET）' : options ? '刷新课程术语（仅 GET）' : '读取课程术语（仅 GET）'}
        </button>
        {session.termListError && <p className="teacher-error" role="alert">{session.termListError}</p>}
        {options?.length === 0 && <p>当前课程暂无术语。</p>}
        {options && pages && <>
          <p className="teacher-muted">{professionalReviewBoundary}</p>
          {options.map(({ term, reason }) => {
            const selected = terms.find(item => item.id === term.id);
            return <div className="pptx-create-term" key={term.id}>
              {selected && selected.version !== term.version && <p className="teacher-notice">
                {term.name} 的列表版本为 v{term.version}，仍保留已选 v{selected.version}。勾选可选的新版本后，请重新确认。
              </p>}
              <label><input type="checkbox" checked={selected?.version === term.version} disabled={disabled || !!reason}
                onChange={event => session.selectTerm(pages, term.id, term.version, event.target.checked)}/>
                {' '}{term.name} · v{term.version}{reason && ` · 不可选：${reason}`}</label>
              <TermDetails term={term} pages={pages}/>
            </div>;
          })}
        </>}
      </fieldset>
      {terms.length > 0 && <div className="pptx-create-selection">
        <p>拟冻结初始页 {pages?.find(page => page.id === choice?.pageId)?.page_number ?? '未选'} · {choice?.pageId || '未选'}</p>
        <ul>{terms.map(term => <li key={term.id}>{term.name} · {term.id} · v{term.version}
          <button type="button" disabled={disabled} onClick={() => { if (pages) session.selectTerm(pages, term.id, term.version, false); }}
            aria-label={`移除 ${term.name} v${term.version}`}>移除</button>
          {pages && !options?.some(({ term: option }) => option.id === term.id && option.version === term.version) &&
            <TermDetails term={term} pages={pages}/>}
        </li>)}</ul>
      </div>}
      <label className="pptx-create-confirm"><input type="checkbox" checked={choice?.confirmed ?? false}
        disabled={disabled || !choice?.pageId} onChange={event => { if (pages) session.confirmSelection(pages, event.target.checked); }}/>
        {' '}{terms.length ? '我确认冻结以上术语版本及初始页' : '我确认术语包为空'}</label>
      <button className="teacher-primary" type="submit" disabled={disabled || !choice?.confirmed}>创建未开课课堂</button>
    </form>
    {session.busy && <p role="status">{session.loadingTerms ? '正在读取课程术语…' : room && !session.verified ? '正在核对新课堂冻结资源…' : '正在处理课堂创建请求…'}</p>}
    {session.error && <p className="teacher-error" role="alert">{session.error}</p>}
    {session.latestLesson && <p className="teacher-notice">最新课次 {session.latestLesson.title} · {session.latestLesson.id} · v{session.latestLesson.version}</p>}
    {session.replayNeeded && <button disabled={session.busy} onClick={() => void session.replay()}>使用原请求与幂等键重试创建</button>}
    {room && <div className="pptx-create-result">
      <p>新课堂 UUID <strong data-testid="created-classroom-id">{room.id}</strong></p>
      {session.verified ? <>
        <p role="status">创建成功 · 未开课 · 课堂 v0 · seq0 · {session.frozenTerms.length ? `已冻结 ${session.frozenTerms.length} 项术语` : '术语包为空'}</p>
        {session.frozenTerms.length > 0 && <ul aria-label="已冻结术语版本">{session.frozenTerms.map(term =>
          <li key={term.id}>{term.name} · {term.id} · v{term.version}</li>)}</ul>}
        <p>冻结 deck {room.deck_id} · v{room.deck_version}<br/>初始页 {room.current_ppt_page_id}</p>
        <div className="teacher-actions">
          <a href={classroomLink(room.id, 'teacher-demo')}>进入新课堂</a>
          <button onClick={() => void copy(room.id, '课堂 UUID')}>复制课堂 UUID</button>
          <button onClick={() => void copy(studentLink, '学生连接链接')}>复制学生连接链接</button>
        </div>
        <p>供本课程已有学生身份使用 <a href={studentLink}>{studentLink}</a></p>
        {copyStatus && <p role="status">{copyStatus}</p>}
      </> : <button disabled={session.busy} onClick={() => void session.retryVerification()}>重试新课堂核对（仅 GET）</button>}
    </div>}
  </section>;
}

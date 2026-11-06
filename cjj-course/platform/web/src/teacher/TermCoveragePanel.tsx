import { useId, useLayoutEffect, useMemo, useReducer, useState } from 'react';
import { coverageScope, coverageStatus, TermCoverageSession, type CoverageApi, type TermCoverageTarget } from './term-coverage';

function MarkCandidate({ pages, session }: { pages: TermCoverageTarget['pages']; session: TermCoverageSession }) {
  const id = useId();
  const [pageId, setPageId] = useState('');
  const [regionId, setRegionId] = useState('');
  const [quote, setQuote] = useState('');
  const [message, setMessage] = useState<{ text: string; error: boolean }>();
  const page = pages.find(item => item.id === pageId);
  const region = page?.regions.find(item => item.id === regionId);

  function resetQuote() {
    setQuote('');
    setMessage(undefined);
  }

  return <fieldset className="pptx-create-terms">
    <legend>从区块原文手动标记候选</legend>
    <label>候选所在页 <select value={pageId} onChange={event => {
      setPageId(event.target.value);
      setRegionId('');
      resetQuote();
    }}>
      <option value="" disabled>请选择页</option>
      {pages.map(item => <option value={item.id} key={item.id}>第 {item.page_number} 页</option>)}
    </select></label>
    {page && <label>候选所在区块 <select value={regionId} onChange={event => {
      setRegionId(event.target.value);
      resetQuote();
    }}>
      <option value="" disabled>请选择区块</option>
      {page.regions.filter(item => item.text.trim()).map(item =>
        <option value={item.id} key={item.id}>{item.id} · {item.kind} · {item.text.slice(0, 36)}</option>)}
    </select></label>}
    {page && !page.regions.some(item => item.text.trim()) && <p>本页没有可核对的文字区块。</p>}
    {page && region && <>
      <label htmlFor={`${id}-source`}>区块原文（选中文字可带入引文）</label>
      <textarea id={`${id}-source`} readOnly value={region.text} onSelect={event => {
        const { value, selectionStart, selectionEnd } = event.currentTarget;
        if (selectionStart !== selectionEnd) {
          setQuote(value.slice(selectionStart, selectionEnd));
          setMessage(undefined);
        }
      }}/>
      <label htmlFor={`${id}-quote`}>候选引文</label>
      <textarea id={`${id}-quote`} value={quote} onChange={event => {
        setQuote(event.target.value);
        setMessage(undefined);
      }}/>
      <button type="button" disabled={!quote.trim()} onClick={() => {
        const error = session.mark(page.id, region.id, quote);
        setMessage({ text: error || '已标记此引文，候选清单已更新。', error: !!error });
      }}>标记候选</button>
    </>}
    {message && <p role={message.error ? 'alert' : 'status'}>{message.text}</p>}
  </fieldset>;
}

function CoverageScope({ target, api }: { target: TermCoverageTarget; api: CoverageApi }) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  // The parent keys this component by the verified import scope. A new API or page projection also invalidates the session.
  const session = useMemo(() => new TermCoverageSession(target, api, redraw), [api, target.pages]);
  useLayoutEffect(() => {
    session.activate();
    return () => session.dispose();
  }, [session]);

  const hasText = target.pages.some(page => page.regions.some(region => region.text.trim()));
  const candidates = session.candidates;
  return <>
    <p>备课课次 {target.lessonTitle ?? target.lessonId} · 课件 {target.deckId} v{target.deckVersion} · {target.pages.length} 页</p>
    <button type="button" disabled={session.busy} onClick={() => void session.check()}>
      {session.error ? '重试读取课程术语' : candidates ? '重新检查术语覆盖' : '检查术语覆盖'}
    </button>
    {session.busy && <p role="status">正在读取当前课程术语并检查课件区块…</p>}
    {session.error && <p className="teacher-error" role="alert">{session.error}</p>}
    {!hasText && <p>本课件没有可核对的文字区块。</p>}
    {candidates && <>
      <p role="status">{candidates.length ? `候选术语 ${candidates.length} 项` : hasText ? '课件文字区块未命中当前课程术语。' : '候选术语 0 项'}</p>
      {hasText && <MarkCandidate pages={target.pages} session={session}/>}
      {candidates.length > 0 && <ul aria-label="术语覆盖候选">
        {candidates.map(({ id, name, term, evidence }) => {
          const status = coverageStatus(term, target);
          const pages = [...new Set(evidence.map(hit => hit.pageNumber))];
          return <li className="pptx-create-term" key={JSON.stringify([!!term, id])}>
            <h4>{name}{term && ` · v${term.version}`}</h4>
            <p>{pages.map(number => `第 ${number} 页`).join('、')}<br/>
              {status.inclusion} · {status.explanation} · {status.sign}<br/>
              {status.selectionReason ? `此课件不可选用：${status.selectionReason}` : '此课件可选用此术语版本'}</p>
            <ul aria-label={`${name}的课件引文`}>{evidence.map(hit =>
              <li key={JSON.stringify([hit.ppt_page_id, hit.region_id, hit.quote])}>
                第 {hit.pageNumber} 页 · 区块 {hit.region_id}（{hit.regionKind}） · {[hit.automatic && '自动命中', hit.manual && '手动标记'].filter(Boolean).join('、')}
                <blockquote className="teacher-pre">{hit.quote}</blockquote>
                {hit.manual && <button type="button" onClick={() => session.removeMark(hit)}>移除此引文的手动标记</button>}
              </li>)}</ul>
          </li>;
        })}
      </ul>}
    </>}
  </>;
}

export function TermCoveragePanel({ target, api }: { target: TermCoverageTarget | null; api?: CoverageApi }) {
  const available = api?.mode === 'persistent-development' && api.user === 'teacher-demo';
  return <section className="pptx-create" aria-label="课件术语覆盖">
    <h3>课件术语覆盖</h3>
    <p className="teacher-muted">自动检查仅在已提取的文字区块内，按当前课程术语的名称、英文、代码和别名逐字匹配。
      英文忽略大小写，拉丁字母、数字及下划线按词边界匹配。图片内的字和漏匹配术语需人工核对。</p>
    <p className="teacher-muted">清单仅供核对。手语覆盖依据系统已有资源记录，伙伴的实际识别覆盖待接入。
      录入、收录和确认解释请使用「课程术语」。创建课堂时请明确选入术语版本，课堂使用该版本已保存的来源页。</p>
    {available && target ? <CoverageScope key={coverageScope(target)} target={target} api={api}/>
      : <p className="teacher-notice">{available ? '请先解析课件并核对来源与页清单。' : '仅持久化开发 owner 在课堂同步就绪后可检查术语覆盖。'}</p>}
  </section>;
}

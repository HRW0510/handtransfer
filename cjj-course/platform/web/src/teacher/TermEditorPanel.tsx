import { useEffect } from 'react';
import type { Page, Term, TermSource } from '../shared';
import type { TermEditorSession } from './term-editor';

const reviewLabels = { pending: '待审核', confirmed: '已确认', rejected: '已拒绝' };
const inclusionLabels = { candidate: '候选', included: '已收录', ignored: '已忽略', merged: '已合并（只读）' };
const signLabels = { missing: '资源缺失', pending: '处理中', available: '资源可用', failed: '转换失败', text_only: '仅文本' };

export function TermEditorPanel({ editor, terms, status, pages, courseId, enabled, verified, refresh }: {
  editor: TermEditorSession; terms: Term[] | null; status: string; pages: Page[]; courseId: string; enabled: boolean;
  verified: Record<string, number>; refresh: () => void;
}) {
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (editor.retry || editor.dirty) event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [editor]);
  const draft = editor.draft;
  const locked = editor.busy || editor.loading || !!editor.retry;
  const locate = (source: TermSource) => pages.find(page => page.id === source.ppt_page_id && page.deck_version === source.deck_version)?.regions.some(region => region.id === source.region_id);
  const addSource = () => {
    const page = pages.find(item => item.regions.length);
    if (!page || !draft) return;
    const region = page.regions[0];
    editor.update({ sources: [...draft.sources, { ppt_page_id: page.id, deck_version: page.deck_version, region_id: region.id, quote: region.text }] });
  };
  const replaceLocator = (index: number, locator: string) => {
    if (!draft) return;
    const [pageId, regionId] = locator.split('\0');
    const page = pages.find(item => item.id === pageId), region = page?.regions.find(item => item.id === regionId);
    if (!page || !region) return;
    editor.update({ sources: draft.sources.map((source, i) => i === index ? { ppt_page_id: page.id, deck_version: page.deck_version, region_id: region.id, quote: region.text } : source) });
  };
  return <section className="term-workspace" aria-label="课程当前术语工作区">
    <div className="teacher-panel-head"><div><h2>课程当前术语</h2><p>课程 {courseId} · 当前可变版本；与本课堂冻结包分开保存和展示。</p></div><button disabled={!enabled || locked} onClick={refresh}>刷新当前术语</button></div>
    <p className="teacher-notice">专业解释审核、收录状态、手语资源审核是三个不同维度。确认解释不代表手语资源已审核或手语可懂度已确认；本页只读展示后两者。</p>
    <p role={status.startsWith('读取失败') ? 'alert' : 'status'}>{status}</p>
    {enabled && <div className="teacher-actions"><button className="teacher-primary" disabled={locked} onClick={() => { if (editor.confirmDiscard()) editor.beginNew(); }}>新建术语</button>{editor.active && <button disabled={locked} onClick={() => { if (editor.confirmDiscard()) editor.close(); }}>关闭术语草稿</button>}</div>}
    {!enabled && <p className="teacher-notice">Mock 仅保留课堂冻结包只读展示。当前术语工作区仅在持久化开发、当前课堂与课程已校验、有效 owner 教师且同步就绪时启用；无权限时不能读取草稿。</p>}
    {terms?.map(term => <article className="teacher-term term-current" key={term.id} data-testid="current-term" data-term-id={term.id} data-version={term.version}>
      <div className="teacher-panel-head"><h3>{term.name} · {term.id} v{term.version}</h3><span className="teacher-chip">{inclusionLabels[term.inclusion]}</span></div>
      {verified[term.id] !== undefined && <p className="teacher-notice">本次已核对 v{verified[term.id]}{term.version > verified[term.id] ? `；列表已由并发操作推进到更新的 v${term.version}，保留最新项。` : '；列表当前版本一致。'}</p>}
      <p><b>{term.english || '无英文'}</b> · 编码 {term.code || '无'} · 别名 {term.aliases.join('、') || '无'}</p><p>{term.explanation || '暂无专业解释'}</p>
      <p>专业解释：{reviewLabels[term.explanation_review]} · 审核人 {term.reviewed_by ?? '—'}<br/>手语资源：{signLabels[term.sign_resource.status]} · 资源审核：{term.sign_resource.review === 'confirmed' ? '已确认' : '待确认'}（只读，不等于可懂度确认）</p>
      {term.sources.map((source, index) => <blockquote key={`${source.ppt_page_id}-${source.region_id}-${index}`}>“{source.quote}”<small>页 {source.ppt_page_id} · deck v{source.deck_version} · 区块 {source.region_id}</small></blockquote>)}
      {term.inclusion === 'merged' ? <p className="teacher-notice">已合并至 {term.merged_into_id ?? '其他术语'}；编辑与专业审核均只读。</p> : enabled && <div className="teacher-actions">
        <button disabled={locked} onClick={() => { if (editor.confirmDiscard()) void editor.editCurrent(term.id); }}>编辑当前术语 {term.id}</button>
        <button disabled={locked || editor.dirty} onClick={() => void editor.review(term.id, 'confirmed')}>确认专业解释 {term.id}</button>
        <button className="teacher-danger" disabled={locked || editor.dirty} onClick={() => void editor.review(term.id, 'rejected')}>拒绝专业解释 {term.id}</button>
      </div>}
    </article>)}
    {editor.retry && <div className="teacher-error" role="alert"><p>{editor.needsVerification
      ? <><b>写入已返回，请重试术语核对。</b> 只读取指定版本并刷新课程列表；普通保存、新建、编辑、审核和关闭均锁定。</>
      : <><b>结果待核对，请使用原术语请求重试。</b> 服务器可能已经保存；普通保存、新建、编辑、审核和关闭均锁定，只能原键重放。</>}</p><button disabled={!enabled || editor.busy} onClick={() => void editor.retryOriginal()}>{editor.needsVerification ? '重试术语核对' : '使用原术语请求重试'}</button></div>}
    {editor.active && <section className="term-editor" aria-label="术语编辑器" aria-busy={locked}>
      <h3>{editor.termId ? `编辑 ${editor.termId}` : '新建术语（默认候选 / 待审核）'}</h3>
      <p role="status">{editor.dirty ? '有未保存修改；必须先保存再审核' : '草稿与当前编辑基线一致'}{editor.baseVersion !== null ? ` · CAS 基线 v${editor.baseVersion}` : ''}。保存不更新课堂冻结包或学生端。</p>
      {editor.loading && <p role="status">正在 GET 当前术语版本…</p>}
      {draft && <fieldset disabled={locked || !enabled}><legend>术语内容</legend>
        <label>术语名称<input aria-label="术语名称" value={draft.name} onChange={e => editor.update({ name: e.target.value })}/></label>
        <label>英文<input aria-label="术语英文" value={draft.english} onChange={e => editor.update({ english: e.target.value })}/></label>
        <label>编码<input aria-label="术语编码" value={draft.code} onChange={e => editor.update({ code: e.target.value })}/></label>
        <label>别名（每行一个）<textarea aria-label="术语别名" value={draft.aliases.join('\n')} onChange={e => editor.update({ aliases: e.target.value.split('\n').filter(Boolean) })}/></label>
        <label>专业解释<textarea aria-label="专业解释" value={draft.explanation} onChange={e => editor.update({ explanation: e.target.value })}/></label>
        {editor.termId ? <label>收录状态<select aria-label="收录状态" value={draft.inclusion} onChange={e => editor.update({ inclusion: e.target.value as Term['inclusion'] })}><option value="candidate">候选</option><option value="included">收录</option><option value="ignored">忽略</option></select></label>
          : <p aria-label="新建默认状态">收录状态：<b>候选 / 待审核</b>（创建固定默认值；保存后的编辑阶段可修改收录）</p>}
        <fieldset><legend>来源（当前冻结课件真实页与区块）</legend>
          {draft.sources.map((source, index) => { const current = locate(source); return <div className="term-source" key={index}>
            <label>来源页与区块 {index + 1}<select aria-label={`来源页与区块 ${index + 1}`} value={current ? `${source.ppt_page_id}\0${source.region_id}` : ''} disabled={!current} onChange={e => replaceLocator(index, e.target.value)}>
              {!current && <option value="">历史来源：{source.ppt_page_id} · deck v{source.deck_version} · {source.region_id}（当前 deck 无法定位，原样保留）</option>}
              {pages.flatMap(page => page.regions.map(region => <option key={`${page.id}-${region.id}`} value={`${page.id}\0${region.id}`}>第 {page.page_number} 页 · {region.id} · deck v{page.deck_version}</option>))}
            </select></label>
            <label>原文引文 {index + 1}<textarea aria-label={`原文引文 ${index + 1}`} readOnly={!current} value={source.quote} onChange={e => editor.update({ sources: draft.sources.map((item, i) => i === index ? { ...item, quote: e.target.value } : item) })}/></label>
            <small>{current ? '引文必须是该区块原文的非空子串。' : '当前冻结 deck 无此来源；保留已有来源信息，不可在此改写。'}</small>
            <button disabled={!current} onClick={() => editor.update({ sources: draft.sources.filter((_item, i) => i !== index) })}>删除来源 {index + 1}</button>
          </div>; })}
          <button disabled={!pages.some(page => page.regions.length)} onClick={addSource}>新增当前课件来源</button>
        </fieldset>
      </fieldset>}
      {editor.error && <p className="teacher-error" role="alert">{editor.error}</p>}
      {editor.message && <p className="teacher-notice" role="status">{editor.message}</p>}
      {editor.latest && editor.error.includes('409') && <p className="teacher-notice">人工核对对象：{editor.latest.id} · 最新 v{editor.latest.version}；草稿未改变。</p>}
      <div className="teacher-actions"><button className="teacher-primary" disabled={!enabled || locked || !draft || !editor.dirty} onClick={() => void editor.save(courseId, pages)}>保存术语新版本</button></div>
    </section>}
    {!editor.active && editor.error && <p className="teacher-error" role="alert">{editor.error}</p>}
    {!editor.active && editor.message && <p className="teacher-notice" role="status">{editor.message}</p>}
  </section>;
}

import { useEffect } from 'react';
import type { Page, Quiz } from '../shared';
import type { QuizEditorSession } from './quiz-editor';

export function QuizVersionStatus({ chosen, currentVersion, published }: { chosen?: Quiz; currentVersion: number; published?: Quiz | null }) {
  return <div className="quiz-version-status" aria-label="小测版本状态">
    <p><b>当前已保存版本</b>：{chosen ? `${chosen.id} v${currentVersion || chosen.version}` : '尚未选择'}</p>
    <p><b>当前发布版本</b>：{published ? `${published.id} v${published.version}（活动快照，内容编辑不会改变它）` : '当前没有活动小测'}</p>
    {chosen && currentVersion > chosen.version && <p className="teacher-notice">正在只读预览历史 v{chosen.version}；点击“编辑当前版本”会重新 GET 当前 v{currentVersion}，不会覆盖历史。</p>}
  </div>;
}

export function QuizEditorPanel({ editor, pages, lessonId, enabled, currentVersion, published, editId }: {
  editor: QuizEditorSession; pages: Page[]; lessonId: string; enabled: boolean; currentVersion: number; published?: Quiz | null; editId: string;
}) {
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (editor.retry || editor.dirty) event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [editor]);
  const draft = editor.draft;
  const outsidePageIds = draft?.ppt_page_ids.filter(id => !pages.some(page => page.id === id)) ?? [];
  const newStep = () => editor.update({ steps: [...(draft?.steps ?? []), { id: crypto.randomUUID(), text: '' }] });
  const move = (index: number, offset: number) => {
    if (!draft) return;
    const target = index + offset;
    if (target < 0 || target >= draft.steps.length) return;
    const steps = draft.steps.map(step => ({ ...step }));
    [steps[index], steps[target]] = [steps[target], steps[index]];
    editor.update({ steps });
  };
  return <section className="quiz-editor" aria-label="小测编辑器" aria-busy={editor.busy || editor.loading}>
    <div className="teacher-actions">
      <button className="teacher-primary" disabled={!enabled || editor.busy || !!editor.retry} onClick={() => { if (editor.confirmDiscard()) editor.beginNew(); }}>新建小测</button>
      <button disabled={!enabled || editor.busy || !!editor.retry || !editId} onClick={() => { if (editor.confirmDiscard()) void editor.editCurrent(editId); }}>编辑当前版本</button>
      {editor.active && <button disabled={editor.busy || !!editor.retry} onClick={() => { if (editor.confirmDiscard()) editor.close(); }}>关闭草稿</button>}
    </div>
    {!enabled && <p className="teacher-notice">Mock 未提供小测内容保存 API；仅在持久化开发、有效教师课堂作用域、内容已加载且同步就绪时可新建/编辑/保存。不会用内存或提示伪造成功。</p>}
    {editor.active && <>
      <h3>正在编辑草稿{editor.quizId ? ` · ${editor.quizId}` : ' · 新建'}</h3>
      <p role="status">{editor.dirty ? '有未保存修改' : '草稿与当前编辑基线一致'}{editor.baseVersion !== null ? ` · 编辑 CAS 基线 v${editor.baseVersion}` : ''}；保存追加新版本，不自动发布。</p>
      {published && <p className="teacher-notice">当前发布版本仍为 {published.id} v{published.version}，本草稿保存不会改变活动快照。</p>}
      {editor.loading && <p role="status">正在 GET 当前小测版本…</p>}
      {editor.retry && <p className="teacher-error" role="alert">{editor.needsVerification
        ? <><b>写入已返回，请重试保存核对。</b> 只读取已保存版本并刷新列表；核对完成前，编辑、普通保存、新建/切换和关闭已锁定。</>
        : <><b>结果待核对，请使用原请求重试。</b> 服务器可能已经保存；编辑、普通保存、新建/切换和关闭已锁定，只有原请求重试可用。</>}</p>}
      {draft && <fieldset disabled={editor.busy || editor.loading || !enabled || !!editor.retry}>
        <legend>小测内容（不含答案与评分）</legend>
        <label>小测标题<input aria-label="小测标题" autoFocus value={draft.title} onChange={e => editor.update({ title: e.target.value })}/></label>
        <label>小测说明<textarea aria-label="小测说明" value={draft.instruction} onChange={e => editor.update({ instruction: e.target.value })}/></label>
        <label>小测正文<textarea aria-label="小测正文" value={draft.content} onChange={e => editor.update({ content: e.target.value })}/></label>
        <label>代码（可选）<textarea aria-label="小测代码" value={draft.code} onChange={e => editor.update({ code: e.target.value })}/></label>
        <section><h4>跟练步骤</h4>{draft.steps.map((step, index) => <div className="quiz-step" key={step.id}>
          <label>步骤 {index + 1}<textarea aria-label={`跟练步骤 ${index + 1}`} value={step.text} onChange={e => editor.update({ steps: draft.steps.map(item => item.id === step.id ? { ...item, text: e.target.value } : item) })}/></label>
          <small>稳定 ID：{step.id}</small><div className="teacher-actions"><button disabled={index === 0} onClick={() => move(index, -1)}>上移步骤 {index + 1}</button><button disabled={index === draft.steps.length - 1} onClick={() => move(index, 1)}>下移步骤 {index + 1}</button><button disabled={draft.steps.length === 1} onClick={() => editor.update({ steps: draft.steps.filter(item => item.id !== step.id) })}>删除步骤 {index + 1}</button></div>
        </div>)}<button onClick={newStep}>新增跟练步骤</button></section>
        <fieldset><legend>关联当前冻结课件页</legend>
          {outsidePageIds.length > 0 && <p className="teacher-notice">草稿保留了其他课件的关联页。保存新版本前，请移除这些草稿关联并选择本课堂冻结页。历史版本仍保留原关联。</p>}
          {outsidePageIds.map(id => <div key={id} className="teacher-actions">
            <span>其他课件页 {id}</span><button onClick={() => editor.update({ ppt_page_ids: draft.ppt_page_ids.filter(pageId => pageId !== id) })}>从草稿移除关联页 {id}</button>
          </div>)}
          {pages.map(page => <label className="quiz-page-choice" key={page.id}><input type="checkbox" checked={draft.ppt_page_ids.includes(page.id)} onChange={e => editor.update({ ppt_page_ids: e.target.checked ? [...draft.ppt_page_ids, page.id] : draft.ppt_page_ids.filter(id => id !== page.id) })}/>第 {page.page_number} 页 · {page.text.slice(0, 40)}</label>)}
        </fieldset>
      </fieldset>}
      {editor.error && <p className="teacher-error" role="alert">{editor.error}</p>}
      {editor.message && <p className="teacher-notice" role="status">{editor.message}</p>}
      {editor.latest && editor.error.includes('409') && <p className="teacher-notice">人工核对对象：{editor.latest.id} · 最新 v{editor.latest.version}；草稿未改变。</p>}
      <div className="teacher-actions"><button className="teacher-primary" disabled={!enabled || editor.busy || editor.loading || !!editor.retry || !draft || !editor.dirty} onClick={() => void editor.save(lessonId, pages.map(page => page.id))}>保存为新版本（不发布）</button>{editor.retry && <button disabled={!enabled || editor.busy} onClick={() => void editor.retryOriginal()}>{editor.needsVerification ? '重试保存核对' : '使用原小测请求重试'}</button>}</div>
    </>}
  </section>;
}

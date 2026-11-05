import { useEffect, useState } from 'react';
import type { Deck, Lesson } from '../shared';
import { PPTX_MAX_FILE_BYTES, type PptxImportSession } from './pptx-import';

const statusLabels = { queued: '已入队 queued', processing: '解析中 processing', ready: '解析完成 ready', failed: '解析失败 failed' };

export function PptxImportPanel({ editor, lesson, frozenDeck, enabled }: {
  editor: PptxImportSession; lesson?: Lesson; frozenDeck?: Deck; enabled: boolean;
}) {
  const [pageId, setPageId] = useState('');
  const pages = editor.pages;
  useEffect(() => { setPageId(pages?.[0]?.id ?? ''); }, [pages]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (editor.pendingUpload) event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [editor]);
  const selected = pages?.find(page => page.id === pageId) ?? pages?.[0];
  const task = editor.task;
  return <section className="teacher-panel pptx-import-panel" aria-label="PPTX 上传与解析预览" aria-busy={editor.busy}>
    <div className="teacher-panel-head"><div><h2>PPTX 上传与解析预览</h2><p>目标为当前课堂课次：{lesson?.title ?? '—'} · {lesson?.id ?? '—'}</p></div><span className="teacher-chip">{task ? statusLabels[task.status] : editor.pendingUpload ? '上传结果待确认' : editor.busy ? '上传中' : '尚未导入'}</span></div>
    <div className="pptx-scope-grid">
      <p><b>当前课堂冻结课件 · 只读</b><br/>{frozenDeck ? `${frozenDeck.deck_id} · v${frozenDeck.deck_version} · ${frozenDeck.items.length} 页` : '等待冻结课件核对'}<br/><small>学生端、术语来源和课堂继续使用此冻结版本；导入不会自动换版或新建课堂。</small></p>
      <p><b>本次导入课件 · 待用版本</b><br/>{task?.deck_id ? `${task.deck_id} · v${task.deck_version ?? '—'}` : '尚未取得 deck 版本'}<br/><small>{task ? `任务 ${task.id} · 任务 v${task.version}` : '后端暂无任务列表；请保留任务 ID 以便刷新页面后恢复。'}</small></p>
    </div>
    {!enabled && <p className="teacher-notice" data-testid="pptx-readonly">Mock / 无权限：冻结课件只读。只有持久化开发模式中课堂作用域已就绪且课程 owner 核对一致的教师可上传。</p>}
    <div className="teacher-actions pptx-upload-controls">
      <label>选择 PPTX 文件<input aria-label="选择 PPTX 文件" type="file" accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation" disabled={!enabled || editor.busy || editor.locked} onChange={event => editor.selectFile(event.target.files?.[0] ?? null)}/></label>
      <button className="teacher-primary" disabled={!enabled || editor.busy || editor.locked || !editor.file} onClick={() => void editor.upload()}>上传并创建解析任务</button>
      {editor.pendingUpload && <button disabled={!enabled || editor.busy} onClick={() => void editor.retryOriginalUpload()}>使用原文件与幂等键重试</button>}
    </div>
    <p className="teacher-muted">仅 .pptx，非空且不超过 {PPTX_MAX_FILE_BYTES / 1024 / 1024} MiB。每次新上传先 GET 最新课次版本；multipart 只有 file 部件，boundary 由浏览器生成。后端保留最终校验。</p>
    {editor.pendingUpload && <p className="teacher-error" role="alert"><b>待确认且尚未取得可信任务 ID。</b> 换文件、新上传和按 ID 查询已锁定；离开本页前请先恢复原请求。FormData boundary 可重新生成，文件、课次、CAS、身份和幂等键不变。</p>}
    {task && <div className="teacher-actions"><button disabled={editor.busy || editor.locked} onClick={() => void editor.refresh()}>手动刷新任务</button><button disabled={editor.busy} onClick={() => void editor.copyTaskId()}>复制任务 ID</button>{editor.readNeeded && !editor.locked && <button disabled={!enabled || editor.busy} onClick={() => void editor.refresh()}>重试任务与课件读取（仅 GET）</button>}</div>}
    <div className="pptx-restore"><label>按当前课次的已知任务 ID 恢复<input aria-label="已知任务 ID" value={editor.manualTaskId} disabled={!enabled || editor.busy || editor.locked} onChange={event => editor.updateManualTaskId(event.target.value)}/></label><button disabled={!enabled || editor.busy || editor.locked || !editor.manualTaskId.trim()} onClick={() => void editor.restore()}>查询并恢复任务</button></div>
    {editor.latestLesson && <p className="teacher-notice" role="status">人工核对：最新课次 {editor.latestLesson.id} · v{editor.latestLesson.version}。原上传未被自动重发；再次点击上传属于教师明确发起的新操作。</p>}
    {editor.error && <p className="teacher-error" role="alert">{editor.error}</p>}
    {editor.message && <p className="teacher-notice" role="status">{editor.message}</p>}
    {task?.status === 'failed' && <p className="teacher-error" data-testid="pptx-failure-code">后端错误码：{task.error_code}</p>}
    {task && <dl className="pptx-metadata"><div><dt>课次 ID</dt><dd>{task.lesson_id}</dd></div><div><dt>任务 ID</dt><dd data-testid="pptx-task-id">{task.id}</dd></div><div><dt>deck / 版本</dt><dd>{task.deck_id ?? '—'} / v{task.deck_version ?? '—'}</dd></div><div><dt>源文件 ID</dt><dd>{task.file_id}</dd></div></dl>}
    {task?.status === 'ready' && (!pages || !editor.source) && <p className="teacher-notice" role="status">任务已 ready；来源文件或页尚未核对完成，等待核对，不展示未验证预览。</p>}
    {task?.status === 'ready' && pages && editor.source && <section className="pptx-verified" data-testid="pptx-verified-preview" data-deck-id={task.deck_id} data-deck-version={task.deck_version}>
      <h3>已核对解析页 · {pages.length} 页</h3>
      <p>源文件：<b data-testid="pptx-source-name">{editor.source.filename}</b> · {editor.source.media_type} · {editor.source.size_bytes} 字节<br/><small>{editor.source.id} · SHA-256 {editor.source.sha256}</small></p>
      {pages.length === 0 && <p>该 ready 版本没有可展示的解析页。</p>}
      <div className="pptx-preview-grid"><nav aria-label="本次导入解析页">{pages.map(page => <button className="teacher-page" aria-pressed={selected?.id === page.id} key={page.id} onClick={() => setPageId(page.id)}>第 {page.page_number} 页 · {page.text.trim() ? page.text.slice(0, 36) : '空白页 / 无可提取文本'}</button>)}</nav>
        {selected && <article data-testid="pptx-imported-page" data-page-id={selected.id} data-page-number={selected.page_number}><h4>第 {selected.page_number} 页 · 导入原文</h4><p className="teacher-muted">页 ID {selected.id} · 来源 {selected.source_file_id} · deck v{selected.deck_version}</p>{selected.text ? <p className="teacher-pre">{selected.text}</p> : <p>本页为空白页或无可提取内容。</p>}<h5>文字区块 · {selected.regions.length}</h5>{selected.regions.length === 0 && <p>本页没有可定位的文字区块。</p>}{selected.regions.map(region => <blockquote key={region.id}>{region.text}<small>{region.id} · {region.kind} · 坐标 {region.bbox.join(', ')}</small></blockquote>)}</article>}
      </div>
    </section>}
  </section>;
}

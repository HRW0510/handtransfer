import { useEffect, useState, type ReactNode } from 'react';
import type { Deck, ImportStatus, Lesson } from '../shared';
import { PPTX_MAX_FILE_MIB, type PptxImportSession } from './pptx-import';

const labels: Record<ImportStatus, string> = { queued: '已接收入队', processing: 'worker 处理中', ready: '解析完成', failed: '解析失败' };

export function PptxImportPanel({ editor, lesson, frozenDeck, enabled, creationLocked, children }: {
  editor: PptxImportSession; lesson?: Lesson; frozenDeck?: Deck; enabled: boolean; creationLocked?: boolean; children?: ReactNode;
}) {
  const [page, setPage] = useState(0);
  const pages = editor.pages;
  useEffect(() => setPage(0), [pages]);
  const task = editor.task;
  const current = pages?.[page];
  const importLocked = editor.busy || editor.locked || creationLocked;
  const newImportLocked = importLocked || editor.blocksTargetChange;
  return <section className="teacher-panel pptx-import-panel">
    <div className="teacher-panel-head"><div><h2>PPTX 上传与解析预览</h2><p className="teacher-muted" data-testid="preparation-lesson">备课目标课次：{lesson?.title ?? '等待核对'} · {lesson?.id ?? '—'}</p></div><span className="teacher-chip">{enabled ? 'owner 开发写入' : '只读'}</span></div>
    {!enabled && <p className="teacher-notice" data-testid="pptx-readonly">Mock 或非 owner / 未就绪课堂不提供 PPTX 上传；当前课堂冻结课件保持只读。持久化 owner 且课堂同步就绪后可导入。</p>}
    <div className="pptx-scope-grid">
      <article><h3>当前课堂冻结课件 · 只读</h3><p>{frozenDeck ? `${frozenDeck.deck_id} · deck v${frozenDeck.deck_version} · ${frozenDeck.items.length} 页` : '等待冻结课件'}</p><p className="teacher-muted">授课翻页与本课堂的学生端读取此冻结版本。</p></article>
      <article><h3>本次导入课件 · 待用版本</h3><p>{task ? `deck ${task.deck_id ?? '待生成'} · v${task.deck_version ?? '待生成'}` : '尚未取得导入 deck'}</p><p className="teacher-muted">核对来源和页清单后，可使用此版本创建独立课堂。</p></article>
    </div>
    <div className="pptx-upload-controls">
      <label>选择 PPTX（最大 {PPTX_MAX_FILE_MIB} MiB）<input aria-label="选择 PPTX 文件" type="file" accept=".pptx" disabled={!enabled || newImportLocked} onChange={event => editor.selectFile(event.target.files?.[0] ?? null)}/></label>
      <button className="teacher-primary" disabled={!enabled || newImportLocked || !editor.file} onClick={() => void editor.upload()}>上传并创建解析任务</button>
      {editor.locked && <button disabled={editor.busy || creationLocked} onClick={() => void editor.retryOriginalUpload()}>使用原文件与幂等键重试</button>}
      <button disabled={importLocked || !task} onClick={() => void editor.refresh()}>手动刷新任务</button>
      <button disabled={!task} onClick={() => void editor.copyTaskId()}>复制任务 ID</button>
      {editor.readNeeded && <button disabled={importLocked || !(task || editor.recoveryTaskId)} onClick={() => void editor.refresh()}>重试任务与课件读取（仅 GET）</button>}
    </div>
    <div className="pptx-restore"><label>刷新页面后恢复（无任务列表接口）<input aria-label="已知任务 ID" value={editor.manualTaskId} disabled={!enabled || newImportLocked} onChange={event => editor.updateManualTaskId(event.target.value)} placeholder="粘贴备课目标课次的任务 ID"/></label><button disabled={!enabled || newImportLocked || !editor.manualTaskId.trim()} onClick={() => void editor.restore()}>查询并恢复任务</button></div>
    {editor.readNeeded && !task && editor.recoveryTaskId && <p className="teacher-notice">只读重试目标：{editor.recoveryTaskId}。修改上方输入不会更换重试目标；查询新 ID 请明确点击「查询并恢复任务」。</p>}
    <p role={editor.error ? 'alert' : 'status'} className={editor.error ? 'teacher-error' : 'teacher-notice'}>{editor.error || editor.message || '每次新上传先 GET 最新课次版本；202 仅表示已入队，不代表解析完成。worker 命令见 web README。'}</p>
    {task && <div className="pptx-metadata"><h3>任务 {task.status} · {labels[task.status]} · v{task.version}</h3><dl><div><dt>任务 ID</dt><dd data-testid="pptx-task-id">{task.id}</dd></div><div><dt>课次 ID</dt><dd>{task.lesson_id}</dd></div><div><dt>deck</dt><dd>{task.deck_id ?? '—'} · v{task.deck_version ?? '—'}</dd></div><div><dt>来源文件 ID</dt><dd>{task.file_id}</dd></div></dl>{task.status === 'failed' && <p data-testid="pptx-failure-code">后端错误码：{task.error_code}</p>}</div>}
    {editor.latestLesson && <p className="teacher-notice">冲突后读取到最新课次：{editor.latestLesson.id} · v{editor.latestLesson.version}；请选择原文件并明确发起新上传。</p>}
    {editor.source && <div className="pptx-verified"><h3>已核对来源</h3><p data-testid="pptx-source-name">{editor.source.filename}</p><small>{editor.source.media_type} · {editor.source.size_bytes} 字节 · SHA-256 {editor.source.sha256}</small></div>}
    {pages && <div className="pptx-preview-grid" data-testid="pptx-verified-preview"><nav aria-label="导入课件页">{pages.map((item, index) => <button className="teacher-page" aria-pressed={index === page} key={item.id} onClick={() => setPage(index)}>第 {item.page_number} 页 · {item.text.slice(0, 40) || '空白页'}</button>)}</nav>{current && <article data-testid="pptx-imported-page" data-page-id={current.id} data-page-number={current.page_number}><h3>第 {current.page_number} 页 · {current.id}</h3><p className="teacher-pre">{current.text || '本页为空白页或无可提取内容。'}</p><small>deck {current.deck_id} v{current.deck_version} · 来源 {current.source_file_id}</small>{current.regions.map(region => <blockquote key={region.id}>{region.text || '无文本'}<small>{region.id} · {region.kind} · 坐标 {region.bbox.join(', ')}</small></blockquote>)}{!current.regions.length && <p className="teacher-muted">本页没有可定位的文字区块。</p>}</article>}</div>}
    {children}
  </section>;
}

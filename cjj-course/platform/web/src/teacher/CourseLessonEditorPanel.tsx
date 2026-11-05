import { useEffect } from 'react';
import type { Course, Lesson } from '../shared';
import type { CourseLessonEditorSession } from './course-lesson-editor';

export function CourseLessonEditorPanel({ editor, course, lessons, currentLessonId, status, enabled, refresh }: {
  editor: CourseLessonEditorSession; course?: Course; lessons: Lesson[] | null; currentLessonId: string;
  status: string; enabled: boolean; refresh: () => void;
}) {
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (editor.retry || editor.dirty) event.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [editor]);
  const draft = editor.draft;
  const lessonDraft = editor.operation !== 'course';
  return <section className="course-lesson-editor" aria-label="课程与课次编辑器" aria-busy={editor.busy || editor.loading}>
    <div className="teacher-panel-head"><div><h2>课程与课次</h2><p>课程：{course?.title ?? '—'} · 实际 v{course?.version ?? '—'}</p></div><button disabled={editor.busy} onClick={refresh}>刷新课次列表</button></div>
    <p className="teacher-notice">当前授课课次由课堂快照决定：<b data-testid="snapshot-lesson-id">{currentLessonId || '—'}</b>。列表选择、新建和编辑均不会切换课次或开课。</p>
    {!enabled && <p className="teacher-notice" data-testid="course-lesson-readonly">Mock / 无权限：仅显示只读课堂准备信息。只有持久化开发模式中通过课堂与课程核对的 owner 教师可写。</p>}
    <div className="teacher-actions">
      <button disabled={!enabled || editor.busy || !!editor.retry || !course} onClick={() => { if (editor.confirmDiscard() && course) void editor.editCourse(course.id); }}>修改课程名称</button>
      <button className="teacher-primary" disabled={!enabled || editor.busy || !!editor.retry} onClick={() => { if (editor.confirmDiscard()) editor.beginNewLesson(); }}>新建课次</button>
      {editor.active && <button disabled={editor.busy || !!editor.retry} onClick={() => { if (editor.confirmDiscard()) editor.close(); }}>关闭课程课次草稿</button>}
    </div>
    {editor.retry && <p className="teacher-error" role="alert">{editor.needsVerification
      ? <><b>写入已返回，请重试课程课次核对。</b> 恢复只读取当前对象、课次列表及必要的课程版本；不会再次写入。</>
      : <><b>结果待核对，请使用原课程课次请求重试。</b> 服务器可能已经保存；其他写入和会丢弃草稿的入口已锁定。</>}</p>}
    {editor.active && <div className="course-lesson-draft">
      <h3>{editor.operation === 'course' ? '修改当前课程名称' : editor.operation === 'createLesson' ? '新建当前课程课次' : `编辑课次 · ${editor.targetId}`}</h3>
      <p role="status">{editor.dirty ? '有未保存修改' : '草稿与当前编辑基线一致'}{editor.baseVersion !== null ? ` · 实际 CAS 基线 v${editor.baseVersion}` : ''}</p>
      {editor.operation === 'editLesson' && <p className="teacher-notice">目标课次：<b data-testid="lesson-edit-target">{editor.targetId}</b>；当前授课课次仍为 {currentLessonId}。</p>}
      {editor.loading && <p role="status">正在 GET 当前对象与版本…</p>}
      {draft && <fieldset disabled={editor.busy || editor.loading || !enabled || !!editor.retry}>
        <legend>{lessonDraft ? '课次标题与预计分钟数' : '课程名称'}</legend>
        <label>{lessonDraft ? '课次标题' : '课程名称'}<input aria-label={lessonDraft ? '课次标题' : '课程名称'} autoFocus value={draft.title} onChange={event => editor.update({ title: event.target.value })}/></label>
        {lessonDraft && <label>预计分钟数<input aria-label="预计分钟数" type="number" min="1" max="2147483647" step="1" inputMode="numeric" value={draft.planned_minutes} onChange={event => editor.update({ planned_minutes: event.target.value })}/></label>}
      </fieldset>}
      {editor.error && <p className="teacher-error" role="alert">{editor.error}</p>}
      {editor.message && <p className="teacher-notice" role="status">{editor.message}</p>}
      {editor.latest && editor.error.includes('409') && <p className="teacher-notice">人工核对对象：{editor.latest.id} · 最新 v{editor.latest.version} · {editor.latest.title}；原草稿和编辑基线未改变。</p>}
      <div className="teacher-actions">
        <button className="teacher-primary" disabled={!enabled || editor.busy || editor.loading || !!editor.retry || !draft || !editor.dirty || !course} onClick={() => course && void editor.save(course.id)}>{editor.operation === 'course' ? '保存课程名称' : editor.operation === 'createLesson' ? '创建课次（不切换）' : '保存课次新版本'}</button>
        {editor.retry && <button disabled={!enabled || editor.busy} onClick={() => void editor.retryOriginal()}>{editor.needsVerification ? '重试课程课次核对' : '使用原课程课次请求重试'}</button>}
      </div>
    </div>}
    {!editor.active && editor.error && <p className="teacher-error" role="alert">{editor.error}</p>}
    <div className="course-lesson-list" aria-live="polite">
      <h3>当前课程课次列表</h3><p role={status.startsWith('读取失败') ? 'alert' : 'status'}>{status}</p>
      {lessons?.length === 0 && <p>当前课程暂无课次，可新建课次；当前课堂快照保持不变。</p>}
      {lessons?.map(lesson => <article className="course-lesson-row" key={lesson.id} data-testid="course-lesson" data-lesson-id={lesson.id} data-version={lesson.version}>
        <div><h4>{lesson.title}</h4><p>{lesson.id} · 实际 v{lesson.version} · 预计 {lesson.planned_minutes} 分钟</p>{lesson.id === currentLessonId && <span className="teacher-chip">当前授课课次 · 快照固定</span>}</div>
        <button disabled={!enabled || editor.busy || !!editor.retry} onClick={() => { if (editor.confirmDiscard()) void editor.editLesson(lesson.id, lesson.course_id); }}>编辑课次 {lesson.id}</button>
      </article>)}
    </div>
  </section>;
}

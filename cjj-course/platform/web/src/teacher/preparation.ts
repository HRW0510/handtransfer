import type { ClassroomController, Course, Lesson } from '../shared';
import { ClassroomCreateSession } from './classroom-create';
import { validLesson } from './course-lesson-editor';
import { permissions } from './operations';
import { PptxImportSession } from './pptx-import';

export class PreparationSession {
  private verification?: AbortController;
  target: Lesson | null = null;
  error = '';
  checking = false;
  imported: PptxImportSession;
  creation: ClassroomCreateSession;

  constructor(private controller: ClassroomController, private changed: () => void) {
    this.imported = new PptxImportSession(controller, changed);
    this.creation = new ClassroomCreateSession(controller, changed);
  }

  get lessonId() { return this.imported.lessonId; }
  get locked() { return this.imported.blocksTargetChange || this.creation.locked; }

  activate() { this.imported.activate(); this.creation.activate(); }
  dispose() { this.verification?.abort(); this.imported.dispose(); this.creation.dispose(); }

  async select(id: string, lessons: Lesson[] | null, course: Course | undefined,
    termWritePending: () => boolean, confirmDiscard: () => boolean) {
    const api = this.controller.api;
    const view = this.controller.getSnapshot();
    if (!this.imported.current() || this.locked || termWritePending() || id === this.lessonId ||
      api?.mode !== 'persistent-development' || api.user !== 'teacher-demo' ||
      !course || course.id !== view.snapshot?.course_id || course.owner_teacher_id !== api.identity.value ||
      !permissions(view, true, false).ready) return;

    this.verification?.abort();
    const verification = new AbortController(), { signal } = verification;
    this.verification = verification;
    const current = () => !signal.aborted && this.imported.current();
    this.checking = true;
    this.error = '';
    this.changed();
    try {
      const listed = lessons?.find(lesson => lesson.id === id);
      if (!listed) throw new Error('备课目标必须来自本课程已读取的课次列表');
      validLesson(listed, id, course.id);
      const checked = await api.lesson(id, signal);
      if (!current()) return;
      validLesson(checked, id, course.id);
      if (this.locked || termWritePending()) throw new Error('请先恢复当前备课目标的原写请求或完成只读核对');
      if (!permissions(this.controller.getSnapshot(), true, false).ready) throw new Error('课堂正在同步，请在就绪后重试');
      if ((this.imported.hasUnsubmittedFile || this.creation.hasUnsubmittedSelection) && !confirmDiscard()) return;

      this.imported.dispose();
      this.creation.dispose();
      this.imported = new PptxImportSession(this.controller, this.changed, { lessonId: id });
      this.creation = new ClassroomCreateSession(this.controller, this.changed, id);
      this.target = checked;
    } catch (error) {
      if (current()) this.error = `备课目标未切换：${(error as Error).message}`;
    } finally {
      if (current()) { this.checking = false; this.changed(); }
    }
  }
}

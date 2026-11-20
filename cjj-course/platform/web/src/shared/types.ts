export type MockUser = 'teacher-demo' | 'student-demo' | 'student-peer';
export type Status = 'not_started' | 'live' | 'ended';
export interface Entity { id: string; version: number; created_at: string; updated_at: string }
export interface List<T> { items: T[]; next_cursor: string | null }
export interface Course extends Entity { title: string; owner_teacher_id: string }
export type CoursePatchBody = Pick<Course, 'title'>;
export interface Lesson extends Entity { course_id: string; title: string; planned_minutes: number }
export type LessonWriteBody = Pick<Lesson, 'title' | 'planned_minutes'>;
export type LessonPatchBody = LessonWriteBody;
export interface Page extends Entity { lesson_id: string; deck_id: string; deck_version: number; page_number: number; text: string; source_file_id: string; regions: { id: string; kind: string; text: string; bbox: number[] }[] }
export interface Deck extends List<Page> { deck_id: string; deck_version: number }
export interface FileMetadata extends Entity { lesson_id: string; filename: string; media_type: string; size_bytes: number; sha256: string }
export type ImportStatus = 'queued' | 'processing' | 'ready' | 'failed';
export interface ImportTask extends Entity {
  lesson_id: string; file_id: string; status: ImportStatus; deck_id: string | null; deck_version: number | null;
  ppt_page_ids: string[]; error_code: string | null;
}
export interface TermRef { term_id: string; term_version: number; }
export interface CreateClassroom {
  teacher_id: string; ppt_page_id: string; deck_id: string; deck_version: number; term_refs: TermRef[];
}
export interface Classroom extends Entity {
  lesson_id: string; teacher_id: string; status: Status; started_at: string | null; ended_at: string | null;
  current_ppt_page_id: string; deck_id: string; deck_version: number; term_pack_id: string;
  active_quiz_id: string | null; active_quiz_version: number | null; active_publication_id: string | null;
}
export interface TermSource { ppt_page_id: string; deck_version: number; region_id: string; quote: string }
export type SignStatus = 'missing' | 'pending' | 'available' | 'failed' | 'text_only';
export interface SignResource { status: SignStatus; resource_id: string | null; resource_version: number | null; review: 'pending' | 'confirmed' }
export type TermInclusion = 'candidate' | 'included' | 'ignored' | 'merged';
export interface Term extends Entity {
  course_id: string; name: string; english: string; code: string; aliases: string[]; explanation: string;
  sources: TermSource[]; explanation_review: 'pending' | 'confirmed' | 'rejected'; inclusion: TermInclusion;
  sign_resource: SignResource; created_by: string; reviewed_by: string | null; reviewed_at: string | null; merged_into_id: string | null;
}
export type TermContentBody = Pick<Term, 'name' | 'english' | 'code' | 'aliases' | 'explanation' | 'sources' | 'inclusion'>;
export type TermWriteBody = Omit<TermContentBody, 'inclusion'>;
export type TermPatchBody = TermContentBody;
export interface TermUsage { term_id: string; state: 'unseen' | 'current' | 'seen' }
export interface Sign { status: SignStatus; source_text_version: number; resource_id: string | null; resource_version: number | null; error_code: string | null }
export interface Caption extends Entity { classroom_id: string; ppt_page_id: string | null; text: string; text_version: number; term_refs: TermRef[]; sign: Sign }
export interface TermPack extends Entity { classroom_id: string; lesson_id: string; frozen_at: string; entries: (TermRef & { explanation: string; explanation_review: 'pending' | 'confirmed' | 'rejected'; sign_resource: Omit<Sign, 'source_text_version' | 'error_code'> & { review: 'pending' | 'confirmed' }; sources: { ppt_page_id: string; deck_version: number; region_id: string; quote: string }[] })[] }
export interface Quiz extends Entity { lesson_id: string; title: string; instruction: string; content: string; code: string; steps: { id: string; text: string }[]; ppt_page_ids: string[] }
export type QuizContentBody = Pick<Quiz, 'title' | 'instruction' | 'content' | 'code' | 'steps' | 'ppt_page_ids'>;
export interface Snapshot {
  classroom_id: string; course_id: string; lesson_id: string; status: Status;
  version: number; last_seq: number; server_time: string; started_at: string | null; ended_at: string | null;
  deck_id: string; deck_version: number; current_ppt_page_id: string; term_pack_id: string; term_usage: TermUsage[];
  active_quiz_id: string | null; active_quiz_version: number | null; active_publication_id: string | null; active_quiz: Quiz | null; captions: Caption[];
}
type Payloads = {
  classroom_started: { status: 'live'; started_at: string };
  page_changed: { ppt_page_id: string };
  quiz_published: { publication_id: string; quiz: Quiz };
  quiz_closed: { publication_id: string; quiz_id: string; reason: 'teacher_closed' | 'classroom_ended' };
  classroom_ended: { status: 'ended'; ended_at: string };
  caption_appended: { caption: Caption }; caption_revised: { caption: Caption };
  sign_updated: { caption_id: string; text_version: number; sign: Sign };
};
export type BusinessEvent = { [K in keyof Payloads]: { event_id: string; classroom_id: string; seq: number; version: number; occurred_at: string; type: K; payload: Payloads[K] & { term_usage: TermUsage[] } } }[keyof Payloads];
export type ClassroomEvent = BusinessEvent | { event_id: string; classroom_id: string; seq: number; version: number; occurred_at: string; type: 'classroom_snapshot'; payload: Snapshot };
export interface EventBatch { snapshot: Snapshot | null; events: ClassroomEvent[] }
export interface ControlResult { classroom_id: string; version: number; last_seq: number; status: Status; active_quiz_id: string | null; active_publication_id: string | null }
export interface FeedbackBody { type: 'explanation_unclear' | 'sign_unclear' | 'other'; text: string; ppt_page_id?: string | null; caption_id?: string | null; caption_text_version?: number | null; term_id?: string | null; term_version?: number | null }
export interface Feedback extends Entity, Required<FeedbackBody> { classroom_id: string; author_id: string; status: 'open' | 'resolved'; resolution: string | null; resolved_by: string | null }
export interface Commands {
  start: Record<string, never>; page: { ppt_page_id: string }; 'quizzes/publish': { quiz_id: string; quiz_version: number };
  'quizzes/close': { publication_id: string }; end: Record<string, never>; feedback: FeedbackBody;
  'simulate/caption': { id?: string; text: string; ppt_page_id?: string; term_refs?: TermRef[] };
  'simulate/sign': { caption_id: string; text_version: number; sign: Sign };
}
export interface ApiErrorBody { error: { code: string; message: string; request_id: string; details: Record<string, unknown> } }
export const modeOf = (s: Snapshot) => s.status === 'live' && s.active_quiz_id ? 'B' : 'A';

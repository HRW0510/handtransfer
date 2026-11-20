import { ApiError, isClassroomUuid, parseSnapshot, type Classroom, type ClassroomController, type Course, type Lesson, type Page, type Term, type TermPack, type WriteRequest } from '../shared';
import { permissions } from './operations';
import type { PptxImportSession } from './pptx-import';
import { termSelectionReason } from './term-selection';

interface CreationTarget {
  readonly deckId: string;
  readonly deckVersion: number;
  readonly pageId: string;
  readonly pageIds: readonly string[];
  readonly sourceFileId: string;
  readonly terms: readonly Term[];
}

interface CreationChoice {
  readonly deck: string;
  readonly pageId: string;
  readonly confirmed: boolean;
  readonly terms: readonly Term[];
}

const deckKey = (pages: readonly Page[] | null) =>
  pages?.length ? JSON.stringify([pages[0].lesson_id, pages[0].deck_id, pages[0].deck_version]) : '';

function packEntry(term: Term): TermPack['entries'][number] {
  return {
    term_id: term.id, term_version: term.version, explanation: term.explanation,
    explanation_review: term.explanation_review, sign_resource: term.sign_resource, sources: term.sources,
  };
}

function entryFields(entry: TermPack['entries'][number]) {
  const sign = entry?.sign_resource;
  return JSON.stringify({
    id: entry?.term_id, version: entry?.term_version, explanation: entry?.explanation, review: entry?.explanation_review,
    sign: sign && { status: sign.status, id: sign.resource_id, version: sign.resource_version, review: sign.review },
    sources: Array.isArray(entry?.sources) ? entry.sources.map(source => JSON.stringify({
      page: source?.ppt_page_id, version: source?.deck_version, region: source?.region_id, quote: source?.quote,
    })).sort() : null,
  });
}

const rejected: Partial<Record<number, readonly string[]>> = {
  400: ['BAD_REQUEST'], 401: ['UNAUTHENTICATED'], 403: ['FORBIDDEN', 'CSRF_FAILED'],
  404: ['NOT_FOUND'], 409: ['IDEMPOTENCY_CONFLICT', 'INVALID_STATE'],
  422: ['VALIDATION_ERROR', 'INVALID_REFERENCE', 'FREEZE_NOT_READY'], 428: ['PRECONDITION_REQUIRED'],
};

export class ClassroomCreateSession {
  private readonly api;
  private readonly generation;
  private readonly scope;
  private disposed = false;
  private abort?: AbortController;
  private selection: CreationChoice | null = null;
  private termList: { deck: string; terms: readonly Term[] } | null = null;
  private pending: { request: WriteRequest; target: CreationTarget } | null = null;
  private receipt: { classroom: Classroom; target: CreationTarget } | null = null;
  busy = false;
  loadingTerms = false;
  verified = false;
  error = '';
  termListError = '';
  latestLesson: Lesson | null = null;

  constructor(private controller: ClassroomController, private changed: () => void,
    readonly lessonId = controller.getSnapshot().snapshot?.lesson_id ?? '') {
    const view = controller.getSnapshot();
    this.api = controller.api;
    this.generation = view.generation;
    this.scope = { classroom: controller.classroomId, course: view.snapshot?.course_id, lesson: view.snapshot?.lesson_id };
  }

  private current(signal?: AbortSignal) {
    const view = this.controller.getSnapshot();
    return !this.disposed && !signal?.aborted && this.api === this.controller.api &&
      view.generation === this.generation && this.controller.classroomId === this.scope.classroom &&
      view.snapshot?.course_id === this.scope.course && view.snapshot?.lesson_id === this.scope.lesson;
  }

  activate() { this.disposed = false; }
  dispose() { this.disposed = true; this.abort?.abort(); }
  get locked() { return !!this.pending || !!this.receipt && !this.verified; }
  get hasUnsubmittedSelection() { return !!this.selection; }
  get replayNeeded() { return !!this.pending; }
  get classroom() { return this.receipt?.classroom; }
  get frozenTerms() { return this.verified ? this.receipt?.target.terms ?? [] : []; }

  available(course: Course | undefined, imported: PptxImportSession) {
    const source = imported.verifiedSource;
    return this.current() && this.api?.mode === 'persistent-development' && this.api.user === 'teacher-demo' &&
      course?.id === this.scope.course && course?.owner_teacher_id === this.api.identity.value &&
      permissions(this.controller.getSnapshot(), true, false).ready &&
      !imported.busy && !imported.needsRecovery && source?.lessonId === this.lessonId;
  }

  choice(pages: readonly Page[] | null) {
    return this.selection?.deck === deckKey(pages) ? this.selection : null;
  }

  termOptions(pages: readonly Page[] | null) {
    if (!pages || this.termList?.deck !== deckKey(pages)) return null;
    return this.termList.terms.map(term => ({ term, reason: termSelectionReason(term, this.scope.course, pages) }));
  }

  async loadTerms(course: Course | undefined, imported: PptxImportSession) {
    const pages = imported.pages;
    if (this.locked || !pages || !this.available(course, imported)) return;
    await this.run(async signal => {
      this.termListError = '';
      try {
        const { items } = await this.api!.terms(this.scope.course!, signal);
        if (!this.current(signal)) return;
        if (!this.available(course, imported) || imported.pages !== pages) throw new Error('导入课件状态已变化，请重新核对');
        const unique = new Map<string, Term>();
        for (const term of items) {
          if (!term || term.course_id !== this.scope.course || typeof term.id !== 'string' || !term.id ||
            !Number.isSafeInteger(term.version) || term.version < 1) throw new Error('列表包含归属或版本无效的术语');
          const previous = unique.get(term.id);
          if (!previous || term.version > previous.version) unique.set(term.id, term);
        }
        this.termList = { deck: deckKey(pages), terms: [...unique.values()] };
      } catch (error) {
        if (this.current(signal)) this.termListError = `课程术语读取失败：${(error as Error).message}`;
      }
    }, true);
  }

  selectTerm(pages: readonly Page[], id: string, version: number, checked: boolean) {
    if (!this.current() || this.busy || this.locked) return;
    const choice = this.choice(pages);
    const selected = choice?.terms.find(term => term.id === id);
    if (checked === (selected?.version === version)) return;
    const terms = (choice?.terms ?? []).filter(term => term.id !== id);
    if (checked) {
      const option = this.termOptions(pages)?.find(({ term }) => term.id === id && term.version === version);
      if (!option || option.reason) return;
      terms.push(option.term);
    }
    this.selection = { deck: deckKey(pages), pageId: choice?.pageId ?? '', terms, confirmed: false };
    this.error = '';
    this.changed();
  }

  selectPage(pages: readonly Page[], pageId: string) {
    if (!this.current() || this.busy || this.locked || !pages.some(page => page.id === pageId)) return;
    this.selection = { deck: deckKey(pages), pageId, terms: this.choice(pages)?.terms ?? [], confirmed: false };
    this.error = '';
    this.latestLesson = null;
    this.changed();
  }

  confirmSelection(pages: readonly Page[], confirmed: boolean) {
    const selection = this.choice(pages);
    if (!this.current() || this.busy || this.locked || !selection?.pageId) return;
    this.selection = { ...selection, confirmed };
    this.changed();
  }

  private async run(operation: (signal: AbortSignal) => Promise<void>, loadingTerms = false) {
    if (!this.current() || this.busy) return;
    const abort = new AbortController(), signal = abort.signal;
    this.abort = abort;
    this.busy = true;
    this.loadingTerms = loadingTerms;
    if (!loadingTerms) this.error = '';
    this.changed();
    try { await operation(signal); }
    finally {
      if (this.current() && this.abort === abort) {
        this.busy = false;
        this.loadingTerms = false;
        this.changed();
      }
    }
  }

  private async readLesson(signal: AbortSignal) {
    const lesson = await this.api!.lesson(this.lessonId, signal);
    if (lesson?.id !== this.lessonId || lesson?.course_id !== this.scope.course ||
      !Number.isSafeInteger(lesson?.version) || lesson.version < 1) throw new Error('课次 ID、课程归属或版本不匹配');
    return lesson;
  }

  async create(course: Course | undefined, imported: PptxImportSession) {
    const source = imported.verifiedSource, pages = source?.pages ?? null, selected = this.choice(pages);
    const page = pages?.find(item => item.id === selected?.pageId);
    if (this.locked || !this.available(course, imported) || !selected?.confirmed || !page || !source || !pages) return;
    const target: CreationTarget = {
      deckId: page.deck_id, deckVersion: page.deck_version, pageId: page.id,
      pageIds: pages.map(item => item.id), sourceFileId: source.sourceFileId, terms: selected.terms,
    };
    await this.run(async signal => {
      this.latestLesson = null;
      try {
        await Promise.all(target.terms.map(async term => {
          const exact = await this.api!.term(term.id, term.version, signal);
          if (!exact || exact.name !== term.name || termSelectionReason(exact, this.scope.course, pages) ||
            entryFields(packEntry(exact)) !== entryFields(packEntry(term))) {
            throw new Error(`术语 ${term.id} v${term.version} 与原选择不匹配`);
          }
        }));
        if (!this.current(signal)) return;
        const lesson = await this.readLesson(signal);
        if (!this.current(signal)) return;
        if (!this.available(course, imported) || imported.pages !== pages || this.choice(pages) !== selected) {
          throw new Error('课堂、导入课件或术语选择已变化，请重新核对');
        }
        const request = this.api!.prepareClassroomCreate(lesson.id, {
          teacher_id: this.api!.identity.value, ppt_page_id: target.pageId,
          deck_id: target.deckId, deck_version: target.deckVersion,
          term_refs: target.terms.map(term => ({ term_id: term.id, term_version: term.version })),
        }, lesson.version);
        this.pending = { request, target };
        this.receipt = null;
        this.verified = false;
        this.changed();
      } catch (error) {
        if (this.current(signal)) this.error = `创建准备失败：${(error as Error).message}`;
        this.abort?.abort();
        return;
      }
      await this.write(this.pending, signal, false);
    });
  }

  async replay() {
    const pending = this.pending;
    if (pending) await this.run(signal => this.write(pending, signal, true));
  }

  private async write(pending: NonNullable<ClassroomCreateSession['pending']>, signal: AbortSignal, replay: boolean) {
    const { request, target } = pending;
    try {
      const room = await this.api!.execute<Classroom>(request, signal, 201);
      if (!this.current(signal)) return;
      if (!room || typeof room.id !== 'string' || !isClassroomUuid(room.id) || room.id === this.scope.classroom ||
        typeof room.term_pack_id !== 'string' || !room.term_pack_id || room.teacher_id !== request.identity.value ||
        room.lesson_id !== this.lessonId || room.current_ppt_page_id !== target.pageId ||
        room.deck_id !== target.deckId || room.deck_version !== target.deckVersion ||
        room.status !== 'not_started' || room.version !== 0 || room.started_at !== null || room.ended_at !== null ||
        room.active_quiz_id !== null || room.active_quiz_version !== null || room.active_publication_id !== null ||
        !Number.isFinite(Date.parse(room.created_at)) || !Number.isFinite(Date.parse(room.updated_at))) {
        throw new Error('创建响应的 UUID、冻结引用或初始课堂状态不匹配');
      }
      this.receipt = { classroom: room, target };
      this.pending = null;
      this.changed();
    } catch (error) {
      if (!this.current(signal)) return;
      if (error instanceof ApiError && error.status === 409 && error.detail.code === 'VERSION_CONFLICT') {
        this.pending = null;
        this.error = '课次版本冲突（409）。请核对最新课次与原选择，再明确创建。';
        try {
          const lesson = await this.readLesson(signal);
          if (this.current(signal)) this.latestLesson = lesson;
        } catch (readError) {
          if (this.current(signal)) this.error += ` 最新课次读取失败：${(readError as Error).message}`;
        }
      } else if (!replay && error instanceof ApiError && rejected[error.status]?.includes(error.detail.code)) {
        this.pending = null;
        this.error = `创建请求被拒绝：${error.message}`;
      } else {
        this.error = `创建结果未知：${(error as Error).message}。只能使用原请求与幂等键重试。`;
      }
      return;
    }
    await this.verify(signal);
  }

  async retryVerification() {
    if (this.receipt && !this.verified) await this.run(signal => this.verify(signal));
  }

  private async verify(signal: AbortSignal) {
    const { classroom, target } = this.receipt!;
    const id = classroom.id, api = this.api!;
    try {
      const [raw, deck, pack] = await Promise.all([api.snapshot(id, signal), api.deck(id, signal), api.termPack(id, signal)]);
      if (!this.current(signal)) return;
      const snapshot = parseSnapshot(raw, id);
      if (snapshot.course_id !== this.scope.course || snapshot.lesson_id !== classroom.lesson_id ||
        snapshot.current_ppt_page_id !== classroom.current_ppt_page_id || snapshot.term_pack_id !== classroom.term_pack_id ||
        snapshot.deck_id !== classroom.deck_id || snapshot.deck_version !== classroom.deck_version ||
        snapshot.status !== classroom.status || snapshot.version !== classroom.version || snapshot.last_seq !== 0 ||
        snapshot.started_at !== null || snapshot.ended_at !== null || snapshot.active_quiz !== null ||
        snapshot.captions.length) throw new Error('新课堂快照与创建响应或初始状态不匹配');
      if (deck?.deck_id !== target.deckId || deck.deck_version !== target.deckVersion || deck.next_cursor !== null ||
        !Array.isArray(deck.items) || deck.items.length !== target.pageIds.length ||
        deck.items.some((page, index) => page?.id !== target.pageIds[index] || page.page_number !== index + 1 ||
          page.lesson_id !== classroom.lesson_id || page.deck_id !== target.deckId || page.deck_version !== target.deckVersion ||
          page.source_file_id !== target.sourceFileId)) {
        throw new Error('冻结课件与已核对版本或有序页清单不匹配');
      }
      const expectedEntries = new Map(target.terms.map(term => [term.id, entryFields(packEntry(term))]));
      if (pack?.id !== classroom.term_pack_id || pack.classroom_id !== id || pack.lesson_id !== classroom.lesson_id ||
        !Array.isArray(pack.entries) || pack.entries.length !== expectedEntries.size ||
        pack.entries.some(entry => entryFields(entry) !== expectedEntries.get(entry?.term_id) || !expectedEntries.delete(entry.term_id))) {
        throw new Error('冻结术语包的归属、条目或指定版本内容不匹配');
      }
      const unseen = new Set(target.terms.map(term => term.id));
      if (snapshot.term_usage.length !== unseen.size ||
        snapshot.term_usage.some(usage => usage.state !== 'unseen' || !unseen.delete(usage.term_id))) {
        throw new Error('初始术语使用状态与冻结条目不匹配');
      }
      this.verified = true;
      this.selection = null;
    } catch (error) {
      if (this.current(signal)) {
        this.error = `新课堂已创建，冻结资源待核对：${(error as Error).message}。重试仅发送 GET。`;
        this.abort?.abort();
      }
    }
  }
}

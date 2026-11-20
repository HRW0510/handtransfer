import { NetworkError, type ClassroomApi, type Page, type Term, type TermSource } from '../shared';
import { termSelectionReason } from './term-selection';

export interface TermCoverageTarget {
  classroomId: string;
  courseId: string;
  lessonId: string;
  lessonTitle?: string;
  taskId: string;
  deckId: string;
  deckVersion: number;
  sourceFileId: string;
  pages: readonly Page[];
}

export type CoverageApi = Pick<ClassroomApi, 'mode' | 'user' | 'terms'>;

interface Evidence extends TermSource {
  pageNumber: number;
  regionKind: string;
  automatic: boolean;
  manual: boolean;
}

interface Candidate {
  id: string;
  name: string;
  term?: Term;
  evidence: Evidence[];
}

const quoteKey = ({ ppt_page_id, region_id, quote }: TermSource) => JSON.stringify([ppt_page_id, region_id, quote]);
const identifier = /[\p{Script=Latin}\p{N}\p{M}_]/u;

function fields(term: Term) {
  return [...new Set([term.name, term.english, term.code, ...term.aliases].map(value => value.trim()).filter(Boolean))];
}

function matcher(value: string) {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const characters = [...value];
  const startsWithIdentifier = identifier.test(characters[0]);
  const last = characters.at(-1) ?? '';
  const start = startsWithIdentifier ? `(?<!${identifier.source})` : '';
  // Keep a suffix such as the digits in C++17 outside the C++ match.
  const end = identifier.test(last) || startsWithIdentifier && /[\p{P}\p{S}]/u.test(last) ? `(?!${identifier.source})` : '';
  return new RegExp(`${start}${escaped}${end}`, 'giu');
}

function evidence(page: Page, region: Page['regions'][number], quote: string, manual: boolean): Evidence {
  return {
    ppt_page_id: page.id, deck_version: page.deck_version, region_id: region.id, quote,
    pageNumber: page.page_number, regionKind: region.kind, automatic: !manual, manual,
  };
}

function currentTerms(courseId: string, items: readonly Term[]) {
  const terms = new Map<string, Term>();
  for (const term of items) {
    if (term?.course_id !== courseId || !term.id || !Number.isSafeInteger(term.version) || term.version < 1) {
      throw new Error('课程术语列表包含归属或版本无效的记录');
    }
    const previous = terms.get(term.id);
    if (!previous || previous.version < term.version) terms.set(term.id, term);
  }
  return [...terms.values()];
}

function automaticEvidence(terms: readonly Term[], pages: readonly Page[]) {
  return terms.flatMap(term => {
    const patterns = fields(term).map(matcher);
    const matches = new Map<string, Evidence>();
    for (const page of pages) {
      for (const region of page.regions) {
        for (const pattern of patterns) {
          for (const [quote] of region.text.matchAll(pattern)) {
            const hit = evidence(page, region, quote, false);
            matches.set(quoteKey(hit), hit);
          }
        }
      }
    }
    return matches.size ? [{ id: term.id, name: term.name, term, evidence: [...matches.values()] }] : [];
  });
}

function candidatesWithMarks(terms: readonly Term[], automatic: readonly Candidate[], marks: Iterable<Evidence>) {
  const candidates = new Map(automatic.map(item => [JSON.stringify(['term', item.id]), {
    ...item, evidence: new Map(item.evidence.map(hit => [quoteKey(hit), hit])),
  }]));
  for (const hit of marks) {
    const spelling = hit.quote.trim();
    const known = terms.filter(term => fields(term).some(field => spelling.match(matcher(field))?.includes(spelling)));
    for (const term of known.length ? known : [undefined]) {
      const id = term?.id ?? spelling.toLowerCase();
      const key = JSON.stringify([term ? 'term' : 'manual', id]);
      let candidate = candidates.get(key);
      if (!candidate) {
        candidate = { id, name: term?.name ?? hit.quote.trim(), term, evidence: new Map<string, Evidence>() };
        candidates.set(key, candidate);
      }
      const location = quoteKey(hit);
      candidate.evidence.set(location, { ...hit, automatic: candidate.evidence.has(location) });
    }
  }
  return [...candidates.values()].map(item => ({
    ...item, evidence: [...item.evidence.values()].sort((a, b) => a.pageNumber - b.pageNumber),
  }));
}

export function coverageStatus(term: Term | undefined, target: TermCoverageTarget) {
  const sign = term?.sign_resource;
  return {
    inclusion: term?.inclusion === 'included' ? '词库已收录' : '词库未收录',
    explanation: term?.explanation_review === 'rejected' ? '解释已拒绝'
      : term?.explanation_review === 'confirmed' && term.explanation.trim() ? '解释已确认' : '解释待确认',
    sign: sign?.status === 'available' && sign.review === 'confirmed' && !!sign.resource_id &&
      typeof sign.resource_version === 'number' && Number.isSafeInteger(sign.resource_version) &&
      sign.resource_version > 0 ? '手语资源已确认' : '暂无已确认手语资源',
    selectionReason: term ? termSelectionReason(term, target.courseId, target.pages) : '课程中无对应术语版本',
  };
}

export function coverageScope(target: TermCoverageTarget) {
  return JSON.stringify([target.classroomId, target.courseId, target.lessonId, target.taskId,
    target.deckId, target.deckVersion, target.sourceFileId]);
}

function validateTarget(target: TermCoverageTarget) {
  if (target.pages.some(page => page.lesson_id !== target.lessonId || page.deck_id !== target.deckId ||
    page.deck_version !== target.deckVersion || page.source_file_id !== target.sourceFileId)) {
    throw new Error('已核对的课件页与备课目标不匹配');
  }
}

function resolveQuote(text: string, quote: string) {
  if (text.includes(quote)) return quote;
  // Textareas normalize line endings. Recover the original slice for source validation.
  const start = text.replace(/\r\n?/g, '\n').indexOf(quote);
  if (start === -1) return '';
  const end = start + quote.length;
  let rawStart = start;
  let rawEnd = end;
  let skipped = 0;
  for (const match of text.matchAll(/\r\n/g)) {
    const offset = match.index - skipped++;
    if (offset >= end) break;
    if (offset < start) rawStart++;
    rawEnd++;
  }
  return text.slice(rawStart, rawEnd);
}

export class TermCoverageSession {
  private abort?: AbortController;
  private active = true;
  private terms: readonly Term[] | null = null;
  private automatic: readonly Candidate[] = [];
  private readonly marks = new Map<string, Evidence>();
  busy = false;
  error = '';
  candidates: readonly Candidate[] | null = null;

  constructor(private readonly target: TermCoverageTarget, private readonly api: CoverageApi, private readonly changed: () => void) {}

  activate() { this.active = true; }
  dispose() { this.active = false; this.abort?.abort(); this.busy = false; }

  async check() {
    if (!this.active || this.busy || this.api.mode !== 'persistent-development' || this.api.user !== 'teacher-demo') return;
    const abort = new AbortController();
    this.abort = abort;
    this.busy = true;
    this.error = '';
    this.candidates = null;
    this.terms = null;
    this.automatic = [];
    this.changed();
    try {
      validateTarget(this.target);
      const { items } = await this.api.terms(this.target.courseId, abort.signal);
      if (abort.signal.aborted) return;
      const terms = currentTerms(this.target.courseId, items);
      this.automatic = automaticEvidence(terms, this.target.pages);
      this.terms = terms;
      this.updateCandidates();
    } catch (error) {
      if (!abort.signal.aborted) {
        const detail = error instanceof NetworkError ? '网络请求失败，可重试读取' : (error as Error).message;
        this.error = `术语覆盖读取失败：${detail}`;
      }
    } finally {
      if (!abort.signal.aborted) {
        this.busy = false;
        this.changed();
      }
    }
  }

  mark(pageId: string, regionId: string, quote: string) {
    if (!this.active || !this.terms) return '请先完成术语覆盖检查';
    const page = this.target.pages.find(item => item.id === pageId);
    const region = page?.regions.find(item => item.id === regionId);
    const original = region && quote.trim() ? resolveQuote(region.text, quote) : '';
    if (!page || !region || !original) return '候选引文必须是所选区块原文的非空片段';
    const hit = evidence(page, region, original, true);
    this.marks.set(quoteKey(hit), hit);
    this.updateCandidates();
    this.changed();
    return '';
  }

  removeMark(source: TermSource) {
    if (!this.active || !this.terms || !this.marks.delete(quoteKey(source))) return;
    this.updateCandidates();
    this.changed();
  }

  private updateCandidates() {
    this.candidates = candidatesWithMarks(this.terms ?? [], this.automatic, this.marks.values());
  }
}

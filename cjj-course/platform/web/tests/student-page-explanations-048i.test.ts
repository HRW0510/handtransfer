import { describe, expect, it } from 'vitest';
import type { Snapshot, TermPack } from '../src/shared';
import { pageExplanations, termSignCoverage, type Entry } from '../src/student/logic';

const sign: Entry['sign_resource'] = { status: 'missing', review: 'pending', resource_id: null, resource_version: null };
const source = (page: string, quote: string, version = 2, region = 'r1') => ({
  ppt_page_id: page, deck_version: version, region_id: region, quote,
});
const term = (id: string, sources: Entry['sources']): Entry => ({
  term_id: id, term_version: 3, explanation: `解释 ${id}`, explanation_review: 'confirmed', sources, sign_resource: sign,
});
const snapshot = { term_pack_id: 'pack', classroom_id: 'room', current_ppt_page_id: 'p1', deck_version: 2 } as Snapshot;
const pack = (entries: Entry[]): TermPack => ({
  id: 'pack', classroom_id: 'room', lesson_id: 'lesson', version: 1, created_at: '', updated_at: '', frozen_at: '', entries,
});

describe('048I student page explanations', () => {
  it('uses each page’s original quote and shows a cross-page term once per page', () => {
    const shared = term('shared', [source('p2', '第二页原文'), source('p1', '第一页原文'), source('p1', '重复区块', 2, 'r2')]);
    const first = term('first', [source('p1', '本页术语')]);
    const second = term('second', [source('p2', '另一页术语')]);
    const frozen = pack([shared, first, second]);
    expect(pageExplanations(frozen, snapshot)).toEqual([
      { entry: shared, quote: '第一页原文' }, { entry: first, quote: '本页术语' },
    ]);
    expect(pageExplanations(frozen, { ...snapshot, current_ppt_page_id: 'p2' })).toEqual([
      { entry: shared, quote: '第二页原文' }, { entry: second, quote: '另一页术语' },
    ]);
  });

  it('ignores wrong page or deck version, blank text and unapproved explanations', () => {
    const entry = term('term', [source('p1', '引文')]);
    expect(pageExplanations(pack([
      { ...entry, explanation_review: 'pending' },
      { ...entry, explanation_review: 'rejected' },
      { ...entry, explanation: ' ' },
      term('wrong-page', [source('p2', '引文')]),
      term('wrong-version', [source('p1', '引文', 1)]),
      term('empty-quote', [source('p1', ' ')]),
    ]), snapshot)).toEqual([]);
    expect(pageExplanations(pack([]), snapshot)).toEqual([]);
  });

  it('ignores a frozen pack that belongs to a previous snapshot', () => {
    const frozen = pack([term('term', [source('p1', '引文')])]);
    expect(pageExplanations(frozen, { ...snapshot, term_pack_id: 'another-pack' })).toEqual([]);
    expect(pageExplanations(frozen, { ...snapshot, classroom_id: 'another-room' })).toEqual([]);
  });

  it('requires available, identified and reviewed sign media for confirmed coverage', () => {
    const available = { ...sign, status: 'available', resource_id: 'sign', resource_version: 2 } as const;
    expect(termSignCoverage(available)).toBe('手语资源待确认');
    expect(termSignCoverage({ ...available, review: 'confirmed' })).toBe('手语资源已确认');
    expect(termSignCoverage({ ...available, review: 'confirmed', resource_version: null })).toBe('暂无已确认手语资源');
    expect(termSignCoverage({ ...sign, status: 'pending' })).toBe('手语资源待确认');
    for (const status of ['missing', 'failed', 'text_only'] as const) {
      expect(termSignCoverage({ ...available, status, review: 'confirmed' })).toBe('暂无已确认手语资源');
    }
  });
});

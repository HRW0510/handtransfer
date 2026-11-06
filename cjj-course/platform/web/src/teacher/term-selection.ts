import type { Page, Term } from '../shared';

export function termSelectionReason(term: Term, courseId: string | undefined, pages: readonly Page[]) {
  if (term.course_id !== courseId || !term.id || !Number.isSafeInteger(term.version) || term.version < 1) return '术语归属或版本无效';
  if (term.inclusion !== 'included') return '未收录';
  if (term.explanation_review !== 'confirmed') return term.explanation_review === 'rejected' ? '专业解释已拒绝' : '专业解释待审核';
  const sign = term.sign_resource;
  if (typeof term.name !== 'string' || !term.name.trim() || typeof term.explanation !== 'string' || !term.explanation.trim() ||
    !sign || !['missing', 'pending', 'available', 'failed', 'text_only'].includes(sign.status) ||
    !['pending', 'confirmed'].includes(sign.review) || (sign.resource_id !== null && typeof sign.resource_id !== 'string') ||
    (sign.resource_version !== null && (!Number.isSafeInteger(sign.resource_version) || sign.resource_version < 1))) return '术语解释或手语资源字段无效';
  if (!Array.isArray(term.sources) || !term.sources.length) return '缺少真实来源';
  const deck = pages[0];
  for (const source of term.sources) {
    const page = pages.find(page => page.id === source?.ppt_page_id && page.deck_version === source.deck_version && page.deck_id === deck?.deck_id);
    const region = page?.regions.find(region => region.id === source.region_id);
    if (!region || typeof source.quote !== 'string' || !source.quote.trim() || !region.text.includes(source.quote)) return '来源与本次课件的页、版本、区块或原文不匹配';
  }
  return '';
}

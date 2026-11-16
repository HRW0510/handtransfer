import { useState } from 'react';
import type { Page } from '../../src/shared/types';

// Resolved by the isolated Vite transform. The normal application never imports this module.
export const frameKey = (page: Pick<Page, 'deck_id' | 'deck_version' | 'id'>) =>
  [page.deck_id, page.deck_version, page.id].map(encodeURIComponent).join('/');

export function PageFrame({ page, sources }: { page: Page; sources: Record<string, string> }) {
  const src = sources[frameKey(page)];
  return src ? <FrameImage key={src} src={src} page={page} /> : null;
}

function FrameImage({ src, page }: { src: string; page: Page }) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'missing'>('loading');
  return <div data-frame-page={page.id} data-frame-status={status}>
    {status !== 'missing' && <img src={src} alt={`第 ${page.page_number} 页课件画面`}
      hidden={status !== 'ready'} onLoad={() => setStatus('ready')} onError={() => setStatus('missing')}
      style={{ width: 'min(100%, 560px)', height: 'auto', display: status === 'ready' ? 'block' : 'none' }} />}
  </div>;
}

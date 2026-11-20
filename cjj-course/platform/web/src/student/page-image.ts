import { useEffect, useMemo, useState } from 'react';
import type { ClassroomApi, Snapshot } from '../shared';

export function usePageImage(api: ClassroomApi | undefined, snapshot: Snapshot | null, pageId: string | undefined) {
  const cid = snapshot?.classroom_id;
  const deckId = snapshot?.deck_id, deckVersion = snapshot?.deck_version;
  // Each visit has its own identity, even when returning quickly to the same page.
  const target = useMemo(() => api?.mode === 'persistent-development' && cid && pageId
    ? { api, cid, pageId } : null, [api, cid, deckId, deckVersion, pageId]);
  const [image, setImage] = useState<{ target: NonNullable<typeof target>; url: string } | null>(null);

  useEffect(() => {
    if (!target) return;
    const abort = new AbortController();
    let url: string | undefined;
    const release = () => {
      if (url) URL.revokeObjectURL(url);
      url = undefined;
    };
    void (async () => {
      try {
        const blob = await target.api.pageImage(target.cid, target.pageId, abort.signal);
        if (!blob || abort.signal.aborted) return;
        url = URL.createObjectURL(blob);
        const decoded = new Image();
        decoded.src = url;
        await decoded.decode();
        if (!abort.signal.aborted) setImage({ target, url });
      } catch {
        release();
      }
    })();
    return () => {
      abort.abort();
      release();
    };
  }, [target]);

  return image?.target === target ? image.url : null;
}

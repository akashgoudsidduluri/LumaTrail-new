// Panel history for watches (Stage 5): triggered watches surface here with
// their last result; full history lives in Settings → Data → Watches.
import { useEffect, useState } from 'react';
import { listWatches, WATCHES_KEY } from '@src/store/watches';
import type { WatchRecipe } from '@src/lumatrail/watch';

export function WatchNotices() {
  const [triggered, setTriggered] = useState<WatchRecipe[]>([]);
  useEffect(() => {
    const load = () =>
      void listWatches()
        .then(watches => setTriggered(watches.filter(w => w.state === 'triggered')))
        .catch(() => undefined);
    load();
    const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && WATCHES_KEY in changes) load();
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }, []);
  if (!triggered.length) return null;
  return (
    <div className="flex flex-col gap-1 border-b border-nb-border/60 px-3 py-2 text-xs">
      {triggered.map(watch => (
        <div key={watch.id} className="flex items-center gap-2">
          <span className="flex-1">
            Watch “{watch.name}” triggered
            {watch.history.length ? `: ${watch.history[watch.history.length - 1].detail}` : '.'}
          </span>
          <button
            type="button"
            className="underline"
            onClick={() => void chrome.tabs.create({ url: watch.url })}>
            Open page
          </button>
        </div>
      ))}
    </div>
  );
}

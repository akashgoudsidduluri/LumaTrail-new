// Watch recipes in chrome.storage.local (Stage 5). User-created only;
// reads revalidate and drop malformed records.
import { sanitizeWatches, WATCH_MAX_COUNT } from '@src/lumatrail/watch';
import type { WatchRecipe } from '@src/lumatrail/watch';

export const WATCHES_KEY = 'lt.watches.v1';

export async function listWatches(): Promise<WatchRecipe[]> {
  const stored = (await chrome.storage.local.get(WATCHES_KEY))[WATCHES_KEY];
  return sanitizeWatches(stored);
}

export async function writeWatches(watches: readonly WatchRecipe[]): Promise<void> {
  await chrome.storage.local.set({ [WATCHES_KEY]: watches.slice(0, WATCH_MAX_COUNT).map(w => ({ ...w })) });
}

export async function upsertWatch(watch: WatchRecipe): Promise<WatchRecipe[]> {
  const watches = (await listWatches()).filter(w => w.id !== watch.id);
  watches.push(watch);
  const kept = watches.slice(-WATCH_MAX_COUNT);
  await writeWatches(kept);
  return kept;
}

export async function eraseWatch(id: string): Promise<WatchRecipe[]> {
  const kept = (await listWatches()).filter(w => w.id !== id);
  await writeWatches(kept);
  return kept;
}

export async function eraseAllWatches(): Promise<void> {
  await chrome.storage.local.remove(WATCHES_KEY);
}

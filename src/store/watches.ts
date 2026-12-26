// Watch recipes + pending notices in chrome.storage.local. User-created
// only; reads revalidate and drop malformed records. Notices persist even
// when desktop-notification permission is missing, so alerts are never lost.
import { sanitizeWatchNotices, sanitizeWatches, WATCH_MAX_COUNT, WATCH_NOTICE_CAP } from '@src/lumatrail/watch';
import type { WatchNotice, WatchRecipe } from '@src/lumatrail/watch';

import { withStorageLock } from './storage-lock';

export const WATCHES_KEY = 'lt.watches.v1';
export const WATCH_NOTICES_KEY = 'lt.watchNotices.v1';

export async function listWatches(): Promise<WatchRecipe[]> {
  const stored = (await chrome.storage.local.get(WATCHES_KEY))[WATCHES_KEY];
  return sanitizeWatches(stored);
}

export async function writeWatches(watches: readonly WatchRecipe[]): Promise<void> {
  await chrome.storage.local.set({ [WATCHES_KEY]: watches.slice(0, WATCH_MAX_COUNT).map(w => ({ ...w })) });
}

export async function upsertWatch(watch: WatchRecipe): Promise<WatchRecipe[]> {
  return withStorageLock('watches', () => upsertWatchLocked(watch));
}

async function upsertWatchLocked(watch: WatchRecipe): Promise<WatchRecipe[]> {
  const current = await listWatches();
  const watches = current.filter(w => w.id !== watch.id);
  // At the cap a brand-new watch is refused (returned list unchanged) rather
  // than silently evicting the oldest watch to make room.
  if (watches.length >= WATCH_MAX_COUNT) return current;
  watches.push(watch);
  await writeWatches(watches);
  return watches;
}

export async function eraseWatch(id: string): Promise<WatchRecipe[]> {
  return withStorageLock('watches', () => eraseWatchLocked(id));
}

async function eraseWatchLocked(id: string): Promise<WatchRecipe[]> {
  const kept = (await listWatches()).filter(w => w.id !== id);
  await writeWatches(kept);
  return kept;
}

export async function eraseAllWatches(): Promise<void> {
  await chrome.storage.local.remove(WATCHES_KEY);
}

export async function listWatchNotices(): Promise<WatchNotice[]> {
  const stored = (await chrome.storage.local.get(WATCH_NOTICES_KEY))[WATCH_NOTICES_KEY];
  return sanitizeWatchNotices(stored);
}

export async function writeWatchNotices(notices: readonly WatchNotice[]): Promise<void> {
  await chrome.storage.local.set({ [WATCH_NOTICES_KEY]: notices.slice(-WATCH_NOTICE_CAP).map(n => ({ ...n })) });
}

export async function addWatchNotices(notices: readonly WatchNotice[]): Promise<WatchNotice[]> {
  return withStorageLock('watches', () => addWatchNoticesLocked(notices));
}

async function addWatchNoticesLocked(notices: readonly WatchNotice[]): Promise<WatchNotice[]> {
  if (!notices.length) return listWatchNotices();
  const kept = [...(await listWatchNotices()), ...notices].slice(-WATCH_NOTICE_CAP);
  await writeWatchNotices(kept);
  return kept;
}

export async function markWatchNoticesRead(ids?: readonly string[]): Promise<WatchNotice[]> {
  return withStorageLock('watches', () => markWatchNoticesReadLocked(ids));
}

async function markWatchNoticesReadLocked(ids?: readonly string[]): Promise<WatchNotice[]> {
  const current = await listWatchNotices();
  const notices = current.map(n => (!ids || ids.includes(n.id) ? { ...n, read: true } : n));
  if (notices.some((n, i) => n.read !== current[i].read)) await writeWatchNotices(notices);
  return notices;
}

export async function clearWatchNotices(): Promise<void> {
  await chrome.storage.local.remove(WATCH_NOTICES_KEY);
}

/** Remove one watch's pending notices (deleting a watch erases its alerts). */
export async function deleteWatchNotices(watchId: string): Promise<string[]> {
  return withStorageLock('watches', () => deleteWatchNoticesLocked(watchId));
}

async function deleteWatchNoticesLocked(watchId: string): Promise<string[]> {
  const notices = await listWatchNotices();
  const removed = notices.filter(n => n.watchId === watchId).map(n => n.id);
  if (removed.length) await writeWatchNotices(notices.filter(n => n.watchId !== watchId));
  return removed;
}

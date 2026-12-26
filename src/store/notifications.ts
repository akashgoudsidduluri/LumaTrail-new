// Unified in-app notification inbox (.24): task finished, approval needed,
// watch alerts and sign-in events share one persistent store, so an alert
// survives a missing desktop-notification permission and a worker restart.
// Desktop notifications are a best-effort mirror of these records; the
// record (with its click destination) is the source of truth.
import { withStorageLock } from './storage-lock';
import { assertWipeEpoch, currentWipeEpoch } from './generation';

export type NotificationKind = 'task-finished' | 'approval-needed' | 'watch' | 'sign-in';

export interface AppNotification {
  /** Persistent deterministic id; re-raising the same id dedupes. */
  id: string;
  kind: NotificationKind;
  title: string;
  message: string;
  at: number;
  read: boolean;
  /** Click destination, persisted with the record. */
  tabId?: number;
  url?: string;
  conversationId?: string;
  /** Options section to open (e.g. 'data' for sign-in/watch settings). */
  optionsSection?: string;
}

export const NOTIFICATIONS_KEY = 'lt.notifications.v1';
export const NOTIFICATION_CAP = 100;
const KINDS: readonly string[] = ['task-finished', 'approval-needed', 'watch', 'sign-in'];

export function sanitizeNotifications(raw: unknown): AppNotification[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AppNotification[] = [];
  for (const item of raw) {
    const n = item as Partial<AppNotification> | null;
    if (!n || typeof n.id !== 'string' || !n.id || n.id.length > 200 || seen.has(n.id)) continue;
    if (typeof n.kind !== 'string' || !KINDS.includes(n.kind)) continue;
    if (typeof n.title !== 'string' || typeof n.message !== 'string' || typeof n.at !== 'number') continue;
    seen.add(n.id);
    out.push({
      id: n.id,
      kind: n.kind as NotificationKind,
      title: n.title.slice(0, 160),
      message: n.message.slice(0, 500),
      at: n.at,
      read: n.read === true,
      tabId: typeof n.tabId === 'number' ? n.tabId : undefined,
      url: typeof n.url === 'string' && /^https?:\/\//.test(n.url) ? n.url.slice(0, 2048) : undefined,
      conversationId: typeof n.conversationId === 'string' ? n.conversationId.slice(0, 200) : undefined,
      optionsSection: typeof n.optionsSection === 'string' ? n.optionsSection.slice(0, 40) : undefined,
    });
  }
  return out.slice(-NOTIFICATION_CAP);
}

export async function listNotifications(): Promise<AppNotification[]> {
  const stored = (await chrome.storage.local.get(NOTIFICATIONS_KEY))[NOTIFICATIONS_KEY];
  return sanitizeNotifications(stored);
}

async function writeNotifications(items: readonly AppNotification[]): Promise<void> {
  await chrome.storage.local.set({ [NOTIFICATIONS_KEY]: items.slice(-NOTIFICATION_CAP).map(n => ({ ...n })) });
}

/**
 * Add (or re-raise) a notification. Same id = same event: an unread record
 * is kept as-is (deduped, no second desktop popup); a read record is
 * re-raised as unread with the fresh timestamp.
 */
export async function addNotification(
  input: Omit<AppNotification, 'at' | 'read'> & { at?: number },
  epoch?: number,
): Promise<{ notification: AppNotification; deduped: boolean }> {
  // Epoch is carried INTO the lock (.27 P0): checking before queueing
  // was the bug — an add blocked behind the lock while delete-everything
  // ran committed after the wipe and resurrected the inbox. The check
  // inside the locked section, after the wait, is the commit boundary.
  return withStorageLock('notifications', async () => {
    if (epoch !== undefined) assertWipeEpoch(epoch, 'Notification');
    return addNotificationLocked(input);
  });
}

/**
 * Hold the inbox lock across a caller's commit. Delete-everything uses
 * this (nested inside the data lock — the one lock order is
 * data -> notifications) so its wholesale clear + verification cannot
 * interleave with an inbox mutation from any context (worker, panel,
 * Settings): a queued mutation either commits before the clear (and is
 * cleared) or runs after it (and epoch/no-op checks stop recreation).
 */
export function withNotificationsLock<T>(fn: () => Promise<T>): Promise<T> {
  return withStorageLock('notifications', fn);
}

async function addNotificationLocked(
  input: Omit<AppNotification, 'at' | 'read'> & { at?: number },
): Promise<{ notification: AppNotification; deduped: boolean }> {
  const items = await listNotifications();
  const existing = items.find(n => n.id === input.id);
  if (existing && !existing.read) return { notification: existing, deduped: true };
  const notification: AppNotification = {
    ...input,
    title: input.title.slice(0, 160),
    message: input.message.slice(0, 500),
    at: input.at ?? Date.now(),
    read: false,
  };
  // Collapse obsolete approvals (.28 B): a newer approval for the same
  // conversation supersedes older unread ones; a finished task clears them.
  const kept = items.filter(n => {
    if (n.id === input.id) return false;
    if (
      n.kind === 'approval-needed' &&
      !n.read &&
      input.conversationId &&
      n.conversationId === input.conversationId &&
      (input.kind === 'approval-needed' || input.kind === 'task-finished')
    )
      return false;
    return true;
  });
  await writeNotifications([...kept, notification]);
  return { notification, deduped: false };
}

export async function markNotificationsRead(ids?: readonly string[], epoch?: number): Promise<AppNotification[]> {
  return withStorageLock('notifications', async () => {
    // Stale epoch: no write at all, so a pre-wipe mark-read queued
    // behind the lock cannot recreate the inbox key after the wipe.
    if (epoch !== undefined && epoch !== currentWipeEpoch()) return listNotifications();
    return markNotificationsReadLocked(ids);
  });
}

async function markNotificationsReadLocked(ids?: readonly string[]): Promise<AppNotification[]> {
  const current = await listNotifications();
  const items = current.map(n => (!ids || ids.includes(n.id) ? { ...n, read: true } : n));
  // No-op writes are skipped so a stale view cannot recreate the inbox
  // key after delete-everything.
  if (items.some((n, i) => n.read !== current[i].read)) await writeNotifications(items);
  return items;
}

export async function clearNotifications(epoch?: number): Promise<void> {
  await withStorageLock('notifications', async () => {
    if (epoch !== undefined && epoch !== currentWipeEpoch()) return;
    await chrome.storage.local.remove(NOTIFICATIONS_KEY);
  });
}

/** Remove notifications whose id starts with prefix; returns removed ids. */
export async function removeNotificationsByIdPrefix(prefix: string, epoch?: number): Promise<string[]> {
  return withStorageLock('notifications', async () => {
    if (epoch !== undefined && epoch !== currentWipeEpoch()) return [];
    return removeNotificationsByIdPrefixLocked(prefix);
  });
}

async function removeNotificationsByIdPrefixLocked(prefix: string): Promise<string[]> {
  const items = await listNotifications();
  const removed = items.filter(n => n.id.startsWith(prefix)).map(n => n.id);
  if (removed.length) await writeNotifications(items.filter(n => !n.id.startsWith(prefix)));
  return removed;
}

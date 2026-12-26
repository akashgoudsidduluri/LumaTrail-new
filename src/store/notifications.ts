// Unified in-app notification inbox (.24): task finished, approval needed,
// watch alerts and sign-in events share one persistent store, so an alert
// survives a missing desktop-notification permission and a worker restart.
// Desktop notifications are a best-effort mirror of these records; the
// record (with its click destination) is the source of truth.
import { withStorageLock } from './storage-lock';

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
): Promise<{ notification: AppNotification; deduped: boolean }> {
  return withStorageLock('notifications', () => addNotificationLocked(input));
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
  await writeNotifications([...items.filter(n => n.id !== input.id), notification]);
  return { notification, deduped: false };
}

export async function markNotificationsRead(ids?: readonly string[]): Promise<AppNotification[]> {
  return withStorageLock('notifications', () => markNotificationsReadLocked(ids));
}

async function markNotificationsReadLocked(ids?: readonly string[]): Promise<AppNotification[]> {
  const current = await listNotifications();
  const items = current.map(n => (!ids || ids.includes(n.id) ? { ...n, read: true } : n));
  // No-op writes are skipped so a stale view cannot recreate the inbox
  // key after delete-everything.
  if (items.some((n, i) => n.read !== current[i].read)) await writeNotifications(items);
  return items;
}

export async function clearNotifications(): Promise<void> {
  await withStorageLock('notifications', () => chrome.storage.local.remove(NOTIFICATIONS_KEY));
}

/** Remove notifications whose id starts with prefix; returns removed ids. */
export async function removeNotificationsByIdPrefix(prefix: string): Promise<string[]> {
  return withStorageLock('notifications', () => removeNotificationsByIdPrefixLocked(prefix));
}

async function removeNotificationsByIdPrefixLocked(prefix: string): Promise<string[]> {
  const items = await listNotifications();
  const removed = items.filter(n => n.id.startsWith(prefix)).map(n => n.id);
  if (removed.length) await writeNotifications(items.filter(n => !n.id.startsWith(prefix)));
  return removed;
}

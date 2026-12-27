// Unified notification service (.24): task-finished, approval-needed,
// watch and sign-in events all go through notifyUnified. Every event is
// first persisted to the in-app inbox (store/notifications) with a
// deterministic id (dedupe) and its click destination, so it survives a
// missing desktop-notification permission and a worker restart; the
// desktop popup is a best-effort mirror. Text is the extension's own
// words (watch notices carry the watch name/detail the user created) —
// never raw page or model text.
import { siteOf } from '@src/browser-control';
import type { OpenPrompt } from '@src/ui/protocol';
import type { WatchNotice, WatchRecipe } from '@src/lumatrail/watch';
import { addNotification, listNotifications, markNotificationsRead } from '@src/store/notifications';
import type { AppNotification, NotificationKind } from '@src/store/notifications';
import { assertWipeEpoch } from '@src/store/generation';

export type { AppNotification, NotificationKind };
export { listNotifications, markNotificationsRead };

export interface NotifyInput {
  /** Wipe epoch the raising operation started under (.25 B): a late
   *  completion after delete-everything must not recreate the inbox or
   *  a desktop notification. */
  epoch?: number;
  id: string;
  kind: NotificationKind;
  title: string;
  message: string;
  tabId?: number;
  url?: string;
  conversationId?: string;
  optionsSection?: string;
  /** Owning principal (.30.2); default: current principal at commit. */
  owner?: string;
}

export async function notifyUnified(input: NotifyInput): Promise<{ id: string; desktop: boolean; deduped: boolean }> {
  listen();
  if (input.epoch !== undefined) assertWipeEpoch(input.epoch, 'Notification');
  const record: NotifyInput = { ...input };
  delete record.epoch;
  // Epoch goes into the locked inbox commit (.27 P0), not just checked
  // before queueing: a wipe while this add waits behind the lock makes
  // the commit reject instead of resurrecting a deleted alert.
  const { notification, deduped } = await addNotification(record, input.epoch);
  if (deduped) return { id: notification.id, desktop: false, deduped: true };
  if (input.epoch !== undefined) assertWipeEpoch(input.epoch, 'Notification');
  let desktop = false;
  if (globalThis.chrome?.notifications) {
    desktop = await chrome.notifications
      .create(notification.id, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('/icon-128.png'),
        title: notification.title,
        message: notification.message,
      })
      .then(() => true)
      .catch(() => false);
    // Wipe landed while the desktop popup was being created: remove it
    // again rather than leaving a deleted alert on screen.
    if (desktop && input.epoch !== undefined) {
      try {
        assertWipeEpoch(input.epoch, 'Notification');
      } catch (error) {
        clearNotification(notification.id);
        throw error;
      }
    }
  }
  return { id: notification.id, desktop, deduped: false };
}

const NEEDS: Record<string, (site: string) => string> = {
  'write-card': site => `LumaTrail asks before it changes something on ${site}.`,
  handover: site => `LumaTrail needs you: a step on ${site} is yours to do.`,
  'ask-takeover': site => `LumaTrail needs you to do a step on ${site}.`,
  'ask-input': () => 'LumaTrail has a question for you.',
  'save-file': () => 'LumaTrail asks before it saves a file.',
  confirm: () => 'LumaTrail has a question for you.',
};

async function siteOfTab(tabId: number | undefined): Promise<string> {
  if (tabId === undefined) return 'this site';
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return siteOf(tab?.url ?? '') || 'this site';
}

export async function notifyNeeds(prompt: OpenPrompt, fallbackTab: number | undefined, epoch?: number): Promise<void> {
  const tabId = prompt.tabId ?? fallbackTab;
  const site = await siteOfTab(tabId);
  await notifyUnified({
    epoch,
    id: `approval-${prompt.id}`,
    kind: 'approval-needed',
    title: 'LumaTrail needs your approval',
    message: (NEEDS[prompt.kind] ?? NEEDS.confirm)(site),
    tabId,
    conversationId: prompt.conversationId,
  });
}

export async function notifyFinished(
  conversationId: string,
  ok: boolean,
  tabId: number | undefined,
  runId?: string,
  epoch?: number,
): Promise<void> {
  await notifyUnified({
    epoch,
    // Per-run id: a second finished run in the same conversation is a new
    // event, not a deduped repeat of the first.
    id: `task-${conversationId}-${runId ?? Date.now()}`,
    kind: 'task-finished',
    title: ok ? 'LumaTrail finished' : 'LumaTrail stopped',
    message: ok ? 'LumaTrail finished the task.' : 'LumaTrail stopped before finishing.',
    tabId,
    conversationId,
  });
}

export async function notifyWatchNotice(
  watch: WatchRecipe,
  notice: WatchNotice,
  epoch?: number,
  owner?: string,
): Promise<{ ok: boolean; reason?: string }> {
  const result = await notifyUnified({
    epoch,
    owner,
    id: notice.id,
    kind: 'watch',
    title: notice.title,
    message: notice.detail,
    url: notice.url ?? watch.url,
    optionsSection: 'data',
  });
  return result.desktop
    ? { ok: true }
    : { ok: false, reason: 'saved to in-app alerts; desktop notifications not granted' };
}

/** Sign-in events worth surfacing: linked/claimed, or action needed. */
export async function notifySignIn(event: 'linked' | 'action-needed', detail: string, epoch?: number): Promise<void> {
  const day = new Date().toISOString().slice(0, 10);
  await notifyUnified({
    epoch,
    id: `sign-in-${event}-${day}`,
    kind: 'sign-in',
    title: event === 'linked' ? 'Sync sign-in linked' : 'Sync sign-in needs you',
    message: detail,
    optionsSection: 'data',
  });
}

export function clearNotification(id: string): void {
  try {
    void chrome.notifications?.clear?.(id)?.catch(() => undefined);
  } catch {
    /* desktop mirror only */
  }
}

export async function handleNotificationClick(id: string): Promise<void> {
  clearNotification(id);
  const item = (await listNotifications().catch(() => [])).find(n => n.id === id);
  await markNotificationsRead([id]).catch(() => undefined);
  if (!item) return;
  if (item.tabId !== undefined) {
    // A click is a user gesture: the panel may open here.
    chrome.sidePanel?.open({ tabId: item.tabId }).catch(() => undefined);
    const tab = await chrome.tabs.update(item.tabId, { active: true }).catch(() => null);
    if (tab?.windowId !== undefined) void chrome.windows.update(tab.windowId, { focused: true });
    return;
  }
  if (item.url) {
    await chrome.tabs.create({ url: item.url }).catch(() => undefined);
    return;
  }
  if (item.optionsSection) {
    await chrome.tabs
      .create({ url: chrome.runtime.getURL(`/options.html#${item.optionsSection}`) })
      .catch(() => undefined);
  }
}

/** The click listener, once chrome.notifications exists: when the worker starts, or when the user allows it later. */
function listen(): void {
  if (
    globalThis.chrome?.notifications?.onClicked &&
    !chrome.notifications.onClicked.hasListener?.(handleNotificationClick)
  ) {
    chrome.notifications.onClicked.addListener(handleNotificationClick);
  }
}

listen();
globalThis.chrome?.permissions?.onAdded.addListener(listen);

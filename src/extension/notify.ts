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
import { assertWipeEpoch, currentWipeEpoch } from '@src/store/generation';
import { getConversationAnyOwner } from '@src/store/conversations';
import { peekPrincipal } from '@src/store/principal';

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
  // Capture at raise time (.30.9) even when the caller omitted it.
  const epoch = input.epoch ?? currentWipeEpoch();
  input = { ...input, epoch };
  assertWipeEpoch(epoch, 'Notification');
  // Explicit owner (.30.8 P0-17): a late alert for A must never be
  // stored under whoever is signed in at commit. Conversation alerts
  // take the conversation's owner; the rest capture the principal at
  // raise time, before any await that could cross a switch.
  if (!input.owner) {
    input = {
      ...input,
      owner: input.conversationId
        ? ((await getConversationAnyOwner(input.conversationId).catch(() => undefined))?.owner ??
          (await peekPrincipal()))
        : await peekPrincipal(),
    };
  }
  if (input.epoch !== undefined) assertWipeEpoch(input.epoch, 'Notification');
  const record: NotifyInput = { ...input };
  delete record.epoch;
  // Epoch goes into the locked inbox commit (.27 P0), not just checked
  // before queueing: a wipe while this add waits behind the lock makes
  // the commit reject instead of resurrecting a deleted alert.
  const { notification, deduped } = await addNotification(record, input.epoch);
  if (deduped) return { id: notification.id, desktop: false, deduped: true };
  // Desktop owner check (.30.9): another principal's alert is stored
  // in their inbox only — never popped up on the current principal's
  // screen with its title/message.
  if (notification.owner && notification.owner !== (await peekPrincipal()))
    return { id: notification.id, desktop: false, deduped: false };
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

/**
 * Whether a finished run earns a "finished the task" alert (.30.6).
 * Answer-provided outcomes — chat, information and draft replies — are
 * not tasks: alerting for them in the background told the user a task
 * finished when they only got an answer. The alert is reserved for
 * runs that actually carried action obligations or produced action
 * evidence this run (a newly created/settled obligation, a mutating
 * receipt, page-mutation evidence, an unresolved operation), for
 * action/unknown-intent requests (partial and failed action outcomes
 * keep alerting as before), and for background tasks. Restored
 * obligations/receipts from an earlier goal never count on their own:
 * the caller passes only what is new in this run.
 */
export interface FinishedAlertSignals {
  status: string;
  outcome?: string;
  /** classifyRequestIntent of the triggering user message, when known. */
  intent?: string;
  /** Obligations created this run and still unmet at the end. */
  newObligations?: number;
  /** Obligations proved (settled) during this run. */
  settledObligations?: number;
  /** Mutating receipts minted during this run (reads excluded). */
  newReceipts?: number;
  /** Page-mutation evidence recorded during this run. */
  newPageEvidence?: number;
  /** Unresolved operations left by this run. */
  unresolved?: number;
  /** A background task the user is not watching, not a chat reply. */
  background?: boolean;
}

export function shouldNotifyFinished(signals: FinishedAlertSignals): boolean {
  if (signals.status === 'stopped' || signals.status === 'awaiting_user') return false;
  // An answered outcome is an answer, never a finished/stopped task
  // (.31 P0/P1-03) — this gate comes before action-evidence and
  // background branches, which previously returned earlier and
  // could alert an ordinary conversation.
  if (signals.outcome === 'answered') return false;
  // Alert only settled obligations, mutating receipts or unresolved
  // operations (.30.8 P0-10, .31 P1-03): page evidence alone and a
  // merely-derived new obligation never alert an answer as a
  // finished task — a spurious obligation on ordinary chat must not
  // produce a stopped notice.
  const actionEvidence =
    (signals.settledObligations ?? 0) > 0 || (signals.newReceipts ?? 0) > 0 || (signals.unresolved ?? 0) > 0;
  if (
    !signals.background &&
    (signals.intent === 'information' || signals.intent === 'chat' || signals.intent === 'draft') &&
    !actionEvidence
  )
    return false;
  if (actionEvidence) return true;
  if (signals.background && signals.outcome !== 'answered') return true;
  // No action evidence (.30.7 P2-01): a successful answer never
  // alerts as a finished task, whatever its intent class — arithmetic,
  // a greeting, a recommendation and an unknown-shaped question are
  // answers, not tasks. Only a partial/failed action-shaped outcome
  // surfaces, so an unconfirmed action is not silently lost.
  if (signals.outcome === 'success' || signals.outcome === 'answered') return false;
  return signals.intent === 'action' || signals.intent === 'unknown';
}

export async function notifyFinished(
  conversationId: string,
  ok: boolean,
  tabId: number | undefined,
  runId?: string,
  epoch?: number,
  owner?: string,
): Promise<void> {
  await notifyUnified({
    epoch,
    owner,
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

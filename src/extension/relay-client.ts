// Desktop relay client (Stage 6): extension connects OUTBOUND (long-poll)
// to the user's local relay. Phone chat becomes a normal panel run: Ask
// mode, same consent gate and approval cards in the panel. Remote can
// send/stop only; prompt events are forwarded as "needs panel", never
// answerable remotely.
//
// Subscription lifecycle: exactly one relay-owned journal subscription at
// a time, for the active command only. It is unsubscribed and the active
// command cleared when the run ends (agent_end/error), on stop, whenever
// the relay is re-synced/disabled, and in dispatch's finally when dispatch
// itself fails or never starts a run — later panel activity in the same
// conversation is never forwarded to the phone under a stale id. A normal
// dispatch return keeps the subscription: handle() only launches the run,
// so agent_end/error is what ends it.
import { relayAuditLine, relayEventFromPanel, validateRelayCommand, validateRelayUrl } from '@src/lumatrail/relay';
import type { RelayEvent } from '@src/lumatrail/relay';
import { readRelaySettings } from '@src/store/relay';
import { readTextCapped } from '@src/lumatrail/connector-apis';
import { settingsStorage, DEFAULT_SETTINGS } from '@src/store/settings';
import type { RunManager, PanelConnection } from './run-manager';

let generation = 0;
let activeConversation: string | null = null;
let activeCommandId: string | null = null;
let journalUnsubscribe: (() => void) | null = null;
let subscribedConversation: string | null = null;
let activeConnection: PanelConnection | null = null;

/** Drops the journal subscription and active command. Keeps the conversation id for phone follow-ups unless told not to. */
function clearActive(keepConversation = true): void {
  journalUnsubscribe?.();
  journalUnsubscribe = null;
  subscribedConversation = null;
  activeConnection?.unsubscribe?.();
  if (activeConnection) activeConnection.unsubscribe = undefined;
  activeConnection = null;
  activeCommandId = null;
  if (!keepConversation) activeConversation = null;
}

export const RELAY_EVENT_TIMEOUT_MS = 5_000;
export const RELAY_POLL_MAX_BYTES = 256 * 1024;
export const RELAY_POLL_MAX_COMMANDS = 20;

async function postEvent(base: string, token: string, ev: RelayEvent): Promise<void> {
  // Bounded (.24): a stalled event POST must not delay dispatch cleanup
  // or hold the subscription open.
  await fetch(`${base}/api/ext/event`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(ev),
    signal: AbortSignal.timeout(RELAY_EVENT_TIMEOUT_MS),
  }).catch(() => undefined);
}

async function dispatch(runManager: RunManager, base: string, token: string, raw: unknown, gen: number): Promise<void> {
  const valid = validateRelayCommand(raw);
  if (!valid.ok) {
    console.info(relayAuditLine('relay-refused', '-', valid.error));
    return;
  }
  const cmd = valid.command;
  console.info(relayAuditLine(`relay-${cmd.type}`, cmd.id, cmd.type === 'chat' ? cmd.text : ''));
  if (cmd.type === 'stop') {
    try {
      if (activeConversation)
        await runManager.handle(
          { tabId: null, conversationId: activeConversation, sink: () => undefined },
          { type: 'stop', conversationId: activeConversation },
        );
      await postEvent(base, token, { type: 'status', id: cmd.id, status: 'stopped', at: Date.now() });
    } catch {
      await postEvent(base, token, {
        type: 'error',
        id: cmd.id,
        detail: 'Desktop failed to stop the run.',
        at: Date.now(),
      });
    } finally {
      // Even if stopping threw, nothing may keep forwarding under the
      // stopped command's id.
      clearActive();
    }
    return;
  }
  if (gen !== generation) return; // wipe/stop/re-pair invalidated this command
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (gen !== generation) return;
  const tabId = tabs[0]?.id;
  if (tabId === undefined) {
    await postEvent(base, token, { type: 'error', id: cmd.id, detail: 'No active tab on desktop.', at: Date.now() });
    return;
  }
  let settings;
  try {
    settings = (await settingsStorage.get()) ?? DEFAULT_SETTINGS;
  } catch {
    // Previous command (if any) is untouched: it may still be running
    // and legitimately forwarding. Only this command fails.
    await postEvent(base, token, {
      type: 'error',
      id: cmd.id,
      detail: 'Desktop could not read its settings.',
      at: Date.now(),
    });
    return;
  }
  if (gen !== generation) return;
  // A new phone command replaces any previous subscription/command.
  clearActive();
  activeCommandId = cmd.id;

  // Set once dispatch demonstrably started something (bound to a
  // conversation, the user message landed, or the send queued behind a
  // running run). handle() returning with none of these and no error
  // event means no run will ever report for this command.
  let started = false;
  const forward = (body: { type: string; [k: string]: unknown }) => {
    if (gen !== generation || activeCommandId !== cmd.id) return;
    if (body.type === 'message_end' || body.type === 'queue') started = true;
    const relayEv = relayEventFromPanel(cmd.id, body);
    if (relayEv) void postEvent(base, token, relayEv);
    if (body.type === 'agent_end' || body.type === 'error') clearActive();
  };
  const subscribeJournal = (conversationId: string) => {
    if (subscribedConversation === conversationId && journalUnsubscribe) return;
    journalUnsubscribe?.();
    subscribedConversation = conversationId;
    journalUnsubscribe = runManager.journal.subscribe(conversationId, ev =>
      forward(ev as unknown as { type: string; [k: string]: unknown }),
    );
  };

  const connection: PanelConnection = {
    tabId,
    conversationId: activeConversation,
    sink: event => {
      const body = event as unknown as { type: string; [k: string]: unknown };
      if (body.type === 'bound' && typeof body.conversationId === 'string') {
        started = true;
        activeConversation = body.conversationId;
        // The relay forwards via its own subscription; drop the run
        // manager's sink subscription so events are not posted twice.
        connection.unsubscribe?.();
        connection.unsubscribe = undefined;
        if (gen === generation && activeCommandId === cmd.id) subscribeJournal(body.conversationId);
        return;
      }
      // Direct-to-sink events only (bound/snapshot handled above, direct
      // errors): journal events arrive via subscribeJournal, not here,
      // once bound. Before bound, forward what the sink gets.
      if (!subscribedConversation) forward(body);
      else if (body.type === 'error') forward(body);
    },
  };

  let dispatchFailed = false;
  try {
    activeConnection = connection;
    // Follow-up chat in a known conversation: bound may not re-fire, so
    // subscribe up front.
    if (activeConversation) subscribeJournal(activeConversation);
    if (gen !== generation) return;
    await postEvent(base, token, { type: 'status', id: cmd.id, status: 'running', at: Date.now() });
    if (gen !== generation) return;
    await runManager.handle(connection, {
      type: 'send',
      tabId,
      conversationId: activeConversation,
      text: cmd.text,
      attachments: [],
      context: [],
      mode: 'ask',
      model: settings.defaultModel,
      reasoning: settings.reasoning,
    });
    if (connection.conversationId) activeConversation = connection.conversationId;
    // Stop landed while handle() was launching (.30.9): the run it
    // just started must be stopped, not left running ownerless.
    if (gen !== generation && activeConversation) {
      const conversationId = activeConversation;
      await runManager
        .handle({ tabId: null, conversationId, sink: () => undefined }, { type: 'stop', conversationId })
        .catch(() => undefined);
      return;
    }
    if (gen === generation && activeCommandId === cmd.id && !started) {
      dispatchFailed = true;
      await postEvent(base, token, {
        type: 'error',
        id: cmd.id,
        detail: 'Desktop did not start the run.',
        at: Date.now(),
      });
    }
  } catch {
    dispatchFailed = true;
    console.info(relayAuditLine('relay-dispatch-failed', cmd.id));
    // Skip the error post if agent_end/error already cleared this
    // command (its result already went to the phone).
    if (gen === generation && activeCommandId === cmd.id)
      await postEvent(base, token, {
        type: 'error',
        id: cmd.id,
        detail: 'Desktop failed to start the run.',
        at: Date.now(),
      });
  } finally {
    // Failure-path unsubscribe, guaranteed: a thrown/never-started
    // dispatch must not leak the journal subscription or the active
    // command id. Normal return keeps both — handle() only launches
    // the run, and agent_end/error/stop/re-sync clear them. The
    // gen/id guard keeps a newer command's subscription untouched.
    if (dispatchFailed && gen === generation && activeCommandId === cmd.id) clearActive();
  }
}

/** (Re)start polling from stored settings. Safe to call on every change. */
const seenCommandIds = new Set<string>();

export function syncRelayClient(runManager: RunManager): void {
  const gen = ++generation;
  // Seen ids survive re-sync (.30.9, capped): a redelivered command
  // after re-pair must not run twice.
  // Settings changed (possibly disabled/re-paired): nothing from the old
  // relay/base/token may keep forwarding.
  clearActive(false);
  void (async () => {
    const s = await readRelaySettings();
    if (gen !== generation) return;
    if (!s.enabled || !s.token) return;
    const url = validateRelayUrl(s.url, { cloudConsentOrigin: s.cloudConsentOrigin || undefined });
    if (!url.ok) {
      console.info(relayAuditLine('relay-bad-url', '-', url.error));
      return;
    }
    let backoff = 1000;
    while (gen === generation) {
      try {
        const res = await fetch(`${url.url}/api/ext/poll`, {
          headers: { authorization: `Bearer ${s.token}` },
          signal: AbortSignal.timeout(30_000),
        });
        if (res.status === 401) {
          console.info(relayAuditLine('relay-unauthorized', '-'));
          clearActive(false);
          return; // revoked/expired: stop until user re-pairs
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        backoff = 1000;
        // Capped poll body (.24): an uncapped res.json() let a hostile or
        // broken relay balloon worker memory.
        const { text, truncated } = await readTextCapped(res, RELAY_POLL_MAX_BYTES);
        if (truncated) throw new Error('relay poll response too large');
        const data = JSON.parse(text || '{}') as { commands?: unknown };
        const rawCommands = Array.isArray(data.commands) ? data.commands.slice(0, RELAY_POLL_MAX_COMMANDS) : [];
        // Stop commands first (.30.9): a stop in the same poll batch
        // must land before any chat in that batch launches a run.
        const isStop = (cmd: unknown) => (cmd as { type?: unknown })?.type === 'stop';
        const commands = [...rawCommands.filter(isStop), ...rawCommands.filter(cmd => !isStop(cmd))];
        const ackIds: string[] = [];
        for (const cmd of commands) {
          if (gen !== generation) return;
          const id = (cmd as { id?: unknown })?.id;
          // Redelivery dedupe: an already-dispatched command (ack lost)
          // is acked again, never run twice.
          if (typeof id === 'string' && seenCommandIds.has(id)) {
            ackIds.push(id);
            continue;
          }
          await dispatch(runManager, url.url, s.token, cmd, gen);
          if (typeof id === 'string' && id) {
            seenCommandIds.add(id);
            if (seenCommandIds.size > 200) seenCommandIds.delete(seenCommandIds.values().next().value as string);
            ackIds.push(id);
          }
        }
        if (ackIds.length)
          await fetch(`${url.url}/api/ext/ack`, {
            method: 'POST',
            headers: { authorization: `Bearer ${s.token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ ids: ackIds }),
            signal: AbortSignal.timeout(10_000),
          }).catch(() => undefined); // ack loss = redelivery, deduped above
      } catch {
        if (gen !== generation) return;
        await new Promise(r => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  })();
}

/** Test hook: forget seen command ids between unit tests. */
export function resetRelaySeenForTests(): void {
  seenCommandIds.clear();
}

export function stopRelayClient(): void {
  generation += 1;
  clearActive(false);
}

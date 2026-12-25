// Desktop relay client (Stage 6): extension connects OUTBOUND (long-poll)
// to the user's local relay. Phone chat becomes a normal panel run: Ask
// mode, same consent gate and approval cards in the panel. Remote can
// send/stop only; prompt events are forwarded as "needs panel", never
// answerable remotely.
import { relayAuditLine, relayEventFromPanel, validateRelayCommand, validateRelayUrl } from '@src/lumatrail/relay';
import type { RelayEvent } from '@src/lumatrail/relay';
import { readRelaySettings } from '@src/store/relay';
import { settingsStorage, DEFAULT_SETTINGS } from '@src/store/settings';
import type { RunManager, PanelConnection } from './run-manager';

let generation = 0;
let activeConversation: string | null = null;
let activeCommandId: string | null = null;

async function postEvent(base: string, token: string, ev: RelayEvent): Promise<void> {
  await fetch(`${base}/api/ext/event`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(ev),
  }).catch(() => undefined);
}

async function dispatch(runManager: RunManager, base: string, token: string, raw: unknown): Promise<void> {
  const valid = validateRelayCommand(raw);
  if (!valid.ok) {
    console.info(relayAuditLine('relay-refused', '-', valid.error));
    return;
  }
  const cmd = valid.command;
  console.info(relayAuditLine(`relay-${cmd.type}`, cmd.id, cmd.type === 'chat' ? cmd.text : ''));
  if (cmd.type === 'stop') {
    if (activeConversation)
      await runManager.handle(
        { tabId: null, conversationId: activeConversation, sink: () => undefined },
        { type: 'stop', conversationId: activeConversation },
      );
    await postEvent(base, token, { type: 'status', id: cmd.id, status: 'stopped', at: Date.now() });
    return;
  }
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  const tabId = tabs[0]?.id;
  if (tabId === undefined) {
    await postEvent(base, token, { type: 'error', id: cmd.id, detail: 'No active tab on desktop.', at: Date.now() });
    return;
  }
  const settings = (await settingsStorage.get()) ?? DEFAULT_SETTINGS;
  activeCommandId = cmd.id;
  const connection: PanelConnection = {
    tabId,
    conversationId: activeConversation,
    sink: event => {
      const body = event as unknown as { type: string; [k: string]: unknown };
      if (body.type === 'bound' && typeof body.conversationId === 'string') {
        activeConversation = body.conversationId;
        // Forward run events for this conversation to the phone.
        runManager.journal.subscribe(body.conversationId, ev => {
          if (!activeCommandId) return;
          const relayEv = relayEventFromPanel(activeCommandId, ev as unknown as { type: string; [k: string]: unknown });
          if (relayEv) void postEvent(base, token, relayEv);
        });
      }
      const relayEv = relayEventFromPanel(cmd.id, body);
      if (relayEv) void postEvent(base, token, relayEv);
    },
  };
  await postEvent(base, token, { type: 'status', id: cmd.id, status: 'running', at: Date.now() });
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
}

/** (Re)start polling from stored settings. Safe to call on every change. */
export function syncRelayClient(runManager: RunManager): void {
  const gen = ++generation;
  void (async () => {
    const s = await readRelaySettings();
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
          return; // revoked/expired: stop until user re-pairs
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        backoff = 1000;
        const data = (await res.json()) as { commands?: unknown[] };
        for (const cmd of data.commands ?? []) await dispatch(runManager, url.url, s.token, cmd);
      } catch {
        if (gen !== generation) return;
        await new Promise(r => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  })();
}

export function stopRelayClient(): void {
  generation += 1;
}

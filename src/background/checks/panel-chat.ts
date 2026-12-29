// The chat, end to end: the panel page (opened in a tab, since a side panel needs a user gesture) talks to the worker
// over the panel protocol, the worker calls the fixture server's fake OpenAI-compatible model through the real provider
// path, and the conversation survives the panel closing, also mid-reply.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';

const FIXTURES = 'http://localhost:8787';

export const FIXTURE_PROVIDER = {
  id: 'fixture',
  kind: 'openai-compatible',
  name: 'Fixture model',
  baseUrl: `${FIXTURES}/__llm/v1`,
  models: [{ name: 'fixture-model', overrides: { contextWindow: 32768 } }],
};

/** The fixture model as the default, and Ask as the default mode, which a check that chose Auto may have left. */
export async function seedFixtureModel(): Promise<void> {
  await fetch(`${FIXTURES}/__llm/reset`, { method: 'POST' });
  const stored = (await chrome.storage.local.get('nb.settings'))['nb.settings'] ?? {};
  await chrome.storage.local.set({
    'nb.providers': [FIXTURE_PROVIDER],
    'nb.settings': { ...stored, defaultMode: 'ask', defaultModel: { providerId: 'fixture', model: 'fixture-model' } },
  });
}

export async function scriptReplies(replies: unknown[]): Promise<void> {
  await fetch(`${FIXTURES}/__llm/script`, { method: 'POST', body: JSON.stringify({ replies }) });
}

interface PanelRead {
  ok: boolean;
  title: string;
  transcript: string;
  status: string;
  body: string;
  dialog: string;
  input: string;
  /** Whether the message box is disabled (no model). */
  inputDisabled?: boolean | null;
  activityImages?: number;
  chipImages?: number;
  buttons?: string[];
  /** The labels of the icon buttons that are disabled. */
  disabled?: string[];
}

export async function panel(tabId: number, op: string, extra: Record<string, unknown> = {}): Promise<PanelRead> {
  return chrome.runtime.sendMessage({ nbTest: 'panel', tabId, op, ...extra });
}

export async function openPanelTab(): Promise<chrome.tabs.Tab> {
  const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('/sidepanel.html'), active: true });
  await waitForLoad(tab.id!);
  await waitForPanel(tab.id!);
  return tab;
}

/** Semantic panel-ready wait: the test hook answers and the header controls exist. No fixed sleep. */
export async function waitForPanel(tabId: number, timeoutMs = 15_000): Promise<PanelRead> {
  const end = Date.now() + timeoutMs;
  let last: PanelRead | undefined;
  while (Date.now() < end) {
    last = await panel(tabId, 'read').catch(() => undefined);
    if (last?.buttons?.includes('New chat') && last.inputDisabled !== null && last.inputDisabled !== undefined)
      return last;
    await sleep(150);
  }
  throw new Error(
    `panel controls never appeared (blocked by: ${firstRunSurfaces(last?.body ?? '').join(', ') || 'panel not loaded'}). ` +
      `Panel tail: ${(last?.body ?? '').slice(-600)}`,
  );
}

/** First-run / blocking surfaces visible in a panel body, named for diagnostics. */
export function firstRunSurfaces(body: string): string[] {
  const surfaces: string[] = [];
  if (body.includes('Continue without account') || body.includes('Local-only is the default'))
    surfaces.push('account sign-in card');
  if (body.includes("What's new in LumaTrail")) surfaces.push("What's-new card");
  if (body.includes('Start locally — no model') || body.includes('Choose a model to start'))
    surfaces.push('no-model setup card');
  if (body.includes('Send to this model?')) surfaces.push('model-consent card');
  if (body.split('\n').some(l => l.trim() === 'Loading…')) surfaces.push('panel loading state');
  return surfaces;
}

const optionsPage = (tabId: number, op: string, extra: Record<string, unknown> = {}) =>
  chrome.runtime.sendMessage({ nbTest: 'options', targetTabId: tabId, op, ...extra }) as Promise<{
    ok: boolean;
    body?: string;
    disabled?: string[];
  }>;

/**
 * A packaged fresh install opens the welcome tab on install (autorun builds
 * skip that). If one is open, finish it through its real buttons — Next,
 * Next/Set-it-later, Open the panel — as a first-run user would, then close
 * the tab. Returns true when a welcome tab was driven.
 */
async function finishWelcomeTabIfOpen(): Promise<boolean> {
  const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL('/welcome.html*') });
  if (!tabs.length) return false;
  for (const tab of tabs) {
    const id = tab.id!;
    await waitForLoad(id);
    for (let step = 0; step < 5; step++) {
      let body = '';
      let disabled: string[] = [];
      const end = Date.now() + 10_000;
      while (Date.now() < end) {
        const read = await optionsPage(id, 'read').catch(() => undefined);
        body = read?.body ?? '';
        disabled = read?.disabled ?? [];
        if (body.includes('Welcome to LumaTrail')) break;
        await sleep(150);
      }
      if (!body.includes('Welcome to LumaTrail'))
        throw new Error(`blocked by welcome page: it never rendered. Body tail: ${body.slice(-600)}`);
      if (body.includes('Open the panel')) {
        await optionsPage(id, 'click', { label: 'Open the panel' });
        // Finish marks onboarding done asynchronously; wait for that write
        // before closing the tab or it can be lost with the page.
        let onboarded = false;
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && !onboarded) {
          onboarded =
            ((await chrome.storage.local.get('nb.settings'))['nb.settings'] as { onboarded?: boolean } | undefined)
              ?.onboarded === true;
          if (!onboarded) await sleep(150);
        }
        if (!onboarded) throw new Error('blocked by welcome page: "Open the panel" did not mark onboarding done');
        break;
      }
      if (body.includes('Pick a model')) {
        // Next waits for a default model; a journey that seeded one goes
        // Next, otherwise Set it later is the user's real path.
        const label = disabled.includes('Next')
          ? 'Set it later — the panel will prompt you when you first ask'
          : 'Next';
        const clicked = await optionsPage(id, 'click', { label });
        if (!clicked?.ok)
          throw new Error(`blocked by welcome model step: "${label}" not clickable. Body tail: ${body.slice(-600)}`);
      } else {
        await optionsPage(id, 'click', { label: 'Next' });
      }
      await sleep(250);
    }
    await chrome.tabs.remove(id).catch(() => undefined);
  }
  return true;
}

/**
 * Make a journey robust from a genuinely fresh profile: finish the welcome
 * tab if the install opened one, dismiss the account card (and, unless it is
 * the journey's subject, the What's-new card) through the real UI buttons a
 * user would press, then wait semantically for an enabled composer. A
 * no-model card is a product dead end for chat, so it fails naming that
 * surface instead of being worked around. Returns the surfaces dismissed.
 */
export async function preparePanel(
  tabId: number,
  options: { dismissWhatsNew?: boolean; timeoutMs?: number } = {},
): Promise<{ dismissed: string[] }> {
  const dismissed: string[] = [];
  if (await finishWelcomeTabIfOpen()) dismissed.push('welcome page');
  const end = Date.now() + (options.timeoutMs ?? 15_000);
  let last: PanelRead | undefined;
  while (Date.now() < end) {
    last = await panel(tabId, 'read').catch(() => undefined);
    const body = last?.body ?? '';
    if (!last?.buttons?.includes('New chat')) {
      await sleep(150);
      continue;
    }
    if (body.includes('Start locally — no model') || body.includes('Choose a model to start'))
      throw new Error(
        'blocked by no-model setup card: chat needs a model and the composer is locked ' +
          '(the journey seeded a fixture model, so the seed did not reach the panel). ' +
          `Panel tail: ${body.slice(-600)}`,
      );
    if (body.includes('Continue without account')) {
      const clicked = await panel(tabId, 'click', { label: 'Continue without account' });
      if (!clicked?.ok)
        throw new Error(
          `blocked by account sign-in card: "Continue without account" not clickable. Panel tail: ${body.slice(-600)}`,
        );
      dismissed.push('account sign-in card');
      await sleep(200);
      continue;
    }
    if ((options.dismissWhatsNew ?? true) && body.includes("What's new in LumaTrail")) {
      const clicked = await panel(tabId, 'click', { label: 'Got it' });
      if (!clicked?.ok)
        throw new Error(`blocked by What's-new card: "Got it" not clickable. Panel tail: ${body.slice(-600)}`);
      dismissed.push("What's-new card");
      await sleep(200);
      continue;
    }
    if (last.inputDisabled === false) return { dismissed };
    await sleep(150);
  }
  throw new Error(
    `composer never became usable (blocked by: ${firstRunSurfaces(last?.body ?? '').join(', ') || 'unknown surface'}; ` +
      `inputDisabled=${String(last?.inputDisabled)}). Panel tail: ${(last?.body ?? '').slice(-600)}`,
  );
}

/** Closes the panel document and opens it again on the same tab, so the tab keeps its binding. */
export async function reopenPanel(tabId: number): Promise<void> {
  await chrome.tabs.update(tabId, { url: 'about:blank' });
  await waitForLoad(tabId);
  await chrome.tabs.update(tabId, { url: chrome.runtime.getURL('/sidepanel.html') });
  await waitForLoad(tabId);
  await waitForPanel(tabId);
}

/**
 * The harness's recorded user decision on the model-consent card (§C2):
 * clicks "Allow once" with the least-privilege scope (no optional
 * boxes checked), exactly as a user would. There is no auto-approve
 * setting in the product; a check that wants denial polls without this.
 * Returns true when a card was approved.
 */
export async function approveConsentIfShown(tabId: number, options: { check?: string[] } = {}): Promise<boolean> {
  const read = await panel(tabId, 'read').catch(() => undefined);
  if (!read?.body.includes('Send to this model?')) return false;
  for (const label of options.check ?? []) await panel(tabId, 'click', { label });
  const clicked = await panel(tabId, 'click', { label: 'Allow once' });
  return !!clicked?.ok;
}

export async function waitForText(
  tabId: number,
  text: string,
  timeoutMs = 10_000,
  options: { approveConsent?: boolean; consentCheck?: string[] } = {},
): Promise<PanelRead> {
  const end = Date.now() + timeoutMs;
  let last: PanelRead | undefined;
  while (Date.now() < end) {
    if (options.approveConsent !== false)
      await approveConsentIfShown(tabId, { check: options.consentCheck }).catch(() => false);
    last = await panel(tabId, 'read');
    if (last?.transcript.includes(text)) return last;
    await sleep(150);
  }
  throw new Error(
    `"${text}" did not appear (visible surfaces: ${firstRunSurfaces(last?.body ?? '').join(', ') || 'none'}). ` +
      `Panel: ${JSON.stringify(last)}`,
  );
}

defineCheck({
  name: 'panel-chat',
  title: 'Panel chat',
  description:
    'Sends a message from the panel to the fake model, checks the streamed answer, closes and reopens the panel (also mid-reply) and checks that the conversation is still there.',
  async run() {
    await seedFixtureModel();
    const tab = await openPanelTab();
    try {
      await panel(tab.id!, 'type-send', { text: 'Hello there' });
      const first = await waitForText(tab.id!, 'You said: Hello there');
      if (!first.title.startsWith('Hello there')) throw new Error(`title: ${first.title}`);

      await reopenPanel(tab.id!);
      const reopened = await waitForText(tab.id!, 'You said: Hello there');

      // Closed while the reply streams: the run carries on in the worker.
      await scriptReplies([{ text: 'A slow answer that arrives while the panel is closed.', delayMs: 1500 }]);
      await panel(tab.id!, 'type-send', { text: 'Second question' });
      await sleep(300);
      await reopenPanel(tab.id!);
      const after = await waitForText(tab.id!, 'A slow answer that arrives while the panel is closed.');
      if (!after.transcript.includes('Second question')) throw new Error('the second question is missing');

      const requests = (await (await fetch(`${FIXTURES}/__llm/requests`)).json()) as Array<{
        messages: Array<{ role: string }>;
      }>;
      const roles = requests.at(-1)?.messages.map(m => m.role);
      const image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      return { reopened: reopened.transcript, lastRequestRoles: roles, requests: requests.length, image };
    } finally {
      await chrome.tabs.remove(tab.id!).catch(() => undefined);
    }
  },
});

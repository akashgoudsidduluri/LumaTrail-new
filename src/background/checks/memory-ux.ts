// Memory UX regression (scripted model that answers the name question only
// from what each request actually carries — not live-model proof):
// history off -> unknown + banner; one-tap enable history only
// (screenshots/attachments stay off) -> recall; a remembered grant without
// profile + a newly set profile name -> consent card re-asks (scope
// change), profile checked in a new conversation -> recall; profile
// cleared -> unknown and no name anywhere in the request.
import { getRun } from '@src/store/conversations';
import { defineCheck } from './registry';
import { sleep } from './helpers';
import {
  approveConsentIfShown,
  firstRunSurfaces,
  openPanelTab,
  panel,
  preparePanel,
  scriptReplies,
  seedFixtureModel,
  waitForText,
} from './panel-chat';

const FIXTURES = 'http://localhost:8787';

async function untilBody(tabId: number, needle: string, what: string): Promise<string> {
  for (let i = 0; i < 80; i++) {
    const body = (await panel(tabId, 'read')).body;
    if (body.includes(needle)) return body;
    await sleep(150);
  }
  const body = (await panel(tabId, 'read')).body;
  throw new Error(
    `${what}: "${needle}" not shown (visible surfaces: ${firstRunSurfaces(body).join(', ') || 'none'}): ${body.slice(0, 800)}`,
  );
}

async function requestCount(): Promise<number> {
  return ((await (await fetch(`${FIXTURES}/__llm/requests`)).json()) as unknown[]).length;
}

async function lastRequest(): Promise<string> {
  const requests = (await (await fetch(`${FIXTURES}/__llm/requests`)).json()) as unknown[];
  return JSON.stringify(requests.at(-1) ?? {});
}

async function newChat(tabId: number): Promise<void> {
  for (let i = 0; i < 40 && (await panel(tabId, 'read')).status !== 'Done'; i++) await sleep(150);
  await panel(tabId, 'click', { label: 'New chat' });
  // Semantic wait for the empty state (starters/account card/composer),
  // handling the move-tab confirmation if it appears (.30.6).
  for (let i = 0; i < 60; i++) {
    const read = await panel(tabId, 'read');
    if (read.body.includes('Move this tab to a new chat anyway?')) {
      await panel(tabId, 'click', { label: 'New chat' });
    } else if (read.transcript.trim() === '' && read.inputDisabled === false) {
      break;
    }
    await sleep(150);
  }
  // A fresh profile's account card can reappear on the empty state if it
  // was never dismissed; dismiss it through the real UI, as a user would.
  await preparePanel(tabId);
}

async function setProfileName(name: string): Promise<void> {
  const stored = (await chrome.storage.local.get('nb.settings'))['nb.settings'] ?? {};
  await chrome.storage.local.set({ 'nb.settings': { ...stored, profileName: name } });
}

defineCheck({
  name: 'memory-ux',
  title: 'Memory UX: history banner, one-tap enable, profile name',
  description:
    'History off forgets and says so; enabling history alone recalls; profile name is consent-gated and a scope change re-asks.',
  async run() {
    await seedFixtureModel();
    await setProfileName('');
    await chrome.storage.local.set({ 'lt.rememberedConsent.v1': [] });
    const tab = await openPanelTab();
    const id = tab.id!;
    const report: Record<string, unknown> = {};
    report.firstRunDismissed = (await preparePanel(id)).dismissed;
    try {
      // 1. Tell the name with history unchecked (Allow once, no boxes).
      await scriptReplies([{ nameFromMessages: true }, { nameFromMessages: true }]);
      await panel(id, 'type-send', { text: 'this is Akash' });
      const card = await untilBody(id, 'Send to this model?', 'consent card 1');
      report.cardMemoryHint = card.includes('History alone is enough');
      report.cardRequiredWording = card.includes('Earlier messages in this conversation are sent only if you check');
      await approveConsentIfShown(id);
      await waitForText(id, 'Your name is Akash.', 15_000);

      // 2. Ask in the same conversation, history still off: unknown, and
      // the banner explains why with the one-tap enable.
      await panel(id, 'type-send', { text: 'what is my name' });
      await untilBody(id, 'Send to this model?', 'consent card 2');
      await approveConsentIfShown(id);
      await waitForText(id, "I don't know your name.");
      const banner = await untilBody(id, 'Earlier history is off', 'history-off banner');
      report.bannerShown = banner.includes('Enable history for this conversation');
      report.historyOffRequestHasNoName = !(await lastRequest()).includes('this is Akash');

      // 3. One-tap enable: the card re-asks; check history only.
      await panel(id, 'click', { label: 'Enable history for this conversation' });
      const enableCard = await untilBody(id, 'Send to this model?', 'enable-history card');
      report.enableCardHistoryPresent = enableCard.includes(
        'Earlier conversation history (present in this conversation)',
      );
      await approveConsentIfShown(id, {
        check: ['Earlier conversation history (present in this conversation)'],
      });
      for (let i = 0; i < 60 && (await panel(id, 'read')).body.includes('Earlier history is off'); i++)
        await sleep(150);
      report.bannerGoneAfterEnable = !(await panel(id, 'read')).body.includes('Earlier history is off');

      // 4. Ask again: recall, no new card (conversation grant), and the
      // grant/request carry history only — no attachments/screenshots.
      await scriptReplies([{ nameFromMessages: true }]);
      const beforeRecall = await requestCount();
      await panel(id, 'type-send', { text: 'what is my name' });
      // The transcript already holds an earlier identical answer; wait for
      // this run's request and its Done status instead.
      for (let i = 0; i < 80 && (await requestCount()) <= beforeRecall; i++) await sleep(150);
      for (let i = 0; i < 80 && (await panel(id, 'read')).status !== 'Done'; i++) await sleep(150);
      report.recallAnswered = ((await panel(id, 'read')).transcript.match(/Your name is Akash\./g) ?? []).length >= 2;
      report.noCardAfterEnable = !(await panel(id, 'read')).body.includes('Send to this model?');
      const recallRequest = await lastRequest();
      report.recallRequestHasEarlierText = recallRequest.includes('this is Akash');
      report.recallRequestNoImages = !recallRequest.includes('image_url') && !recallRequest.includes('"type":"image"');
      const scope = (await chrome.storage.session.get('nb.scope'))['nb.scope'] as
        { tabs: Record<string, { conversationId: string }> } | undefined;
      const record = await getRun(scope?.tabs[id]?.conversationId ?? '');
      const classes = (record?.consent?.['dataClasses'] as string[] | undefined) ?? [];
      report.grantCategories = classes;
      report.grantHistoryOnly =
        classes.includes('prior-history') &&
        !classes.includes('attachments') &&
        !classes.includes('profile') &&
        record?.consent?.['screenshotsAllowed'] === false;

      // 5. Remembered grant without profile, then a profile name is set:
      // the next new conversation re-asks (scope change), profile checked
      // recalls in a fresh conversation with no history.
      await newChat(id);
      await scriptReplies([{ text: 'Hello.' }]);
      await panel(id, 'type-send', { text: 'What is a friendly greeting?' });
      await untilBody(id, 'Send to this model?', 'remember card');
      await panel(id, 'click', { label: 'Allow' });
      await waitForText(id, 'Hello.', 10_000, { approveConsent: false });

      await setProfileName('Akash');
      await newChat(id);
      await scriptReplies([{ nameFromMessages: true }]);
      await panel(id, 'type-send', { text: 'what is my name' });
      const profileCard = await untilBody(id, 'Send to this model?', 'profile scope-change card');
      report.scopeChangeReasked = profileCard.includes('Your profile name');
      await approveConsentIfShown(id, {
        check: ['Your profile name (from Settings → Memory) (present in this conversation)'],
      });
      await waitForText(id, 'Your name is Akash.', 10_000, { approveConsent: false });
      report.profileRequestHasName = (await lastRequest()).includes('preferred address is Akash');

      // 6. Profile cleared: new conversation, remembered grant covers,
      // unknown, and no name anywhere in the request.
      await setProfileName('');
      await newChat(id);
      await scriptReplies([{ nameFromMessages: true }]);
      await panel(id, 'type-send', { text: 'what is my name' });
      await waitForText(id, "I don't know your name.", 10_000, { approveConsent: false });
      report.clearedRequestHasNoName = !(await lastRequest()).includes('Akash');
      // Semantic final state (.30.5): the last run finished (status
      // Done, read from the run-status live region) with the unknown
      // answer in the transcript — not merely a copy match mid-stream.
      for (let i = 0; i < 40 && (await panel(id, 'read')).status !== 'Done'; i++) await sleep(150);
      const finalRead = await panel(id, 'read');
      report.finalStepReached = finalRead.status === 'Done' && finalRead.transcript.includes("I don't know your name.");

      report.image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      const failed = Object.entries(report).filter(
        ([k, v]) => k !== 'image' && k !== 'grantCategories' && k !== 'firstRunDismissed' && !v,
      );
      if (failed.length) throw new Error(`failed: ${JSON.stringify(report)}`);
      return report;
    } finally {
      await setProfileName('').catch(() => undefined);
      await chrome.tabs.remove(id).catch(() => undefined);
    }
  },
});

// .29 deferred replay (scripted/fixture, not live proof): the two .27 P0s
// replayed on the built extension in a real browser.
// 1. Two Settings tabs on Memory: tab 1 starts editing a fact, tab 2 erases
//    all facts, tab 1's stale editor must restore zero facts (UI
//    invalidation + worker missing-ID rejection on a stale-binding replay).
//    A fresh add afterwards works and appears in the other tab.
// 2. Consent card with gmail/drive/github/calendar "connected" (vault entry
//    names + client IDs only — no tokens, no live credentials): each
//    connector has its own label, the attachments label appears once,
//    checking a connector hides persistent Allow and shows the run-only
//    line, unchecked + scripted gmail_search is refused with
//    CONNECTOR_CONSENT before any provider read, and a checked connector
//    grant is run-only (next run asks again, nothing remembered).
import { handleMemoryRequest } from '@src/extension/memory-request';
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { openPanelTab, panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';

const FACT_A = 'Prefers a window seat on trains';
const FACT_B = 'Drinks filter coffee in the morning';
const STALE_EDIT = 'Stale edit that must never be restored';
const FRESH_FACT = 'Likes early morning walks';

interface OptionsReply {
  ok: boolean;
  body?: string;
  buttonStates?: Array<{ text: string; hidden: boolean; disabled: boolean }>;
  checkboxes?: Array<{ label: string; checked: boolean }>;
}

const options = (tabId: number, op: string, extra: Record<string, unknown> = {}) =>
  chrome.runtime.sendMessage({ nbTest: 'options', targetTabId: tabId, op, ...extra }) as Promise<OptionsReply>;

async function untilOptions(tabId: number, needle: string, what: string): Promise<string> {
  for (let i = 0; i < 60; i++) {
    const body = (await options(tabId, 'read').catch(() => undefined))?.body ?? '';
    if (body.includes(needle)) return body;
    await sleep(150);
  }
  throw new Error(`${what}: ${((await options(tabId, 'read')).body ?? '').slice(0, 800)}`);
}

async function untilPanel(tabId: number, needle: string, what: string): Promise<string> {
  for (let i = 0; i < 80; i++) {
    const body = (await panel(tabId, 'read').catch(() => undefined))?.body ?? '';
    if (body.includes(needle)) return body;
    await sleep(150);
  }
  throw new Error(`${what}: ${(await panel(tabId, 'read')).body.slice(0, 800)}`);
}

const TOUCHED = [
  'lt.longTermMemory.v1',
  'lt.longTermMemory.quarantine.v1',
  'lt.longTermMemory.v2.local-only',
  'lt.rememberedConsent.v1',
  'lt.vault.v1',
  'lt.connector.gmail.clientId',
  'lt.connector.drive.clientId',
  'lt.connector.github.clientId',
  'lt.connector.googleCalendar.clientId',
];

defineCheck({
  name: 'two-tab-memory-consent',
  title: 'Two-tab memory stale editor + connector consent labels/run-only (built extension)',
  description:
    'Stale memory editor after erase-all in another tab restores zero facts; consent card connector labels are ' +
    'distinct, run-only when checked, and unchecked connector tools are refused before any provider read.',
  async run() {
    await seedFixtureModel();
    const prior = await chrome.storage.local.get(TOUCHED);
    const report: Record<string, unknown> = {};
    const opened: number[] = [];
    try {
      await chrome.storage.local.remove(TOUCHED);
      // Seed two facts through the worker command path, capture the binding
      // a stale view would hold.
      const listed = await handleMemoryRequest({ op: 'list' });
      const binding = { generation: listed.generation as string, workspace: listed.workspace as string };
      await handleMemoryRequest({ op: 'add', ...binding, text: FACT_A, scope: 'global' });
      const seeded = await handleMemoryRequest({ op: 'add', ...binding, text: FACT_B, scope: 'global' });
      const facts = seeded.facts as Array<{ id: string; text: string; version?: number }>;
      const factA = facts.find(f => f.text === FACT_A)!;
      report.seededFacts = facts.length;

      // Two Settings tabs, both showing both facts.
      const tab1 = await chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#memory'), active: true });
      const tab2 = await chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#memory'), active: false });
      opened.push(tab1.id!, tab2.id!);
      await waitForLoad(tab1.id!);
      await waitForLoad(tab2.id!);
      const body1 = await untilOptions(tab1.id!, FACT_B, 'tab1 facts');
      const body2 = await untilOptions(tab2.id!, FACT_A, 'tab2 facts');
      report.bothTabsShowBothFacts = body1.includes(FACT_A) && body2.includes(FACT_B);

      // Tab 1 starts editing fact A (unsaved draft).
      const editClicked = await options(tab1.id!, 'click-near', { near: FACT_A, label: 'Edit' });
      await sleep(300);
      await options(tab1.id!, 'fill', { label: 'Edit fact', text: STALE_EDIT });
      report.staleEditorOpen = editClicked.ok && (await options(tab1.id!, 'read')).body!.includes('Save');

      // Tab 2 erases all facts.
      await options(tab2.id!, 'click', { label: 'Erase all facts' });
      await untilOptions(tab2.id!, 'No approved facts stored.', 'tab2 erased');
      await sleep(600);

      // Tab 1: editor cleared by invalidation, or Save is rejected — either
      // way zero facts come back.
      const tab1After = (await options(tab1.id!, 'read')).body ?? '';
      report.staleEditorCleared = !tab1After.includes(STALE_EDIT);
      if (tab1After.includes('Save')) await options(tab1.id!, 'click', { label: 'Save' });
      await sleep(600);
      const afterStaleSave = await handleMemoryRequest({ op: 'list' });
      report.zeroRestoredAfterStaleSave = (afterStaleSave.facts as unknown[]).length === 0;

      // Worker replay with the pre-erase binding: edit of the deleted fact
      // and an old-generation edit are both rejected, restoring nothing.
      let missingIdRejected = false;
      try {
        await handleMemoryRequest({
          op: 'edit',
          ...binding,
          id: factA.id,
          expectedVersion: factA.version ?? 1,
          text: STALE_EDIT,
        });
      } catch {
        missingIdRejected = true;
      }
      let oldGenerationRejected = false;
      try {
        await handleMemoryRequest({
          op: 'edit',
          generation: 'stale-generation',
          workspace: binding.workspace,
          id: factA.id,
          expectedVersion: 1,
          text: STALE_EDIT,
        });
      } catch {
        oldGenerationRejected = true;
      }
      report.staleBindingRejected = missingIdRejected && oldGenerationRejected;
      report.zeroRestoredAfterReplay =
        ((await handleMemoryRequest({ op: 'list' })).facts as unknown[]).length === 0 &&
        !(JSON.stringify(await chrome.storage.local.get(null)) ?? '').includes(STALE_EDIT);

      // Fresh add in tab 1 works and shows in tab 2.
      await options(tab1.id!, 'fill', { label: 'Add a fact about yourself', text: FRESH_FACT });
      await options(tab1.id!, 'click', { label: 'Add fact' });
      await untilOptions(tab1.id!, FRESH_FACT, 'tab1 fresh fact');
      await untilOptions(tab2.id!, FRESH_FACT, 'tab2 fresh fact');
      report.freshAddWorksAcrossTabs = true;

      // --- Consent replay -------------------------------------------------
      // Fake-connected connectors: entry names + client IDs only. No token
      // exists anywhere, so a provider read is impossible; the gate error
      // below proves refusal happens before any fetch.
      await chrome.storage.local.set({
        'lt.vault.v1': {
          v: 1,
          kdf: 'PBKDF2-SHA-256',
          iterations: 1,
          salt: 'AAAAAAAAAAAAAAAAAAAAAA==',
          iv: 'AAAAAAAAAAAAAAAA',
          ciphertext: 'AA==',
          entryNames: [
            'connector:gmail:tokens',
            'connector:drive:tokens',
            'connector:github:tokens',
            'connector:google-calendar:tokens',
          ],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          generation: 'check-generation',
        },
        'lt.connector.gmail.clientId': 'check-client',
        'lt.connector.drive.clientId': 'check-client',
        'lt.connector.github.clientId': 'check-client',
        'lt.connector.googleCalendar.clientId': 'check-client',
        'lt.rememberedConsent.v1': [],
      });
      const view = await openPanelTab();
      opened.push(view.id!);
      const id = view.id!;

      await scriptReplies([
        { toolCalls: [{ name: 'gmail_search', input: { query: 'invoice' }, id: 'g1' }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'partial', summary: 'Mail was not searched.' } }] },
      ]);
      await panel(id, 'type-send', { text: 'Search my mail for invoices' });
      const card = await untilPanel(id, 'Send to this model?', 'consent card');
      const labels = [
        'Gmail search results, metadata only',
        'Google Drive metadata / selected file text',
        'GitHub repository metadata / README',
        'Google Calendar busy/free blocks',
        'Your approved long-term memory facts',
      ];
      report.connectorLabelsDistinct = labels.every(l => card.includes(l));
      report.attachmentsLabelOnce = (card.match(/Attached files and selections/g) ?? []).length === 1;

      // Checking gmail: persistent Allow hides, run-only line shows.
      await panel(id, 'toggle', { label: 'Gmail search results' });
      await sleep(300);
      const checkedBody = (await panel(id, 'read')).body;
      const checkedDom = (await panel(id, 'dom')) as unknown as OptionsReply;
      report.runOnlyWhenConnectorChecked =
        checkedBody.includes('Connector access lasts for this run only') &&
        (checkedDom.buttonStates?.find(b => b.text === 'Allow')?.hidden ?? false);
      // Uncheck again: Allow returns; approve once with gmail unchecked.
      await panel(id, 'toggle', { label: 'Gmail search results' });
      await sleep(300);
      const uncheckedDom = (await panel(id, 'dom')) as unknown as OptionsReply;
      report.allowReturnsWhenUnchecked = !(uncheckedDom.buttonStates?.find(b => b.text === 'Allow')?.hidden ?? true);
      await panel(id, 'click', { label: 'Allow once' });
      // .30 P0-2: partial replaces model prose with the deterministic
      // incomplete summary naming the refused operation.
      await waitForText(id, 'Incomplete. A requested action was not confirmed', 15_000, { approveConsent: false });
      const requests = JSON.stringify(await (await fetch('http://localhost:8787/__llm/requests')).json());
      report.uncheckedConnectorRefusedBeforeRead = requests.includes('CONNECTOR_CONSENT');
      const remembered1 = JSON.stringify(
        (await chrome.storage.local.get('lt.rememberedConsent.v1'))['lt.rememberedConsent.v1'] ?? [],
      );
      report.nothingRememberedAfterAllowOnce = !/gmail|drive|github|calendar/.test(remembered1);

      // Checked connector + Allow once: works for this run, remembered
      // storage still holds no connector grant, next run asks again.
      await scriptReplies([{ text: 'Connector run reply.' }]);
      await panel(id, 'type-send', { text: 'Second question' });
      await untilPanel(id, 'Send to this model?', 'second consent card');
      await panel(id, 'toggle', { label: 'Gmail search results' });
      await sleep(200);
      await panel(id, 'click', { label: 'Allow once' });
      await waitForText(id, 'Connector run reply.', 15_000, { approveConsent: false });
      const remembered2 = JSON.stringify(
        (await chrome.storage.local.get('lt.rememberedConsent.v1'))['lt.rememberedConsent.v1'] ?? [],
      );
      report.connectorGrantNotRemembered = !/gmail|drive|github|calendar/.test(remembered2);

      await scriptReplies([{ text: 'Third reply.' }]);
      await panel(id, 'type-send', { text: 'Third question' });
      await untilPanel(id, 'Send to this model?', 'third consent card (run-only re-ask)');
      report.runOnlyReasksNextRun = true;
      await panel(id, 'click', { label: "Don't send" });
      await sleep(400);

      report.image = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
      const failed = Object.entries(report).filter(([k, v]) => k !== 'image' && k !== 'seededFacts' && v !== true);
      if (failed.length || report.seededFacts !== 2)
        throw new Error(`two-tab-memory-consent failed: ${JSON.stringify({ ...report, image: undefined })}`);
      return report;
    } finally {
      for (const tabId of opened) await chrome.tabs.remove(tabId).catch(() => undefined);
      await chrome.storage.local.remove(TOUCHED);
      if (Object.keys(prior).length) await chrome.storage.local.set(prior);
    }
  },
});

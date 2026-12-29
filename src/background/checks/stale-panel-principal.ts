// Stale-panel principal invalidation (.30.2 GPT partial finding,
// scripted/fixture packaged-build replay): panel + Memory settings are
// already open showing A's chat, A's alert and unsaved drafts; B signs
// in (sync config switches principal) with NO panel reload. The open
// panel must drop A's chat/alert/composer draft, and the open Memory
// tab must drop A's unsaved memory draft. A's stored records remain
// partitioned (not deleted) for A's return.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { openPanelTab, panel, preparePanel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';

// Phrased as a plain question: a bare marker token reads as a requested
// action to the .30.5 truth contract, which replaced the scripted reply
// with an unconfirmed-action partial and stopped this journey before the
// account switch (Codex .30.5 interim, reproduced in autorun).
const CHAT_MARKER = 'What does A-PRIVATE-CHAT-MARKER-302 mean?';
const ALERT_MARKER = 'A-PRIVATE-ALERT-MARKER-302';
const DRAFT_MARKER = 'A-UNSENT-DRAFT-MARKER-302';
const MEMORY_DRAFT = 'A memory draft that must clear';
const SERVER = 'https://sync.example.com';
const config = (email: string, principalId: string) => ({
  serverUrl: SERVER,
  email,
  tokenServerUrl: SERVER,
  tokenEmail: email,
  token: `seeded-${principalId}`,
  principalId,
  tokenPrincipalId: principalId,
  deviceId: 'check-device',
  googleClientId: '',
  categories: { vault: true, memory: true, settings: true, history: false },
  versions: {},
});
const A = config('a@example.com', 'acct-a-123456');
const B = config('b@example.com', 'acct-b-123456');
const A_OWNER = `sync:${SERVER}|acct:acct-a-123456`;
const TOUCHED = ['lt.sync.v1', 'lt.notifications.v1', 'lumatrail-account-card-dismissed'];

const options = (tabId: number, op: string, extra: Record<string, unknown> = {}) =>
  chrome.runtime.sendMessage({ nbTest: 'options', targetTabId: tabId, op, ...extra }) as Promise<{
    ok: boolean;
    body?: string;
  }>;

defineCheck({
  name: 'stale-panel-principal',
  title: 'Already-open panel drops A chat/alerts/drafts when B signs in (no reload)',
  description:
    'A chat + A alert + composer draft + Memory draft are open; principal switches A->B in storage; ' +
    'the same panel document and Memory tab must show none of A, while A records stay partitioned.',
  async run() {
    await seedFixtureModel();
    const prior = await chrome.storage.local.get(TOUCHED);
    const opened: number[] = [];
    const report: Record<string, unknown> = {};
    try {
      await chrome.storage.local.set({
        'lt.sync.v1': A,
        // No pre-dismissed account card (.30.6): A is connected, so the
        // card stays hidden on its own; preparePanel handles it via the
        // real UI if a fresh profile shows it.
        'lt.notifications.v1': [
          {
            id: 'stale-panel-alert-a',
            owner: A_OWNER,
            kind: 'task-finished',
            title: 'Task finished',
            message: ALERT_MARKER,
            at: Date.now(),
            read: false,
          },
        ],
      });
      const tab = await openPanelTab();
      opened.push(tab.id!);
      const id = tab.id!;
      report.firstRunDismissed = (await preparePanel(id)).dismissed;
      await scriptReplies([{ text: 'A reply visible only to A.' }]);
      await panel(id, 'type-send', { text: CHAT_MARKER });
      await waitForText(id, 'A reply visible only to A.', 15_000);
      // Unsent composer draft typed under A.
      await panel(id, 'fill', { label: 'Ask anything…', text: DRAFT_MARKER });
      let before = await panel(id, 'read');
      for (let i = 0; i < 40 && before.input !== DRAFT_MARKER; i++) {
        await sleep(150);
        before = await panel(id, 'read');
      }
      for (let i = 0; i < 40 && !before.body.includes(ALERT_MARKER); i++) {
        await sleep(150);
        before = await panel(id, 'read');
      }
      report.beforeShowsAChat = before.body.includes(CHAT_MARKER);
      report.beforeShowsAAlert = before.body.includes(ALERT_MARKER);
      report.beforeHoldsADraft = before.input === DRAFT_MARKER;

      // Memory settings tab with an unsaved draft under A.
      const mem = await chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#memory'), active: false });
      opened.push(mem.id!);
      await waitForLoad(mem.id!);
      // Semantic control wait (.30.6): the Memory field itself, not a sleep.
      let fieldReady = false;
      for (let i = 0; i < 80 && !fieldReady; i++) {
        fieldReady = !!(
          (await options(mem.id!, 'field', { label: 'Add a fact about yourself' }).catch(() => undefined)) as
            { ok?: boolean } | undefined
        )?.ok;
        if (!fieldReady) await sleep(150);
      }
      if (!fieldReady)
        throw new Error('blocked by Settings → Memory: "Add a fact about yourself" field never appeared');
      await options(mem.id!, 'fill', { label: 'Add a fact about yourself', text: MEMORY_DRAFT });
      for (let i = 0; i < 40; i++) {
        const v = (
          (await options(mem.id!, 'field', { label: 'Add a fact about yourself' })) as unknown as {
            value?: string;
          }
        ).value;
        if (v === MEMORY_DRAFT) break;
        await sleep(150);
      }
      report.beforeHoldsMemoryDraft =
        ((await options(mem.id!, 'field', { label: 'Add a fact about yourself' })) as unknown as { value?: string })
          .value === MEMORY_DRAFT;

      // Exact P0-01 replay (.30.7): expand A's conversation in the
      // already-open Settings → Memory page and leave it expanded.
      await options(mem.id!, 'click', { label: 'View' }).catch(() => undefined);
      let memBefore = (await options(mem.id!, 'read')).body ?? '';
      for (let i = 0; i < 40 && !memBefore.includes(CHAT_MARKER); i++) {
        await sleep(150);
        memBefore = (await options(mem.id!, 'read')).body ?? '';
      }
      report.beforeExpandedMemoryShowsA = memBefore.includes(CHAT_MARKER);

      // B signs in elsewhere: only the sync config changes. No reload
      // of the panel or the Memory tab, and no focus change.
      await chrome.storage.local.set({ 'lt.sync.v1': B });
      let after = await panel(id, 'read');
      for (let i = 0; i < 40 && (after.body.includes(CHAT_MARKER) || after.body.includes(ALERT_MARKER)); i++) {
        await sleep(150);
        after = await panel(id, 'read');
      }
      await sleep(500);
      after = await panel(id, 'read');
      report.afterHidesAChat = !after.body.includes(CHAT_MARKER) && !after.body.includes('A reply visible only to A.');
      report.afterHidesAAlert = !after.body.includes(ALERT_MARKER);
      report.afterClearsComposerDraft = after.input === '' && !after.body.includes(DRAFT_MARKER);
      // An empty chat renders the quick-start starters inside the
      // transcript region; semantic empty = no A content and the
      // starters (or a truly blank transcript) instead (.30.5).
      report.afterShowsEmptyChat =
        !after.transcript.includes(CHAT_MARKER) &&
        !after.transcript.includes('A reply visible only to A.') &&
        (after.transcript.trim() === '' || after.body.includes('Summarize this page'));
      let memAfter = (await options(mem.id!, 'read')).body ?? '';
      for (let i = 0; i < 40 && memAfter.includes(CHAT_MARKER); i++) {
        await sleep(150);
        memAfter = (await options(mem.id!, 'read')).body ?? '';
      }
      report.afterExpandedMemoryHidesA =
        !memAfter.includes(CHAT_MARKER) && !memAfter.includes('A reply visible only to A.');
      // Stays gone without focus/reload (Codex held it >17s).
      await sleep(2500);
      const memLater = (await options(mem.id!, 'read')).body ?? '';
      report.expandedMemoryStaysClear = !memLater.includes(CHAT_MARKER);
      report.afterClearsMemoryDraft =
        !memAfter.includes(MEMORY_DRAFT) &&
        ((await options(mem.id!, 'field', { label: 'Add a fact about yourself' })) as unknown as { value?: string })
          .value === '';

      // History drawer under B must not list A's conversation either.
      await panel(id, 'click', { label: 'History' }).catch(() => undefined);
      let historyBody = (await panel(id, 'read')).body;
      for (let i = 0; i < 40 && !historyBody.includes('Recent tasks'); i++) {
        await sleep(150);
        historyBody = (await panel(id, 'read')).body;
      }
      report.historyHidesA = !historyBody.includes(CHAT_MARKER);

      // A's alert record is partitioned, not deleted.
      const stored = (await chrome.storage.local.get('lt.notifications.v1'))['lt.notifications.v1'] as Array<{
        message?: string;
        owner?: string;
      }>;
      report.aAlertRecordRetainedPartitioned = stored.some(n => n.message === ALERT_MARKER && n.owner === A_OWNER);
      report.image = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' }).catch(() => undefined);
      const failed = Object.entries(report).filter(
        ([k, v]) => k !== 'image' && k !== 'firstRunDismissed' && v !== true,
      );
      if (failed.length)
        throw new Error(`stale-panel-principal failed: ${JSON.stringify({ ...report, image: undefined })}`);
      return report;
    } finally {
      for (const tabId of opened) await chrome.tabs.remove(tabId).catch(() => undefined);
      await chrome.storage.local.remove(TOUCHED);
      if (Object.keys(prior).length) await chrome.storage.local.set(prior);
    }
  },
});

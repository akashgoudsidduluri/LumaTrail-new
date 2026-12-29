// Integrated Reader entry (.30.7 P1-01): with an ordinary page open
// and no model/account, opening Reader (as Welcome does, no source
// parameter) must offer that page in the picker — never reader.html
// itself — and Read + Summarize on this device must produce a cited
// extractive result. The panel path passes ?source=<bound tab>.
// A-question-B (.30.10): a question/answer read or typed under
// account/page A must not stay visible or answerable after a
// principal switch, a manual picker switch, or A closing so the
// refresh picks B — including when there is no snapshot at all.
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';

const reader = (tabId: number, op: string, extra: Record<string, unknown> = {}) =>
  chrome.runtime.sendMessage({ nbTest: 'options', targetTabId: tabId, op, ...extra }) as Promise<{
    ok: boolean;
    body?: string;
    value?: string;
  }>;

async function waitReaderBody(tabId: number, text: string, timeoutMs = 15_000): Promise<string> {
  const end = Date.now() + timeoutMs;
  let body = '';
  while (Date.now() < end) {
    body = (await reader(tabId, 'read').catch(() => undefined))?.body ?? '';
    if (body.includes(text)) return body;
    await sleep(200);
  }
  throw new Error(`reader: "${text}" did not appear. Body tail: ${body.slice(-600)}`);
}

const QUESTION_LABEL = 'Ask or find on this page';

async function questionValue(tabId: number): Promise<string> {
  return (await reader(tabId, 'field', { label: QUESTION_LABEL }).catch(() => undefined))?.value ?? '<missing>';
}

async function fillQuestion(tabId: number, text: string): Promise<boolean> {
  await reader(tabId, 'fill', { label: QUESTION_LABEL, text });
  for (let i = 0; i < 40; i++) {
    if ((await questionValue(tabId)) === text) return true;
    await sleep(150);
  }
  return false;
}

async function waitQuestionCleared(tabId: number): Promise<boolean> {
  for (let i = 0; i < 40; i++) {
    if ((await questionValue(tabId)) === '') return true;
    await sleep(150);
  }
  return false;
}

const SYNC_SERVER = 'https://sync.example.com';
const syncConfig = (email: string, principalId: string) => ({
  serverUrl: SYNC_SERVER,
  email,
  tokenServerUrl: SYNC_SERVER,
  tokenEmail: email,
  token: `reader-check-token-${principalId}`,
  principalId,
  tokenPrincipalId: principalId,
  deviceId: 'check-device',
  googleClientId: '',
  categories: { vault: true, memory: true, settings: true, history: false },
  versions: {},
});

defineCheck({
  name: 'reader-source',
  title: 'Integrated Reader reads the intended page and summarizes with no model',
  description:
    'Welcome-style open (no source) picks the open page, not reader.html; Read + Summarize yields a cited ' +
    'extractive summary; the panel ?source= path preselects the bound tab; a principal switch, a manual ' +
    'picker switch and the read tab closing (refresh picks another page) each clear the typed question ' +
    'and refuse to answer from the previous page/account.',
  async run() {
    const opened: number[] = [];
    const report: Record<string, unknown> = {};
    const priorSync = (await chrome.storage.local.get('lt.sync.v1'))['lt.sync.v1'] as unknown;
    try {
      const page = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail/fixture.html`, active: true });
      opened.push(page.id!);
      await waitForLoad(page.id!);
      await sleep(300);
      // Welcome path: no source parameter, reader tab becomes active.
      const view = await chrome.tabs.create({ url: chrome.runtime.getURL('/reader.html'), active: true });
      opened.push(view.id!);
      await waitForLoad(view.id!);
      const ready = await waitReaderBody(view.id!, 'Ready to read');
      report.pickerShowsPage = ready.includes('Page to read') && !ready.includes('Could not read this tab');
      await reader(view.id!, 'click', { label: 'Read this page' });
      const read = await waitReaderBody(view.id!, 'text blocks');
      report.readIntendedPage = !read.includes('Could not read this tab');
      await reader(view.id!, 'click', { label: 'Summarize on this device' });
      const summary = await waitReaderBody(view.id!, 'Citations:');
      report.citedSummary = summary.includes('Citations:') && !summary.includes('Nothing read yet');
      // Panel path: explicit source tab preselected.
      const view2 = await chrome.tabs.create({
        url: chrome.runtime.getURL(`/reader.html?source=${page.id}`),
        active: true,
      });
      opened.push(view2.id!);
      await waitForLoad(view2.id!);
      await waitReaderBody(view2.id!, 'Ready to read');
      await reader(view2.id!, 'click', { label: 'Read this page' });
      await waitReaderBody(view2.id!, 'text blocks');
      report.sourceParamReads = true;

      // A-question-B, principal switch with a snapshot (.30.10):
      // ask on page A, then account B signs in via storage only.
      report.questionTyped = await fillQuestion(view2.id!, 'Which items are overdue?');
      await reader(view2.id!, 'click', { label: 'Ask' });
      const answered = await waitReaderBody(view2.id!, 'Atlas');
      report.answeredOnPageA = answered.includes('Atlas');
      await chrome.storage.local.set({ 'lt.sync.v1': syncConfig('b@example.com', 'acct-b-123456') });
      const afterSwitch = await waitReaderBody(view2.id!, 'account changed');
      report.principalSwitchClearsQuestion = await waitQuestionCleared(view2.id!);
      report.principalSwitchHidesAnswer = !afterSwitch.includes('Atlas') && !afterSwitch.includes('Citations:');

      // Principal switch with NO snapshot: a question typed under B
      // must not remain when the account changes again.
      report.questionTypedNoSnapshot = await fillQuestion(view2.id!, 'B private question marker');
      await chrome.storage.local.set({ 'lt.sync.v1': syncConfig('c@example.com', 'acct-c-123456') });
      await waitReaderBody(view2.id!, 'account changed');
      report.principalSwitchNoSnapshotClearsQuestion = await waitQuestionCleared(view2.id!);
      // Restore the prior account state before the source tests.
      if (priorSync === undefined) await chrome.storage.local.remove('lt.sync.v1');
      else await chrome.storage.local.set({ 'lt.sync.v1': priorSync });
      await waitReaderBody(view2.id!, 'account changed');

      // Page B joins the picker without hiding the reader: open it
      // inactive, then navigate it — the navigation refresh lists it
      // while the pick stays on page A.
      const pageB = await chrome.tabs.create({ url: 'about:blank', active: false });
      opened.push(pageB.id!);
      await chrome.tabs.update(pageB.id!, { url: `${FIXTURE_ORIGIN}/lumatrail/shop.html` });
      await waitForLoad(pageB.id!);
      await sleep(500);

      // Manual picker switch A->B: question/answer from A clear and
      // Ask refuses instead of answering from A's snapshot under B.
      await reader(view2.id!, 'click', { label: 'Read this page' });
      await waitReaderBody(view2.id!, 'text blocks');
      await fillQuestion(view2.id!, 'Which items are overdue?');
      await reader(view2.id!, 'click', { label: 'Ask' });
      await waitReaderBody(view2.id!, 'Atlas');
      await reader(view2.id!, 'select', { label: 'Page to read', value: String(pageB.id) });
      const afterPickB = await waitReaderBody(view2.id!, 'Local Shop');
      report.manualSourceSwitchClearsQuestion = await waitQuestionCleared(view2.id!);
      report.manualSourceSwitchHidesAnswer = !afterPickB.includes('Atlas');
      await reader(view2.id!, 'click', { label: 'Ask' });
      const askUnderB = await waitReaderBody(view2.id!, 'Nothing read yet');
      report.askUnderBRefusesA = !askUnderB.includes('Atlas');

      // Back to A, read + ask again, then A closes: the refresh
      // picks B, clears the question, and Ask/Summarize refuse A.
      await reader(view2.id!, 'select', { label: 'Page to read', value: String(page.id) });
      await waitReaderBody(view2.id!, 'Fictional project board');
      await reader(view2.id!, 'click', { label: 'Read this page' });
      await waitReaderBody(view2.id!, 'text blocks');
      await fillQuestion(view2.id!, 'Which items are overdue?');
      await reader(view2.id!, 'click', { label: 'Ask' });
      await waitReaderBody(view2.id!, 'Atlas');
      await chrome.tabs.remove(page.id!);
      const afterClose = await waitReaderBody(view2.id!, 'Local Shop');
      report.closedSourceRefreshClearsQuestion = await waitQuestionCleared(view2.id!);
      report.closedSourceRefreshHidesAnswer = !afterClose.includes('Atlas');
      await reader(view2.id!, 'click', { label: 'Ask' });
      const askAfterClose = await waitReaderBody(view2.id!, 'Nothing read yet');
      report.askAfterCloseRefusesA = !askAfterClose.includes('Atlas');
      await reader(view2.id!, 'click', { label: 'Summarize on this device' });
      await sleep(400);
      const summarizeAfterClose = (await reader(view2.id!, 'read')).body ?? '';
      report.summarizeAfterCloseRefusesA =
        summarizeAfterClose.includes('Nothing read yet') && !summarizeAfterClose.includes('Atlas');

      report.image = await chrome.tabs.captureVisibleTab(view2.windowId, { format: 'png' }).catch(() => undefined);
      const failed = Object.entries(report).filter(([k, v]) => k !== 'image' && v !== true);
      if (failed.length) throw new Error(`reader-source failed: ${JSON.stringify(report)}`);
      return report;
    } finally {
      for (const tabId of opened) await chrome.tabs.remove(tabId).catch(() => undefined);
      if (priorSync === undefined) await chrome.storage.local.remove('lt.sync.v1').catch(() => undefined);
      else await chrome.storage.local.set({ 'lt.sync.v1': priorSync }).catch(() => undefined);
    }
  },
});

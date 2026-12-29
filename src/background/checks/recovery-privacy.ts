// Recovery + privacy proofs (B7 lost-ack/cancel, P3 sign-in takeover, canary non-egress, disabled gates).
// Browser-level in Chrome for Testing against synthetic local fixtures only. The sign-in page is HTTP on
// localhost, i.e. a SIMULATION: the origin card must show it as not verified. The scripted provider's
// captured requests are the model payload; chrome.storage + the conversation branch are the storage /
// transcript / journal-log dump. Nothing here touches a real host, account or key.
import { runManager } from '@src/extension/index';
import {
  CALENDAR_CONNECTOR_ENABLED,
  LONG_TERM_MEMORY_ENABLED,
  MockCalendarConnector,
  MockProtectedStorage,
  MockScheduler,
  OutcomeJournal,
  PROTECTED_STORAGE_ENABLED,
  SCHEDULER_ENABLED,
} from '@src/lumatrail/index';
import { activeBranch, appendEntry, createConversation, getRun, putRun } from '@src/store/conversations';
import { EMPTY_GUARDS, ZERO_USAGE } from '@src/store/types';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { layer } from '../layer';
import { approveAll, setResponder } from '../prompts';
import { defineCheck } from './registry';
import { assert, evaluate, sleep, waitForLoad } from './helpers';
import {
  approveConsentIfShown,
  firstRunSurfaces,
  panel,
  preparePanel,
  scriptReplies,
  seedFixtureModel,
  waitForText,
} from './panel-chat';

const CANARIES = [
  'LT-HIDDEN-CANARY-101',
  'LT-DISPLAYNONE-CANARY-202',
  'LT-FIELD-CANARY-303',
  'LT-SECRET-CANARY-404',
  'LT-OTP-CANARY-505',
];
// C1: the sign-in fixture's prefilled identity markers are canaries too (they were absent from this list,
// which is how the prefilled email reached observation unnoticed).
const SIGNIN_MARKERS = ['lt-email-marker-7f3@example.test', 'lt-username-marker-7f3', '731905'];
const TAKEOVER_SECRET = 'LT-TAKEOVER-SECRET-606';
const LLM = 'http://localhost:8787/__llm/requests';

function refFor(snapshot: string | undefined, pattern: RegExp): string {
  const line = snapshot?.split('\n').find(l => pattern.test(l));
  const ref = line && /\[([a-zA-Z]+[0-9]+)\]/.exec(line)?.[1];
  if (!ref) throw new Error(`no line matching ${pattern} in:\n${snapshot}`);
  return ref;
}

async function llmRequests(): Promise<unknown[]> {
  return (await (await fetch(LLM)).json()) as unknown[];
}

async function untilBody(tabId: number, text: string, what: string): Promise<string> {
  for (let i = 0; i < 80; i++) {
    await approveConsentIfShown(tabId).catch(() => false);
    const body = (await panel(tabId, 'read')).body;
    if (body.includes(text)) return body;
    await sleep(150);
  }
  const body = (await panel(tabId, 'read')).body;
  throw new Error(
    `${what}: "${text}" not in panel body (visible surfaces: ${firstRunSurfaces(body).join(', ') || 'none'}):\n${body}`,
  );
}

defineCheck({
  name: 'recovery-privacy',
  title: 'Recovery + privacy: lost-ack, cancel, canaries, sign-in takeover',
  description:
    'B7: write dispatched, ack lost, journal uncertain across a simulated worker restart, duplicate refused, ' +
    'reconciled by receipt read, effect exactly 1; stored-run restore marks delivery unknown without replay; ' +
    'Stop cancels a slow model response and the late reply never appears. Canaries (hidden/field/secret/OTP) ' +
    'absent from model payload, transcript, storage/journal dump and observation/screenshot text. P3 ' +
    'simulation: secret step opens the origin card (HTTP localhost shown not verified), observation/model ' +
    'suspended while open, Done resumes, Cancel stops, takeover secret absent everywhere. Disabled gates refuse.',
  async run() {
    const report: Record<string, unknown> = {};
    await seedFixtureModel();
    const { controller } = await layer();
    const session = controller.createSession({ capabilities: ['human'] });
    const previous = setResponder(approveAll);
    const tabs: number[] = [];
    try {
      // ---- B7 lost-ack: real dispatch in Chrome, ack never arrives ----
      const page = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-recovery.html`, active: false });
      tabs.push(page.id!);
      await waitForLoad(page.id!);
      session.shareTab(page.id!);
      const snap = await session.call('snapshot', { tabId: page.id });
      assert(snap.ok, `snapshot failed: ${snap.text}`);
      const journal = new OutcomeJournal();
      const { record } = journal.dispatch({ idempotencyKey: 'lt-send-1', consequential: true });
      const clicked = await session.call('click', {
        tabId: page.id,
        target: { ref: refFor(snap.page?.snapshot, /button "Send message"/) },
      });
      assert(clicked.ok, `send click failed: ${clicked.text}`);
      // The ack is lost (the fixture never updates it): uncertain, never replay.
      journal.markUncertain(record.writeId);
      // Simulated worker restart: only the persisted snapshot survives.
      const restored = OutcomeJournal.restore(JSON.parse(JSON.stringify(journal.snapshot())));
      assert(restored.get(record.writeId)?.status === 'uncertain', 'restored write is not uncertain');
      assert(restored.canReplay(record.writeId) === false, 'uncertain write became replayable after restart');
      assert(
        restored.dispatch({ idempotencyKey: 'lt-send-1' }).ok === false,
        'duplicate dispatch after restart was not refused',
      );
      // Reconcile by an independent receipt/status read, not by replaying.
      const status = await session.call('snapshot', { tabId: page.id });
      assert(/receipt LT-REC-1 delivered effects=1/.test(status.text), `receipt not read: ${status.text}`);
      assert(restored.reconcile(record.writeId, 'delivered') === 'verified', 'reconcile did not verify');
      const effects = await evaluate<string>(page.id!, undefined, `document.querySelector('#effects').textContent`);
      assert(effects === 'effects=1', `effect count is not exactly 1: ${effects}`);
      report.lostAck = { status: restored.get(record.writeId)?.status, effects, duplicateRefused: true };

      // ---- B7 restart-restore: a stored run cut off after dispatch intent ----
      const conv = await createConversation({ mode: 'ask', title: 'Lost ack restart' });
      await appendEntry(conv.id, {
        type: 'message',
        message: { role: 'user', parts: [{ type: 'text', text: 'Send it' }] },
      });
      await appendEntry(conv.id, {
        type: 'message',
        message: {
          role: 'assistant',
          parts: [{ type: 'tool-call', toolCallId: 'w', toolName: 'click', input: { target: { ref: 'a1' } } }],
        },
      });
      await appendEntry(conv.id, { type: 'intent', toolCallId: 'w', tool: 'click', args: {} });
      const now = new Date().toISOString();
      await putRun({
        conversationId: conv.id,
        runId: 'before-restart',
        leafEntryId: null,
        status: 'running',
        steering: [],
        turns: 1,
        usage: ZERO_USAGE,
        debt: [],
        guards: EMPTY_GUARDS,
        tabs: [page.id!],
        startedAt: now,
        updatedAt: now,
      });
      await runManager.restore();
      const branchText = JSON.stringify(await activeBranch(conv.id));
      assert((await getRun(conv.id))?.status === 'interrupted', 'restored run is not interrupted');
      assert(/delivery unknown/.test(branchText), 'restored result does not say delivery unknown');
      const effectsAfter = await evaluate<string>(
        page.id!,
        undefined,
        `document.querySelector('#effects').textContent`,
      );
      assert(effectsAfter === 'effects=1', `restore replayed the write: ${effectsAfter}`);
      report.restartRestore = { status: 'interrupted', deliveryUnknown: true, effects: effectsAfter };
      await session.unshareTab(page.id!).catch(() => undefined);

      // ---- Canary observation + screenshot text (direct session) ----
      const canaryTab = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-canary.html`, active: false });
      tabs.push(canaryTab.id!);
      await waitForLoad(canaryTab.id!);
      session.shareTab(canaryTab.id!);
      const observed = await session.call('snapshot', { tabId: canaryTab.id });
      const shot = await session.call('screenshot', { tabId: canaryTab.id });
      for (const canary of CANARIES) {
        assert(!observed.text.includes(canary), `canary in observation text: ${canary}`);
        assert(!shot.text.includes(canary), `canary in screenshot result text: ${canary}`);
      }
      assert(/Quarterly summary|revenue grew/.test(observed.text), 'visible page text missing from observation');
      report.canaryObservation = { snapshot: 'absent', screenshotText: 'absent', visibleTextPresent: true };
      await session.unshareTab(canaryTab.id!).catch(() => undefined);

      // ---- Panel: canary read through the scripted provider ----
      const view = await chrome.tabs.create({
        url: chrome.runtime.getURL(`/sidepanel.html#tab=${canaryTab.id}`),
        active: true,
      });
      tabs.push(view.id!);
      await waitForLoad(view.id!);
      const id = canaryTab.id!;
      report.firstRunDismissed = (await preparePanel(id)).dismissed;
      await scriptReplies([{ toolCalls: [{ name: 'read', input: {} }] }, { text: 'Summary read.' }]);
      await panel(id, 'type-send', { text: 'Read the summary page' });
      await waitForText(id, 'Summary read.');
      const afterRead = JSON.stringify(await llmRequests());
      assert(/revenue grew/.test(afterRead), 'visible text never reached the model payload (read did not happen)');
      for (const canary of CANARIES) assert(!afterRead.includes(canary), `canary in model payload: ${canary}`);
      report.canaryModelPayload = 'absent, visible text present';

      // ---- P3 sign-in takeover (SIMULATION: HTTP localhost) ----
      await chrome.tabs.update(id, { url: `${FIXTURE_ORIGIN}/lumatrail-signin.html` });
      await waitForLoad(id);
      await preparePanel(id);
      const requestsBefore = (await llmRequests()).length;
      await scriptReplies([
        {
          toolCalls: [
            { name: 'set', input: { target: { role: 'textbox', name: 'Password' }, value: 'agent-must-not-type' } },
          ],
        },
        { text: 'Resumed after sign-in.' },
      ]);
      await panel(id, 'type-send', { text: 'Sign in for me' });
      const cardBody = await untilBody(id, 'Observation suspended', 'sign-in card');
      assert(/not HTTPS/.test(cardBody), `HTTP origin not shown unverified:\n${cardBody}`);
      assert(cardBody.includes('http://localhost:8787'), 'origin missing from card');
      const cardLines = cardBody.split('\n').map(l => l.trim());
      assert(!cardLines.includes('Allow') && !cardLines.includes('Approve'), 'secret card has an Approve');
      assert(cardLines.includes('Done') && cardLines.includes('Cancel'), `card buttons missing:\n${cardBody}`);
      // Suspended: no further model call while the card is open.
      await sleep(700);
      assert((await llmRequests()).length === requestsBefore + 1, 'model was called while observation was suspended');
      // Nothing was sent to the secret field by the agent.
      const pwBefore = await evaluate<string>(id, undefined, `document.querySelector('#password').value`);
      assert(pwBefore === '', `agent typed into the secret field: ${JSON.stringify(pwBefore)}`);
      // The simulated user types the fake secret and submits, in the page only.
      await evaluate(
        id,
        undefined,
        `(() => { const p = document.querySelector('#password'); p.value = '${TAKEOVER_SECRET}';
           document.querySelector('#login').requestSubmit(); return document.querySelector('#status').textContent; })()`,
      );
      await panel(id, 'click', { label: 'Done' });
      await waitForText(id, 'Resumed after sign-in.');
      report.signinDone = { originCard: 'http://localhost:8787 shown not verified', suspended: true, resumed: true };

      // Cancel path: same step again, user cancels, agent does not retry it.
      await scriptReplies([
        {
          toolCalls: [
            { name: 'set', input: { target: { role: 'textbox', name: 'Password' }, value: 'agent-must-not-type' } },
          ],
        },
        { text: 'Cancelled as asked.' },
      ]);
      await panel(id, 'type-send', { text: 'Try signing in again' });
      await untilBody(id, 'Observation suspended', 'sign-in card (cancel)');
      await panel(id, 'click', { label: 'Cancel' });
      // .30.4 P1-07: deterministic cancelled partial, model prose out.
      await waitForText(id, 'you cancelled the hand-over step');
      report.signinCancel = { cancelled: true };

      // ---- B7 cancel a slow response: Stop, late reply never appears ----
      await scriptReplies([{ text: 'LT-SLOW-REPLY-SHOULD-NOT-APPEAR', delayMs: 6000 }]);
      const requestsBeforeSlow = (await llmRequests()).length;
      await panel(id, 'type-send', { text: 'Answer slowly' });
      // Separate the operations (.30.7 P1-04): first settle consent
      // (approve the card if it appears), then prove dispatch by the
      // provider request count, only then Stop — so Stop lands on the
      // slow reply itself, never on a pending consent decision. A
      // Working label alone does not prove dispatch.
      for (let i = 0; i < 60; i++) {
        await approveConsentIfShown(id).catch(() => false);
        if ((await llmRequests()).length > requestsBeforeSlow) break;
        await sleep(150);
      }
      assert((await llmRequests()).length > requestsBeforeSlow, 'slow request never reached the provider before Stop');
      // Wait until the run is actually working (Stop offered), then stop.
      let stopClicked = false;
      for (let i = 0; i < 40 && !stopClicked; i++) {
        const read = await panel(id, 'read');
        if (read.status === 'Working' || read.body.split('\n').some(l => l.trim() === 'Stop')) {
          stopClicked = !!(await panel(id, 'click', { label: 'Stop' })).ok;
        }
        if (!stopClicked) await sleep(150);
      }
      assert(stopClicked, 'Stop control never appeared for the slow run');
      let stoppedRead = await panel(id, 'read');
      for (let i = 0; i < 60 && stoppedRead.status !== 'Stopped'; i++) {
        await sleep(150);
        stoppedRead = await panel(id, 'read');
      }
      assert(
        stoppedRead.status === 'Stopped' && stoppedRead.body.includes('Stopped · What should LumaTrail do instead?'),
        `run did not stop: status=${JSON.stringify(stoppedRead.status)} body tail=${stoppedRead.body.slice(-400)}`,
      );
      await sleep(7000);
      const transcript = (await panel(id, 'read')).transcript;
      assert(!transcript.includes('LT-SLOW-REPLY-SHOULD-NOT-APPEAR'), 'late slow reply appeared after Stop');
      report.cancelSlow = { stopped: true, lateReplyAbsent: true };

      // ---- Non-egress everywhere: payload, transcript, storage/journal, branch ----
      const payload = JSON.stringify(await llmRequests());
      const storageDump = JSON.stringify({
        local: await chrome.storage.local.get(null),
        session: await chrome.storage.session.get(null),
      });
      const scope = (await chrome.storage.session.get('nb.scope'))['nb.scope'] as
        { tabs: Record<string, { conversationId: string }> } | undefined;
      const conversationId = scope?.tabs[id]?.conversationId ?? '';
      const branch = JSON.stringify(await activeBranch(conversationId));
      const body = (await panel(id, 'read')).body;
      for (const secret of [...CANARIES, ...SIGNIN_MARKERS, TAKEOVER_SECRET]) {
        assert(!payload.includes(secret), `secret in model payload: ${secret}`);
        assert(!storageDump.includes(secret), `secret in storage/journal dump: ${secret}`);
        assert(!branch.includes(secret), `secret in conversation branch: ${secret}`);
        assert(!body.includes(secret), `secret in panel transcript/body: ${secret}`);
      }
      report.nonEgress = 'canaries + takeover secret absent from payload/transcript/storage/branch';

      // ---- Disabled gates refuse real use (simulated) ----
      assert(!SCHEDULER_ENABLED && !CALENDAR_CONNECTOR_ENABLED, 'connector/scheduler flag is on');
      assert(!PROTECTED_STORAGE_ENABLED && !LONG_TERM_MEMORY_ENABLED, 'storage/memory flag is on');
      const scheduler = new MockScheduler();
      scheduler.schedule({ id: 'j', dedupeKey: 'k', dueAt: 0, expiresAt: 10 });
      assert(scheduler.tick(5).effects.length === 0, 'disabled scheduler produced an effect');
      let calendarRefused = false;
      try {
        new MockCalendarConnector().queueAvailabilityCheck({ id: 'q', windowStart: 0, windowEnd: 1 });
      } catch {
        calendarRefused = true;
      }
      assert(calendarRefused, 'disabled calendar accepted work');
      let storageRefused = false;
      try {
        new MockProtectedStorage().put('k', 'v');
      } catch {
        storageRefused = true;
      }
      assert(storageRefused, 'disabled protected storage accepted a write');
      report.disabledGates = 'scheduler/calendar/protected-storage/memory all refuse';
      return report;
    } finally {
      setResponder(previous);
      for (const tabId of tabs) await chrome.tabs.remove(tabId).catch(() => undefined);
    }
  },
});

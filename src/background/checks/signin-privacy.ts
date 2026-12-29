// C1 sign-in observation privacy, browser-level against the synthetic sign-in fixture over HTTPS (ephemeral
// test certificate, SPKI-pinned by autorun) and HTTP. Prefilled email/username/OTP markers must appear on no
// surface — direct snapshot/read/find, screenshot result, model payload (incl. the initial outline), panel
// transcript, storage, conversation branch — while the harmless visible phrase (positive control) does.
// Screenshot capture of the sign-in view is refused; outgoing image payloads are counted. Takeover: verified
// origin card, observation/model suspended, other-origin navigation warns before Done resumes, tab change,
// stale refs discarded, Cancel, and a stored hand-over reopened by restore() (simulated worker restart).
import { runManager } from '@src/extension/index';
import { activeBranch, appendEntry, createConversation, putRun } from '@src/store/conversations';
import { EMPTY_GUARDS, ZERO_USAGE } from '@src/store/types';
import { FIXTURE_CROSS_ORIGIN, FIXTURE_HTTPS_ORIGIN, FIXTURE_ORIGIN } from '../fixtures-config';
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

const MARKERS = ['lt-email-marker-7f3@example.test', 'lt-username-marker-7f3', '731905'];
const CONTROL = 'Harmless visible phrase about quarterly picnics';
const LLM = 'http://localhost:8787/__llm/requests';

async function llmRequests(): Promise<unknown[]> {
  return (await (await fetch(LLM)).json()) as unknown[];
}

function assertNoMarkers(text: string, surface: string): void {
  for (const marker of MARKERS) assert(!text.includes(marker), `marker ${marker} in ${surface}`);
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
  name: 'signin-privacy',
  title: 'C1 sign-in observation privacy (HTTPS fixture, takeover, screenshot refusal)',
  description:
    'Prefilled email/username/OTP markers absent from snapshot/read/find/screenshot-result/model payload/' +
    'transcript/storage/branch, positive control present; screenshot capture refused with zero image payloads; ' +
    'verified HTTPS origin card, suspension during takeover, other-origin Done warns then resumes, tab change, ' +
    'stale ref refused, Cancel, stored hand-over reopened after simulated worker restart.',
  async run() {
    const report: Record<string, unknown> = {};
    await seedFixtureModel();
    const { controller } = await layer();
    const session = controller.createSession({ capabilities: ['human'] });
    const previous = setResponder(approveAll);
    const tabs: number[] = [];
    try {
      // ---- Direct observation surfaces on the HTTPS sign-in view ----
      const page = await chrome.tabs.create({ url: `${FIXTURE_HTTPS_ORIGIN}/lumatrail-signin.html`, active: false });
      tabs.push(page.id!);
      await waitForLoad(page.id!);
      const loaded = await chrome.tabs.get(page.id!);
      assert(loaded.url?.startsWith('https://localhost:8788/'), `HTTPS fixture did not load: ${loaded.url}`);
      session.shareTab(page.id!);
      const snap = await session.call('snapshot', { tabId: page.id });
      assert(snap.ok, `snapshot failed: ${snap.text}`);
      assertNoMarkers(snap.text, 'snapshot');
      assert(snap.text.includes(CONTROL), 'positive control missing from snapshot');
      assert(snap.text.includes('textbox "Email"') && snap.text.includes('textbox "Password"'), 'labels missing');
      const read = await session.call('read', { tabId: page.id });
      assertNoMarkers(read.text, 'read');
      assert(read.text.includes(CONTROL), 'positive control missing from read');
      const found = await session.call('find', { tabId: page.id, role: 'textbox' });
      assertNoMarkers(found.text, 'find');
      // Screenshot: refused before capture, viewport and full-page, no image data returned.
      let screenshotAttempts = 0;
      for (const args of [{ tabId: page.id }, { tabId: page.id, fullPage: true }]) {
        screenshotAttempts++;
        const shot = await session.call('screenshot', args);
        assert(!shot.ok && shot.error?.code === 'CAPTURE_FAILED', `screenshot not refused: ${shot.text}`);
        assert(!JSON.stringify(shot.data ?? {}).includes('base64'), 'screenshot returned image data');
        assertNoMarkers(shot.text, 'screenshot result');
      }
      report.direct = {
        snapshot: 'markers absent, control present',
        read: 'absent',
        find: 'absent',
        screenshotAttempts,
        screenshotRefused: screenshotAttempts,
      };
      const signInRef = /\[([a-zA-Z]+[0-9]+)\] button "Sign in"/.exec(snap.page?.snapshot ?? '')?.[1];
      await session.unshareTab(page.id!).catch(() => undefined);

      // ---- Panel flow: initial outline, takeover card on the verified origin ----
      const view = await chrome.tabs.create({
        url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
        active: true,
      });
      tabs.push(view.id!);
      await waitForLoad(view.id!);
      const id = page.id!;
      report.firstRunDismissed = (await preparePanel(id)).dismissed;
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
      assert(cardBody.includes('Verified origin: https://localhost:8788'), `verified origin missing:\n${cardBody}`);
      assertNoMarkers(cardBody, 'takeover card');
      // Initial outline reached the model already sanitized, positive control included.
      const payloadAtCard = JSON.stringify(await llmRequests());
      assertNoMarkers(payloadAtCard, 'model payload at card (initial outline)');
      assert(payloadAtCard.includes(CONTROL), 'positive control missing from initial outline payload');
      // Suspended: no further model call while the card is open.
      await sleep(700);
      assert((await llmRequests()).length === requestsBefore + 1, 'model called during takeover');
      const pw = await evaluate<string>(id, undefined, `document.querySelector('#password').value`);
      assert(pw === '', 'agent typed into the password field');
      // Card screenshot for the report (panel tab active; the sign-in tab itself is never captured).
      await chrome.tabs.update(view.id!, { active: true });
      await sleep(300);
      report.takeoverImage = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
      // Tab change during takeover: another tab comes forward; Done still resumes on the sign-in tab.
      const other = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-canary.html`, active: true });
      tabs.push(other.id!);
      await waitForLoad(other.id!);
      await evaluate(
        id,
        undefined,
        `(() => { document.querySelector('#password').value = 'lt-takeover-secret-9z'; document.querySelector('#login').requestSubmit(); return 1; })()`,
      );
      await panel(id, 'click', { label: 'Done' });
      await waitForText(id, 'Resumed after sign-in.');
      report.takeoverDone = {
        verifiedOrigin: 'https://localhost:8788',
        suspended: true,
        tabChange: true,
        resumed: true,
      };

      // ---- Other-origin navigation during takeover: first Done warns, second resumes; stale ref refused ----
      await chrome.tabs.update(id, { url: `${FIXTURE_HTTPS_ORIGIN}/lumatrail-signin.html` });
      await waitForLoad(id);
      await preparePanel(id);
      await scriptReplies([
        {
          toolCalls: [
            { name: 'set', input: { target: { role: 'textbox', name: 'Password' }, value: 'agent-must-not-type' } },
          ],
        },
        ...(signInRef ? [{ toolCalls: [{ name: 'click', input: { target: { ref: signInRef } } }] }] : []),
        { text: 'Moved and resumed.' },
      ]);
      await panel(id, 'type-send', { text: 'Sign in again' });
      await untilBody(id, 'Observation suspended', 'sign-in card (origin change)');
      await chrome.tabs.update(id, { url: `${FIXTURE_CROSS_ORIGIN}/lumatrail-canary.html` });
      await waitForLoad(id);
      await panel(id, 'click', { label: 'Done' });
      const warned = await untilBody(id, 'different origin', 'origin-change warning');
      assert(warned.includes('Observation suspended'), 'card closed on first Done after origin change');
      await panel(id, 'click', { label: 'Done' });
      // .30.4 P1-07: control returned on another origin with no
      // signed-in state observed — the honest ending is an
      // unconfirmed partial, never "Moved and resumed." success.
      const movedBody = await untilBody(id, 'Incomplete — not a success', 'honest incomplete after origin change');
      assert(/Unconfirmed sign-in/.test(movedBody), `unconfirmed sign-in not named:\n${movedBody}`);
      assert(!movedBody.includes('Moved and resumed.'), 'unverified sign-in claimed as resumed');
      const payloadMoved = JSON.stringify(await llmRequests());
      assert(payloadMoved.includes('different origin'), 'origin-change note missing from model payload');
      report.originChange = { warnedOnce: true, honestIncomplete: true, staleRefAttempted: !!signInRef };

      // ---- Cancel path ----
      await chrome.tabs.update(id, { url: `${FIXTURE_HTTPS_ORIGIN}/lumatrail-signin.html` });
      await waitForLoad(id);
      await preparePanel(id);
      await scriptReplies([
        {
          toolCalls: [
            { name: 'set', input: { target: { role: 'textbox', name: 'Password' }, value: 'agent-must-not-type' } },
          ],
        },
        { text: 'Cancelled as asked.' },
      ]);
      await panel(id, 'type-send', { text: 'Try once more' });
      await untilBody(id, 'Observation suspended', 'sign-in card (cancel)');
      await panel(id, 'click', { label: 'Cancel' });
      // .30.4 P1-07: deterministic cancelled partial, model prose out.
      await waitForText(id, 'you cancelled the hand-over step');
      report.cancel = { cancelled: true };

      // ---- Simulated worker restart: stored hand-over reopens, Done gives a fresh sanitized observation ----
      const conv = await createConversation({ mode: 'ask', title: 'C1 restart handover' });
      await appendEntry(conv.id, {
        type: 'message',
        message: { role: 'user', parts: [{ type: 'text', text: 'Sign in' }] },
      });
      await appendEntry(conv.id, {
        type: 'message',
        message: {
          role: 'assistant',
          parts: [
            {
              type: 'tool-call',
              toolCallId: 's',
              toolName: 'set',
              input: { target: { role: 'textbox', name: 'Password' } },
            },
          ],
        },
      });
      await appendEntry(conv.id, { type: 'intent', toolCallId: 's', tool: 'set', args: {} });
      const now = new Date().toISOString();
      await putRun({
        conversationId: conv.id,
        runId: 'before-restart',
        leafEntryId: null,
        status: 'awaiting_user',
        steering: [],
        turns: 1,
        usage: ZERO_USAGE,
        debt: [],
        guards: EMPTY_GUARDS,
        tabs: [id],
        startedAt: now,
        updatedAt: now,
        pendingPrompt: {
          kind: 'handover',
          request: {
            details: {
              reason: 'secret',
              target: 'textbox «Password»',
              site: 'localhost:8788',
              origin: FIXTURE_HTTPS_ORIGIN,
            },
            tabId: id,
          },
          openedAt: now,
          answers: { toolCallId: 's', partialResult: { ok: false } },
        },
      });
      await scriptReplies([{ text: 'Restart flow done.' }]);
      await runManager.restore();
      let card: { id: string; data: Record<string, unknown> } | undefined;
      for (let i = 0; i < 80 && !card; i++) {
        card = runManager.broker.promptsOf(conv.id)[0] as unknown as typeof card;
        if (!card) await sleep(150);
      }
      assert(card, 'restarted hand-over card did not reopen');
      assert(card.data.restarted === true, 'reopened card does not say restarted');
      assert(card.data.origin === FIXTURE_HTTPS_ORIGIN, 'reopened card origin mismatch');
      await runManager.broker.answer(card.id, 'given-back');
      let branchText = '';
      for (let i = 0; i < 80; i++) {
        branchText = JSON.stringify(await activeBranch(conv.id));
        if (branchText.includes('hand-over: the user did the step')) break;
        await sleep(150);
      }
      assert(branchText.includes('hand-over: the user did the step'), 'restart hand-over result missing');
      assertNoMarkers(branchText, 'restart branch (fresh observation)');
      assert(branchText.includes(CONTROL), 'positive control missing from restart observation');
      report.workerRestart = { simulated: true, cardReopened: true, freshSanitizedObservation: true };

      // ---- Non-egress everywhere + outgoing image payload count ----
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
      for (const [surface, text] of [
        ['model payload', payload],
        ['storage dump', storageDump],
        ['conversation branch', branch],
        ['panel body', body],
      ] as const) {
        assertNoMarkers(text, surface);
        assert(!text.includes('lt-takeover-secret-9z'), `takeover secret in ${surface}`);
        // The scripted model's own tool-call value ('agent-must-not-type') legitimately echoes in history;
        // that it never reached the field is asserted above via the empty password value.
      }
      const imagePayloads = (payload.match(/data:image|image_url/g) ?? []).length;
      assert(imagePayloads === 0, `outgoing image payloads: ${imagePayloads}`);
      report.nonEgress = {
        surfaces: ['payload', 'storage', 'branch', 'panel'],
        imagePayloads,
        modelRequests: (await llmRequests()).length,
      };
      return report;
    } finally {
      setResponder(previous);
      for (const tabId of tabs) await chrome.tabs.remove(tabId).catch(() => undefined);
    }
  },
});

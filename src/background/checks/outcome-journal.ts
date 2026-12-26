// OutcomeJournal exactly-once, installed extension + controlled fixture.
// Phase 1 (outcome-journal-begin): two approved consequential sends through
// the real gate; pending records persist before dispatch; acks are lost
// (fixture never updates ack) so both are marked uncertain. The external
// script then ACTUALLY terminates the service worker via CDP and wakes it.
// Phase 2 (outcome-journal-reconcile): fresh worker module (new boot id),
// journal restored from chrome.storage.local, duplicate begin refused,
// independent receipt read reconciles one to verified (effects=1), the
// no-receipt one stays uncertain and is never repeated (unknown=1).
import { createAgentSession } from '@src/extension/agent-session';
import { OUTCOME_JOURNAL_KEY, WORKER_BOOT_ID, outcomeStore } from '@src/extension/outcomes';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { layer } from '../layer';
import { approveAll, setResponder } from '../prompts';
import { assert, evaluate, waitForLoad } from './helpers';
import { defineCheck } from './registry';

function refFor(snapshot: string | undefined, pattern: RegExp): string {
  const line = snapshot?.split('\n').find(l => pattern.test(l));
  const ref = line && /\[([a-zA-Z]+[0-9]+)\]/.exec(line)?.[1];
  if (!ref) throw new Error(`no line matching ${pattern} in:\n${snapshot}`);
  return ref;
}

async function fixtureTab(): Promise<number> {
  const tabs = await chrome.tabs.query({ url: `${FIXTURE_ORIGIN}/lumatrail-outcome-journal.html` });
  if (tabs[0]?.id) return tabs[0].id;
  const tab = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-outcome-journal.html`, active: false });
  await waitForLoad(tab.id!);
  return tab.id!;
}

defineCheck({
  name: 'outcome-journal-begin',
  title: 'OutcomeJournal phase 1: approved sends, lost acks, uncertain',
  description: 'Real gate + durable journal; effects exactly 1 each; records uncertain before worker termination.',
  async run() {
    await chrome.storage.local.remove(OUTCOME_JOURNAL_KEY);
    const { controller } = await layer();
    const session = createAgentSession(controller);
    const previous = setResponder(approveAll);
    const tabId = await fixtureTab();
    try {
      session.shareTab(tabId);
      await session.call('snapshot', { tabId }); // attaches the debugger
      await evaluate(tabId, undefined, `localStorage.removeItem('lt-outcome-state'); location.reload(); 'reset'`);
      await waitForLoad(tabId);
      const writeIds: string[] = [];
      for (const label of [/button "Send with receipt"/, /button "Send without receipt"/]) {
        const snap = await session.call('snapshot', { tabId });
        assert(snap.ok, `snapshot failed: ${snap.text}`);
        const clicked = await session.call('click', { tabId, target: { ref: refFor(snap.page?.snapshot, label) } });
        assert(clicked.ok, `click failed: ${clicked.text}`);
        const writeId = /outcome-journal: (write-\d+)/.exec(clicked.text)?.[1];
        assert(writeId, `no outcome-journal write id in result: ${clicked.text}`);
        writeIds.push(writeId);
        // Acknowledgement lost: the fixture ack never updates.
        await outcomeStore().markUncertain(writeId);
      }
      const effects = await evaluate<string>(tabId, undefined, `document.querySelector('#effects').textContent`);
      assert(effects === 'effects=1 unknown=1', `effects not exactly 1 each: ${effects}`);
      const records = await outcomeStore().list();
      assert(
        records.length === 2 && records.every(r => r.status === 'uncertain'),
        `records: ${JSON.stringify(records)}`,
      );
      assert(!JSON.stringify(records).includes('Send with'), 'target text leaked into journal record');
      return { bootId: WORKER_BOOT_ID, writeIds, effects, statuses: records.map(r => r.status) };
    } finally {
      setResponder(previous);
      await session.unshareTab(tabId).catch(() => undefined);
    }
  },
});

defineCheck({
  name: 'outcome-journal-reconcile',
  title: 'OutcomeJournal phase 2: after real worker restart, reconcile, no repeat',
  description:
    'Journal restored uncertain; duplicate refused; receipt verifies one; unknown stays uncertain; effects stay 1.',
  async run() {
    const tabId = await fixtureTab();
    const { controller } = await layer();
    const session = createAgentSession(controller);
    session.shareTab(tabId);
    await session.call('snapshot', { tabId }); // re-attach after worker restart
    const store = outcomeStore();
    const records = await store.list();
    assert(records.length === 2, `expected 2 restored records, got ${JSON.stringify(records)}`);
    assert(
      records.every(r => r.status === 'uncertain'),
      `restored not uncertain: ${JSON.stringify(records)}`,
    );
    // Duplicate dispatch under a consumed approval key is refused.
    const dup = await store.port.begin({
      idempotencyKey: records[0].idempotencyKey,
      category: records[0].category ?? 'submit',
      action: records[0].action ?? 'click',
      origin: records[0].origin ?? '',
      contentDigest: records[0].contentDigest ?? '',
    });
    assert(dup.duplicate, 'duplicate begin after restart was not refused');
    // Independent receipt read from the fixture page (not the journal).
    const receipt = await evaluate<string>(tabId, undefined, `document.querySelector('#receipt').textContent`);
    const effectsBefore = await evaluate<string>(tabId, undefined, `document.querySelector('#effects').textContent`);
    assert(/receipt LT-OJ-1 delivered effects=1/.test(receipt), `receipt read failed: ${receipt}`);
    assert(effectsBefore === 'effects=1 unknown=1', `effects changed across restart: ${effectsBefore}`);
    const [withReceipt, withoutReceipt] = records;
    assert((await store.reconcile(withReceipt.writeId, 'delivered')) === 'verified', 'receipt reconcile failed');
    assert(
      (await store.reconcile(withoutReceipt.writeId, 'unknown')) === 'still-uncertain',
      'unknown must stay uncertain',
    );
    const effectsAfter = await evaluate<string>(tabId, undefined, `document.querySelector('#effects').textContent`);
    assert(effectsAfter === 'effects=1 unknown=1', `an action was repeated: ${effectsAfter}`);
    const final = await store.list();
    return {
      bootId: WORKER_BOOT_ID,
      receipt,
      effects: effectsAfter,
      duplicateRefused: true,
      statuses: final.map(r => r.status),
    };
  },
});

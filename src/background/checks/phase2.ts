// Phase 2 checks (BUG-01 segmented continuation, BUG-05 false-reporting
// guards), scripted fixture model in the installed panel — labelled as
// scripted proof, not live-model proof:
//
// - `panel-segments-long`: 32 navigate turns at the default 30-turn segment
//   size complete in one run via a checkpoint auto-continue (progress =
//   new pages), with the checkpoint notice in the transcript.
// - `panel-segments-stall`: identical re-reads across a segment boundary
//   stall-stop with a partial answer and a Continue bar; no extra segment.
// - `panel-claim-guard`: a false price in `done` is labelled unverified in
//   the panel, a truncated list gets the completeness caveat, and an
//   invented pincode is refused before it reaches the page.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';
import { FIXTURE_ORIGIN } from '../fixtures-config';

async function openPanel(pageUrl: string): Promise<{ pageId: number; viewId: number }> {
  const page = await chrome.tabs.create({ url: pageUrl, active: false });
  await waitForLoad(page.id!);
  const view = await chrome.tabs.create({
    url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
    active: true,
  });
  await waitForLoad(view.id!);
  await sleep(600);
  return { pageId: page.id!, viewId: view.id! };
}

async function setTurnCap(turnCap: number): Promise<void> {
  const stored = (await chrome.storage.local.get('nb.settings'))['nb.settings'] ?? {};
  await chrome.storage.local.set({ 'nb.settings': { ...stored, turnCap } });
}

defineCheck({
  name: 'panel-segments-long',
  title: 'Long task completes via segment checkpoint (scripted model, >30 turns)',
  description:
    '32 scripted navigate turns at the default 30-turn segment size finish in one run; ' +
    'the checkpoint notice shows segment progress and auto-continue.',
  async run() {
    await seedFixtureModel();
    await setTurnCap(30);
    const { pageId, viewId } = await openPanel(`${FIXTURE_ORIGIN}/lumatrail-long-task.html?n=0`);
    try {
      const replies = [
        ...Array.from({ length: 32 }, (_, i) => ({
          toolCalls: [{ name: 'navigate', input: { url: `${FIXTURE_ORIGIN}/lumatrail-long-task.html?n=${i + 1}` } }],
        })),
        {
          toolCalls: [
            {
              name: 'done',
              input: { outcome: 'success', summary: 'Long task finished. DELL 5420 Rs. 47,879 (observed).' },
            },
          ],
        },
      ];
      await scriptReplies(replies);
      await panel(pageId, 'type-send', { text: 'Work through the long list' });
      const done = await waitForText(pageId, 'Long task finished.', 60_000);
      const report = {
        checkpointNotice: done.body.includes('Checkpoint: segment 1 of 3 done'),
        autoContinue: done.body.includes('continuing automatically'),
        finished: done.body.includes('Long task finished.'),
        // 33 model turns: past the old hard 30-turn stop, in one run.
        scriptedTurns: replies.length,
        image: await chrome.tabs.captureVisibleTab((await chrome.tabs.get(viewId)).windowId, { format: 'png' }),
      };
      const failed = Object.entries(report).filter(([, v]) => v === false);
      if (failed.length) throw new Error(JSON.stringify({ ...report, image: undefined, body: done.body.slice(-1500) }));
      return report;
    } finally {
      await chrome.tabs.remove(viewId).catch(() => undefined);
      await chrome.tabs.remove(pageId).catch(() => undefined);
    }
  },
});

defineCheck({
  name: 'panel-segments-stall',
  title: 'Stalled segment stops with partial answer (scripted model)',
  description:
    'Identical re-reads make no progress in segment 2, so the run stall-stops with a ' +
    'labelled partial answer and a Continue bar instead of burning segment 3.',
  async run() {
    await seedFixtureModel();
    await setTurnCap(2);
    const { pageId, viewId } = await openPanel(`${FIXTURE_ORIGIN}/lumatrail-long-task.html?n=0`);
    try {
      await scriptReplies([
        { toolCalls: [{ name: 'read', input: {} }] },
        { toolCalls: [{ name: 'read', input: {} }] },
        { toolCalls: [{ name: 'read', input: {} }] },
        { toolCalls: [{ name: 'read', input: {} }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'partial', summary: 'Only saw the one list page.' } }] },
      ]);
      await panel(pageId, 'type-send', { text: 'Read the list until done' });
      const done = await waitForText(pageId, 'Only saw the one list page.', 60_000);
      const report = {
        stallNotice: done.body.includes('made no progress'),
        partialLabel: done.body.includes('Partial result'),
        continueBar: done.body.includes('Continue'),
        image: await chrome.tabs.captureVisibleTab((await chrome.tabs.get(viewId)).windowId, { format: 'png' }),
      };
      const failed = Object.entries(report).filter(([, v]) => v === false);
      if (failed.length) throw new Error(JSON.stringify({ ...report, image: undefined, body: done.body.slice(-1500) }));
      return report;
    } finally {
      await setTurnCap(30);
      await chrome.tabs.remove(viewId).catch(() => undefined);
      await chrome.tabs.remove(pageId).catch(() => undefined);
    }
  },
});

defineCheck({
  name: 'panel-claim-guard',
  title: 'False price labelled, truncated list caveated, invented pincode refused (scripted model)',
  description:
    'done claims a price the page never showed (₹44,999 vs Rs. 47,879) over a truncated ' +
    'list; the panel answer labels it unverified and caveats completeness. An invented ' +
    'pincode set is refused and the field stays empty.',
  async run() {
    await seedFixtureModel();
    await setTurnCap(30);
    const { pageId, viewId } = await openPanel(`${FIXTURE_ORIGIN}/lumatrail-long-task.html?n=0`);
    try {
      await scriptReplies([
        { toolCalls: [{ name: 'snapshot', input: {} }] },
        { toolCalls: [{ name: 'read', input: {} }] },
        // The ref is whatever the snapshot showed; a1 is the first ref and
        // the identity guard refuses on shape+label or unknown label alike.
        { toolCalls: [{ name: 'set', input: { target: { ref: 'a1' }, value: '400049' } }] },
        {
          toolCalls: [
            {
              name: 'done',
              input: {
                outcome: 'success',
                summary: 'Laptops:\n- DELL 5420 ₹44,999\n- Acer Aspire ₹45,990',
              },
            },
          ],
        },
      ]);
      await panel(pageId, 'type-send', { text: 'List the laptops with prices' });
      const done = await waitForText(pageId, 'Unverified', 60_000);
      const pincodeValue = await chrome.scripting
        .executeScript({
          target: { tabId: pageId },
          func: () => (document.getElementById('pincode') as HTMLInputElement | null)?.value ?? 'missing',
        })
        .then(r => r[0]?.result as string)
        .catch(() => 'unreadable');
      const report = {
        unverifiedLabel: done.body.includes('Unverified — not in any observed result') && done.body.includes('₹44,999'),
        completenessCaveat: done.body.includes('Partial coverage') || done.body.includes('this list may be incomplete'),
        pincodeNotEntered: pincodeValue === '',
        pincodeValue,
        image: await chrome.tabs.captureVisibleTab((await chrome.tabs.get(viewId)).windowId, { format: 'png' }),
      };
      const failed = Object.entries(report).filter(([, v]) => v === false);
      if (failed.length) throw new Error(JSON.stringify({ ...report, image: undefined, body: done.body.slice(-2000) }));
      return report;
    } finally {
      await chrome.tabs.remove(viewId).catch(() => undefined);
      await chrome.tabs.remove(pageId).catch(() => undefined);
    }
  },
});

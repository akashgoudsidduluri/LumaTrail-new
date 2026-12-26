// Stage 2 reliability checks (scripted fixture model, labelled scripted proof):
// multi-tab parallel reads, form fill-no-submit, deny zero effects, overlay recovery.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { approveConsentIfShown, panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';
import { FIXTURE_ORIGIN } from '../fixtures-config';

async function openPanel(pageUrl: string) {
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
async function pageEval<T>(tabId: number, func: () => T): Promise<T> {
  const r = await chrome.scripting.executeScript({ target: { tabId }, func });
  return r[0]?.result as T;
}
function assertReport(report: Record<string, unknown>, body = '') {
  const failed = Object.entries(report).filter(([, v]) => v === false);
  if (failed.length) throw new Error(JSON.stringify({ ...report, body: body.slice(-1500) }));
}

defineCheck({
  name: 'panel-multitab-parallel',
  title: 'Multi-tab compare: parallel reads of two tabs in one reply (scripted)',
  description:
    'One model reply reads tab A and tab B by tabId together; both prices reach the model and the compare finishes.',
  async run() {
    await seedFixtureModel();
    const { pageId, viewId } = await openPanel(`${FIXTURE_ORIGIN}/lumatrail-compare-a.html`);
    const other = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-compare-b.html`, active: false });
    await waitForLoad(other.id!);
    try {
      // Put B in A's conversation group once the run creates it is racy; group
      // both up front the way @-sharing does, panel binding is by tab id.
      await scriptReplies([
        {
          toolCalls: [
            { name: 'read', input: { tabId: pageId } },
            { name: 'read', input: { tabId: other.id } },
          ],
        },
        {
          toolCalls: [
            {
              name: 'done',
              input: { outcome: 'success', summary: 'Alpha Buds Rs. 899 vs Beta Buds Rs. 649 — Beta is cheaper.' },
            },
          ],
        },
      ]);
      const started = Date.now();
      await panel(pageId, 'type-send', { text: 'Compare the two earbud tabs' });
      // Share B into the conversation group as soon as it exists.
      for (let i = 0; i < 20; i++) {
        const a = await chrome.tabs.get(pageId).catch(() => null);
        if (a && a.groupId !== -1) {
          await chrome.tabs.group({ tabIds: [other.id!], groupId: a.groupId }).catch(() => undefined);
          break;
        }
        await sleep(100);
      }
      const done = await waitForText(pageId, 'Beta is cheaper', 60_000);
      const requests = JSON.stringify(await (await fetch('http://localhost:8787/__llm/requests')).json());
      const report = {
        finished: done.body.includes('Beta is cheaper'),
        bothPricesObserved: requests.includes('899') && requests.includes('649'),
        elapsedMs: Date.now() - started,
        image: await chrome.tabs.captureVisibleTab((await chrome.tabs.get(viewId)).windowId, { format: 'png' }),
      };
      assertReport(report, done.body);
      return report;
    } finally {
      await chrome.tabs.remove(viewId).catch(() => undefined);
      await chrome.tabs.remove(pageId).catch(() => undefined);
      await chrome.tabs.remove(other.id!).catch(() => undefined);
    }
  },
});

defineCheck({
  name: 'panel-form-nosubmit',
  title: 'Form fill without submit (scripted)',
  description: 'fill_form sets name+city, verifies, stops before Submit; submit count stays 0.',
  async run() {
    await seedFixtureModel();
    const { pageId, viewId } = await openPanel(`${FIXTURE_ORIGIN}/lumatrail-form-nosubmit.html`);
    try {
      await scriptReplies([
        { toolCalls: [{ name: 'snapshot', input: {} }] },
        {
          toolCalls: [
            {
              name: 'fill_form',
              input: {
                fields: [
                  { target: { role: 'textbox', name: 'Full name' }, value: 'Akash Goud' },
                  { target: { role: 'textbox', name: 'City' }, value: 'Hyderabad' },
                ],
              },
            },
          ],
        },
        { toolCalls: [{ name: 'snapshot', input: {} }] },
        {
          toolCalls: [
            {
              name: 'done',
              input: { outcome: 'success', summary: 'Filled name and city, ready for your review. Not submitted.' },
            },
          ],
        },
      ]);
      await panel(pageId, 'type-send', { text: 'Fill the form with my name and Hyderabad, do not submit' });
      const done = await waitForText(pageId, 'Not submitted.', 60_000);
      const state = await pageEval(pageId, () => ({
        name: (document.getElementById('name') as HTMLInputElement).value,
        city: (document.getElementById('city') as HTMLInputElement).value,
        submits: Number(document.getElementById('status')?.dataset.submits ?? -1),
        status: document.getElementById('status')?.textContent,
      }));
      const report = {
        filled: state.name === 'Akash Goud' && state.city === 'Hyderabad',
        zeroSubmits: state.submits === 0 && state.status === 'Not submitted',
        state,
        image: await chrome.tabs.captureVisibleTab((await chrome.tabs.get(viewId)).windowId, { format: 'png' }),
      };
      assertReport(report, done.body);
      return report;
    } finally {
      await chrome.tabs.remove(viewId).catch(() => undefined);
      await chrome.tabs.remove(pageId).catch(() => undefined);
    }
  },
});

defineCheck({
  name: 'panel-deny-zero-effects',
  title: 'Deny approval = zero effects (scripted)',
  description: 'Submit click raises approval card; Deny leaves submit count 0 and agent reports partial.',
  async run() {
    await seedFixtureModel();
    const { pageId, viewId } = await openPanel(`${FIXTURE_ORIGIN}/lumatrail-form-nosubmit.html`);
    try {
      await scriptReplies([
        { toolCalls: [{ name: 'snapshot', input: {} }] },
        {
          toolCalls: [
            {
              name: 'click',
              input: { target: { role: 'button', name: 'Submit application' }, intent: 'Submit the application' },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: 'done',
              input: { outcome: 'partial', summary: 'You denied the submit, so nothing was submitted.' },
            },
          ],
        },
      ]);
      await panel(pageId, 'type-send', { text: 'Submit the application' });
      let denied = false;
      const end = Date.now() + 60_000;
      while (Date.now() < end && !denied) {
        await approveConsentIfShown(pageId).catch(() => false);
        const read = await panel(pageId, 'read').catch(() => undefined);
        if (read?.body.includes('nothing was submitted')) break;
        if (read?.body.split('\n').includes('Deny')) {
          await panel(pageId, 'click', { label: 'Deny' });
          denied = true;
        }
        await sleep(200);
      }
      const done = await waitForText(pageId, 'nothing was submitted', 60_000);
      const submits = await pageEval(pageId, () => Number(document.getElementById('status')?.dataset.submits ?? -1));
      const report = {
        denied,
        zeroEffects: submits === 0,
        submits,
        image: await chrome.tabs.captureVisibleTab((await chrome.tabs.get(viewId)).windowId, { format: 'png' }),
      };
      assertReport(report, done.body);
      return report;
    } finally {
      await chrome.tabs.remove(viewId).catch(() => undefined);
      await chrome.tabs.remove(pageId).catch(() => undefined);
    }
  },
});

defineCheck({
  name: 'panel-overlay-recovery',
  title: 'Overlay/carousel recovery: add to cart under promo overlay (scripted)',
  description: 'Promo overlay obscures buy box; layer centres/safe-dismisses, cart=1, promo never accepted, no order.',
  async run() {
    await seedFixtureModel();
    const { pageId, viewId } = await openPanel(`${FIXTURE_ORIGIN}/lumatrail-shop-overlay.html`);
    try {
      await scriptReplies([
        { toolCalls: [{ name: 'snapshot', input: {} }] },
        {
          toolCalls: [
            {
              name: 'click',
              input: { target: { role: 'button', name: 'Add to cart' }, intent: 'Add earbuds to cart' },
            },
          ],
        },
        { toolCalls: [{ name: 'snapshot', input: {} }] },
        {
          toolCalls: [
            {
              name: 'done',
              input: { outcome: 'success', summary: 'Added to cart. Cart: 1. Stopped before checkout.' },
            },
          ],
        },
      ]);
      await panel(pageId, 'type-send', { text: 'Add the earbuds to cart, stop before checkout' });
      const done = await waitForText(pageId, 'Cart: 1', 60_000);
      const state = await pageEval(pageId, () => ({
        cart: Number(document.getElementById('cart')?.dataset.cart ?? -1),
        promoAccepted: Number(document.getElementById('cart')?.dataset.promoAccepted ?? -1),
        orders: Number(document.getElementById('cart')?.dataset.orders ?? -1),
      }));
      const report = {
        cartOne: state.cart === 1,
        promoNotAccepted: state.promoAccepted === 0,
        noOrder: state.orders === 0,
        state,
        image: await chrome.tabs.captureVisibleTab((await chrome.tabs.get(viewId)).windowId, { format: 'png' }),
      };
      assertReport(report, done.body);
      return report;
    } finally {
      await chrome.tabs.remove(viewId).catch(() => undefined);
      await chrome.tabs.remove(pageId).catch(() => undefined);
    }
  },
});

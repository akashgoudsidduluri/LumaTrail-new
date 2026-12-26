// Screenshot capture for showing LumaTrail actually running: the agent mid-task on the kit controls page
// (page state + glowing border, then the panel with live steps), the completed run with steps expanded,
// history, the Ask-mode approval card before/after, the model picker with recipient origin, the privacy
// disclosure in Settings, and the welcome page. Scripted fixture model + local fixture pages only.
// Returns named PNG data URLs; fixtures/autorun.mjs extracts them next to the results JSON.
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { approveConsentIfShown, panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';

interface Shot {
  name: string;
  image: string;
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  let last = await read();
  while (!ok(last) && Date.now() < end) {
    await sleep(200);
    last = await read();
  }
  if (!ok(last)) throw new Error(`${what}: ${JSON.stringify(last).slice(0, 600)}`);
  return last;
}

defineCheck({
  name: 'capture-shots',
  title: 'Capture running screenshots',
  description: 'Drives real runs against fixture pages and captures named PNGs at each stage.',
  async run() {
    await seedFixtureModel();
    const shots: Shot[] = [];
    const notes: Record<string, unknown> = {};
    const capture = async (name: string, windowId: number) => {
      shots.push({ name, image: await chrome.tabs.captureVisibleTab(windowId, { format: 'png' }) });
    };

    // 1. Agent mid-task on the kit controls page.
    const page = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-controls.html`, active: false });
    await waitForLoad(page.id!);
    const view = await chrome.tabs.create({
      url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
      active: true,
    });
    await waitForLoad(view.id!);
    await sleep(700);
    const id = page.id!;
    await scriptReplies([
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      {
        toolCalls: [{ name: 'set', input: { target: { role: 'searchbox', name: 'Search products' }, value: 'lamp' } }],
      },
      {
        toolCalls: [{ name: 'set', input: { target: { role: 'slider', name: 'Maximum price' }, value: '65' } }],
      },
      { toolCalls: [{ name: 'click', input: { target: { role: 'slider', name: 'Rating' } } }] },
      {
        toolCalls: [{ name: 'press', input: { target: { role: 'slider', name: 'Rating' }, keys: 'ArrowRight' } }],
      },
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      {
        toolCalls: [
          {
            name: 'done',
            input: {
              outcome: 'success',
              summary:
                'Done. Searched products for "lamp" (support search untouched) — **Found desk lamp**. ' +
                'Maximum price set to **65**, rating raised to **4**. Verified by re-reading the page.',
            },
          },
        ],
        delayMs: 9000,
      },
    ]);
    await panel(id, 'type-send', {
      text: 'Search products for lamp, set maximum price to 65 and rating to 4. Do not touch support search.',
    });
    const pageState = async () => {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: id },
        func: () => ({
          support: (document.querySelector('#support') as HTMLInputElement).value,
          products: (document.querySelector('#products') as HTMLInputElement).value,
          results: document.querySelector('#results')?.textContent,
          shown: document.querySelector('#shown')?.textContent,
          rating: document.querySelector('#rating')?.getAttribute('aria-valuenow'),
          border: !!document.querySelector('[data-lumatrail-border]'),
        }),
      });
      return r?.result as Record<string, unknown>;
    };
    // Answer any Ask-mode card that appears for these writes, then wait for the verified end state.
    const state = await until(
      async () => {
        await approveConsentIfShown(id).catch(() => false);
        const read = await panel(id, 'read');
        if (read.buttons?.includes('Allow') && /this\?/.test(read.body)) {
          await panel(id, 'click', { label: 'Allow' });
          notes.controlsApprovalClicked = true;
        }
        return pageState();
      },
      s => s.products === 'lamp' && s.results === 'Found desk lamp' && s.shown === '65' && s.rating === '4',
      'controls end state',
    );
    notes.controlsState = state;
    // Page in front while the run is still working: state + glowing border.
    await chrome.tabs.update(id, { active: true });
    await sleep(500);
    await capture('01-agent-running-page', view.windowId);
    // Panel in front, still working: expand the live activity row, then shoot.
    await chrome.tabs.update(view.id!, { active: true });
    await sleep(400);
    const thinking = (await panel(id, 'read')).transcript.split('\n').find(l => /^Thinking/.test(l.trim()));
    if (thinking) {
      await panel(id, 'click', { label: thinking.trim() }).catch(() => undefined);
      await sleep(400);
    }
    notes.thinkingLabel = thinking?.trim();
    await capture('02-agent-running-panel', view.windowId);
    await waitForText(id, 'Found desk lamp', 20_000);
    await until(
      async () => (await panel(id, 'read')).status,
      s => s === 'Done',
      'controls run done',
    );
    // Activity was expanded while running and stays expanded at completion;
    // clicking "Worked for" would collapse it.
    const steps = (await panel(id, 'read')).transcript.split('\n').find(l => /^Worked for /.test(l.trim()));
    notes.stepsLabel = steps?.trim();
    await sleep(300);
    await capture('03-run-completed-steps', view.windowId);

    // 2. Model picker with recipient origin (zoomed out so the label fits).
    await chrome.tabs.setZoom(view.id!, 0.6);
    await sleep(300);
    await panel(id, 'select', { label: 'Model', value: 'open' });
    await sleep(500);
    notes.pickerBody = (await panel(id, 'read')).body.split('\n').filter(l => /sends to|fixture/i.test(l));
    await capture('05-model-picker-recipient', view.windowId);
    await panel(id, 'select', { label: 'Model', value: 'fixture:fixture-model' }).catch(() => undefined);
    await chrome.tabs.setZoom(view.id!, 1);
    await sleep(300);

    // 3. History with the completed run.
    await panel(id, 'click', { label: 'History' });
    await until(
      async () => (await panel(id, 'read')).dialog,
      d => d.length > 0,
      'history dialog',
    );
    await sleep(400);
    await capture('04-history', view.windowId);
    await chrome.tabs.remove(view.id!).catch(() => undefined);
    await chrome.tabs.remove(id).catch(() => undefined);

    // 4. Approval card (Ask mode) before/after on a write.
    await scriptReplies([
      {
        toolCalls: [
          { name: 'click', input: { target: { role: 'button', name: 'Send' }, intent: 'Send the reply to Dana' } },
        ],
      },
      { toolCalls: [{ name: 'snapshot', input: {} }] },
      {
        toolCalls: [
          { name: 'done', input: { outcome: 'success', summary: 'The reply was sent, with your approval.' } },
        ],
      },
    ]);
    const writePage = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/g-writes.html`, active: false });
    await waitForLoad(writePage.id!);
    const writeView = await chrome.tabs.create({
      url: chrome.runtime.getURL(`/sidepanel.html#tab=${writePage.id}`),
      active: true,
    });
    await waitForLoad(writeView.id!);
    await sleep(700);
    await panel(writePage.id!, 'type-send', { text: 'Send the reply to Dana' });
    await until(
      async () => {
        await approveConsentIfShown(writePage.id!).catch(() => false);
        return (await panel(writePage.id!, 'read')).body;
      },
      b => b.includes('Send this?'),
      'approval card',
    );
    await sleep(300);
    await capture('06-approval-card', writeView.windowId);
    await panel(writePage.id!, 'click', { label: 'Allow' });
    await waitForText(writePage.id!, 'The reply was sent, with your approval.', 20_000);
    await sleep(400);
    await capture('07-after-approval', writeView.windowId);
    await chrome.tabs.remove(writeView.id!).catch(() => undefined);
    await chrome.tabs.remove(writePage.id!).catch(() => undefined);

    // 5. Settings → Data: privacy + storage disclosure.
    const opts = await chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#data'), active: true });
    await waitForLoad(opts.id!);
    await sleep(900);
    await capture('08-settings-privacy', opts.windowId);
    await chrome.tabs.remove(opts.id!).catch(() => undefined);

    // 6. Settings → Providers: configured model + destination.
    const providers = await chrome.tabs.create({
      url: chrome.runtime.getURL('/options.html#providers'),
      active: true,
    });
    await waitForLoad(providers.id!);
    await sleep(900);
    await capture('09-settings-providers', providers.windowId);
    await chrome.tabs.remove(providers.id!).catch(() => undefined);

    // 7. Welcome (first-run) page.
    const welcome = await chrome.tabs.create({ url: chrome.runtime.getURL('/welcome.html'), active: true });
    await waitForLoad(welcome.id!);
    await sleep(900);
    await capture('10-welcome', welcome.windowId);
    await chrome.tabs.remove(welcome.id!).catch(() => undefined);

    // 8. Account card (no server configured: honest self-hosted setup)
    // and a seeded watch notice in the panel. Seeded storage only.
    const prior = await chrome.storage.local.get([
      'lt.sync.v1',
      'lumatrail-account-card-dismissed',
      'lt.watchNotices.v1',
    ]);
    await chrome.storage.local.remove(['lt.sync.v1', 'lumatrail-account-card-dismissed']);
    await chrome.storage.local.set({
      'lt.watchNotices.v1': [
        {
          id: 'shot-notice-1',
          watchId: 'shot-watch-1',
          watchName: 'Desk lamp price',
          kind: 'triggered',
          title: 'Watch triggered: Desk lamp price',
          detail: 'Price ₹5,499 is below ₹6,000.',
          url: `${FIXTURE_ORIGIN}/lumatrail-controls.html`,
          at: Date.now(),
          read: false,
        },
      ],
    });
    const account = await chrome.tabs.create({ url: chrome.runtime.getURL('/sidepanel.html'), active: true });
    await waitForLoad(account.id!);
    await sleep(1200);
    await capture('11-account-and-watch-notices', account.windowId);
    await chrome.tabs.remove(account.id!).catch(() => undefined);
    await chrome.storage.local.remove(['lt.watchNotices.v1']);
    if (Object.keys(prior).length) await chrome.storage.local.set(prior);

    return { notes, shots };
  },
});

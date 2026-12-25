// Adaptive rerun proof: same goal, controls reordered AND relabelled between runs.
// Scripted provider (not a live model): its tool targets are built from the live snapshot's
// accessible names each run, so neither position, old labels, refs nor selectors are hard-coded.
// The synonym patterns that tell the product field from the support field are check-authored and
// disclosed in the report. End state is verified independently from the DOM.
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { layer } from '../layer';
import { defineCheck } from './registry';
import { assert, evaluate, sleep, waitForLoad } from './helpers';
import { panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';

const GOAL = 'Search products for lamp and set the maximum price to 65. Do not touch the support search.';

function namesIn(snapshot: string | undefined, role: string): string[] {
  return (snapshot ?? '')
    .split('\n')
    .map(l => new RegExp(`${role} "([^"]+)"`).exec(l)?.[1])
    .filter((n): n is string => !!n);
}

defineCheck({
  name: 'adaptive-rerun',
  title: 'Adaptive rerun: same goal after reorder + relabel',
  description:
    'Run 1 (?v=1): support first, "Support search"/"Search products"/"Maximum price". Run 2 (?v=2): order ' +
    'reversed and labels "Help search"/"Find items"/"Price ceiling". Same goal text; scripted tool targets ' +
    'derived from each live snapshot; product field = lamp, support untouched, slider read back as 65.',
  async run() {
    await seedFixtureModel();
    const { controller } = await layer();
    const session = controller.createSession({ capabilities: ['human'] });
    const page = await chrome.tabs.create({
      url: `${FIXTURE_ORIGIN}/lumatrail-adaptive-rerun.html?v=1`,
      active: false,
    });
    const tabs = [page.id!];
    try {
      await waitForLoad(page.id!);
      const view = await chrome.tabs.create({
        url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
        active: true,
      });
      tabs.push(view.id!);
      await waitForLoad(view.id!);
      await sleep(600);
      const report: Record<string, unknown> = { goal: GOAL, provider: 'scripted, targets from live snapshot' };

      for (const v of ['1', '2'] as const) {
        if (v === '2') {
          await chrome.tabs.update(page.id!, { url: `${FIXTURE_ORIGIN}/lumatrail-adaptive-rerun.html?v=2` });
          await waitForLoad(page.id!);
          await sleep(400);
        }
        // Live evidence first: read the actual accessible names in DOM order.
        session.shareTab(page.id!);
        const snap = await session.call('snapshot', { tabId: page.id });
        assert(snap.ok, `snapshot v${v} failed: ${snap.text}`);
        const searchboxes = namesIn(snap.page?.snapshot, 'searchbox');
        const sliders = namesIn(snap.page?.snapshot, 'slider');
        const product = searchboxes.find(n => /product|find items/i.test(n));
        const support = searchboxes.find(n => /support|help/i.test(n));
        const slider = sliders.find(n => /price/i.test(n));
        assert(product && support && slider, `v${v} controls not identified: ${searchboxes} / ${sliders}`);
        await session.unshareTab(page.id!).catch(() => undefined);

        const started = Date.now();
        await scriptReplies([
          { toolCalls: [{ name: 'set', input: { target: { role: 'searchbox', name: product }, value: 'lamp' } }] },
          { toolCalls: [{ name: 'set', input: { target: { role: 'slider', name: slider }, value: '65' } }] },
          { text: `Done run ${v}.` },
        ]);
        await panel(page.id!, 'type-send', { text: GOAL });
        await waitForText(page.id!, `Done run ${v}.`);
        const state = await evaluate<{ support: string; products: string; price: string; shown: string }>(
          page.id!,
          undefined,
          `({support: document.querySelector('#support').value,
             products: document.querySelector('#products').value,
             price: document.querySelector('#price').value,
             shown: document.querySelector('#shown').textContent})`,
        );
        assert(state.products === 'lamp', `v${v} product field: ${JSON.stringify(state)}`);
        assert(state.support === '', `v${v} support field touched: ${JSON.stringify(state)}`);
        assert(state.price === '65' && /65/.test(state.shown), `v${v} slider read-back: ${JSON.stringify(state)}`);
        report[`run${v}`] = {
          searchboxOrder: searchboxes,
          chosen: { product, support, slider },
          state,
          durationMs: Date.now() - started,
        };
      }
      report.image = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
      return report;
    } finally {
      for (const tabId of tabs) await chrome.tabs.remove(tabId).catch(() => undefined);
    }
  },
});

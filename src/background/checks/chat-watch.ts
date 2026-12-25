// Chat-first watch (scripted fixture model, labelled): user says
// "watch this price below 6000" in chat, model calls create_watch with
// no url (current tab), confirm card in panel, approve creates it;
// list/pause/delete also via chat tools. No settings form involved.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { approveConsentIfShown, panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { listWatches } from '@src/store/watches';

async function untilBody(tabId: number, needle: string, what: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    await approveConsentIfShown(tabId).catch(() => false);
    const body = (await panel(tabId, 'read')).body;
    if (body.includes(needle)) return body;
    await sleep(150);
  }
  throw new Error(`${what}: ${(await panel(tabId, 'read')).body.slice(0, 1000)}`);
}

defineCheck({
  name: 'chat-watch',
  title: 'Chat watch: create/list/pause/delete from chat with confirm card (scripted)',
  description:
    'Natural-language watch request creates a bounded watch on the current tab after the panel confirm card; list, pause and delete run as chat tools.',
  async run() {
    await seedFixtureModel();
    await chrome.storage.local.set({ 'lt.watches.v1': [], 'lt.rememberedConsent.v1': [] });
    const page = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-compare-a.html`, active: false });
    await waitForLoad(page.id!);
    const view = await chrome.tabs.create({
      url: chrome.runtime.getURL(`/sidepanel.html#tab=${page.id}`),
      active: true,
    });
    await waitForLoad(view.id!);
    await sleep(600);
    const id = page.id!; // panel protocol is addressed by the page tab (stage2 pattern)
    const report: Record<string, unknown> = {};
    try {
      await scriptReplies([
        { toolCalls: [{ name: 'watch', input: { action: 'create', conditionKind: 'price-below', threshold: 6000 } }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Watching this price below 6000.' } }] },
      ]);
      await panel(id, 'type-send', { text: 'watch this price below 6000' });
      const card = await untilBody(id, 'Create this watch?', 'watch confirm card');
      report.confirmCard = card.includes('Create watch') && card.includes('below 6000');
      report.image = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
      await panel(id, 'click', { label: 'Create watch' });
      await waitForText(id, 'Watching this price below 6000', 30_000);
      const watches = await listWatches();
      report.createdOnCurrentTab =
        watches.length === 1 && watches[0].url.includes('lumatrail-compare-a.html') && watches[0].state === 'active';
      report.boundsDefault = watches[0]?.intervalMinutes === 60 && watches[0]?.maxRuns === 100;

      await scriptReplies([
        { toolCalls: [{ name: 'watch', input: { action: 'list' } }] },
        { toolCalls: [{ name: 'watch', input: { action: 'pause', idOrName: watches[0].id } }] },
        { toolCalls: [{ name: 'watch', input: { action: 'delete', idOrName: watches[0].id } }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Watch paused then deleted.' } }] },
      ]);
      await panel(id, 'type-send', { text: 'pause then delete that watch' });
      await waitForText(id, 'Watch paused then deleted', 30_000);
      report.deletedViaChat = (await listWatches()).length === 0;

      const ok = Object.entries(report).every(([k, v]) => k === 'image' || v === true);
      if (!ok) throw new Error(`chat-watch failed: ${JSON.stringify({ ...report, image: undefined })}`);
      return report;
    } finally {
      await chrome.tabs.remove(id).catch(() => undefined);
      await chrome.tabs.remove(page.id!).catch(() => undefined);
    }
  },
});

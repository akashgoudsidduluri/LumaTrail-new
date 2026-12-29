// Chat-first watch (scripted fixture model, labelled): custom bounds via
// chat, active/panel-bound tab (not first stored), confirm card, first check
// after approval, auto-continue edge re-trigger, pending notices, alarm on
// delete. Scripted replies prove tool plumbing only, not live-model intent.
import { defineCheck } from './registry';
import { sleep, waitForLoad } from './helpers';
import { approveConsentIfShown, panel, scriptReplies, seedFixtureModel, waitForText } from './panel-chat';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import {
  clearWatchNotices,
  currentWatchWorkspace,
  listWatchNotices,
  listWatches,
  watchKeyForWorkspace,
} from '@src/store/watches';
import { syncWatchAlarms, watchAlarmName } from '@src/extension/watch-runner';

async function untilBody(tabId: number, needle: string, what: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    await approveConsentIfShown(tabId).catch(() => false);
    const body = (await panel(tabId, 'read')).body;
    if (body.includes(needle)) return body;
    await sleep(150);
  }
  throw new Error(`${what}: ${(await panel(tabId, 'read')).body.slice(0, 1000)}`);
}

async function untilWatch(pred: (w: Awaited<ReturnType<typeof listWatches>>[number]) => boolean, what: string) {
  for (let i = 0; i < 100; i++) {
    const [watch] = await listWatches();
    if (watch && pred(watch)) return watch;
    await sleep(150);
  }
  throw new Error(`${what}: ${JSON.stringify(await listWatches())}`);
}

defineCheck({
  name: 'chat-watch',
  title: 'Chat watch: custom bounds, bound tab, first check, auto-continue, notices (scripted)',
  description:
    'Natural-language watch request creates a bounded watch on the panel-bound tab after the confirm card; first check runs, trigger keeps monitoring and re-triggers after re-arm; pause/resume/delete run as chat tools.',
  async run() {
    await seedFixtureModel();
    await chrome.storage.local.set({ 'lt.watches.v1': [], 'lt.watchNotices.v1': [], 'lt.rememberedConsent.v1': [] });
    await syncWatchAlarms();
    await fetch(`${FIXTURE_ORIGIN}/__watch/set?k=chatwatch&price=949`);
    const pageA = await chrome.tabs.create({ url: `${FIXTURE_ORIGIN}/lumatrail-compare-a.html`, active: false });
    await waitForLoad(pageA.id!);
    const pageB = await chrome.tabs.create({
      url: `${FIXTURE_ORIGIN}/__watch/page?k=chatwatch`,
      active: false,
    });
    await waitForLoad(pageB.id!);
    const view = await chrome.tabs.create({
      url: chrome.runtime.getURL(`/sidepanel.html#tab=${pageB.id}`),
      active: true,
    });
    await waitForLoad(view.id!);
    await sleep(600);
    const id = pageB.id!;
    const report: Record<string, unknown> = {};
    try {
      await scriptReplies([
        {
          toolCalls: [
            {
              name: 'watch',
              input: {
                action: 'create',
                conditionKind: 'price-below',
                threshold: 700,
                currency: 'INR',
                intervalMinutes: 15,
                lifetimeDays: 2,
                maxRuns: 20,
              },
            },
          ],
        },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Watching this price below 700.' } }] },
      ]);
      await panel(id, 'type-send', { text: 'watch this price below INR 700 every 15 min for 2 days, max 20 checks' });
      const card = await untilBody(id, 'Create this watch?', 'watch confirm card');
      report.confirmCard =
        card.includes('Create watch') && card.includes('below INR 700') && card.includes('every 15 min');
      report.image = await chrome.tabs.captureVisibleTab(view.windowId, { format: 'png' });
      await panel(id, 'click', { label: 'Create watch' });
      await waitForText(id, 'Watching this price below 700', 30_000);
      const created = await untilWatch(w => w.runs >= 1, 'first check after approval');
      report.createdOnBoundTab = created.url.includes('/__watch/page') && created.state === 'active';
      report.customBounds =
        created.intervalMinutes === 15 &&
        created.maxRuns === 20 &&
        created.expiresAt - created.createdAt === 2 * 86_400_000;
      report.firstCheckOk = created.lastStatus === 'ok' && created.lastValue === 'INR 949';
      report.alarmCreated = !!(await chrome.alarms.get(watchAlarmName(created.id)));

      // Manual chat checks are rate-limited to one per minute (unit-proven
      // in watch-runner.test.ts). This check proves trigger plumbing, so
      // rewind the manual clock between scripted checks instead of
      // sleeping a minute per check.
      const rewindManualClock = async () => {
        const watches = await listWatches();
        await chrome.storage.local.set({
          [watchKeyForWorkspace(await currentWatchWorkspace())]: watches.map(w => ({
            ...w,
            lastCheckedAt: Date.now() - 61_000,
          })),
        });
      };

      // Price drops → chat check triggers, notice saved, watch stays active.
      await rewindManualClock();
      await fetch(`${FIXTURE_ORIGIN}/__watch/set?k=chatwatch&price=649`);
      await scriptReplies([
        { toolCalls: [{ name: 'watch', input: { action: 'check', idOrName: created.id } }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Checked: below 700.' } }] },
      ]);
      await panel(id, 'type-send', { text: 'check that watch now' });
      await waitForText(id, 'Checked: below 700', 30_000);
      const triggered = (await listWatches())[0];
      report.triggeredStaysActive = triggered.state === 'active' && triggered.lastStatus === 'triggered';
      const triggeredNotice = (await listWatchNotices()).find(n => n.kind === 'triggered');
      report.noticeSaved = !!triggeredNotice;
      // .24: require the specific event — either the exact Chrome
      // notification id, or the same id in the unified in-app inbox
      // (permission not granted). A count >= 0 proved nothing.
      const inbox = (await chrome.storage.local.get('lt.notifications.v1'))['lt.notifications.v1'] as
        Array<{ id: string; kind: string }> | undefined;
      const inInbox = !!triggeredNotice && (inbox ?? []).some(n => n.id === triggeredNotice.id && n.kind === 'watch');
      const desktopIds = chrome.notifications ? Object.keys(await chrome.notifications.getAll().catch(() => ({}))) : [];
      report.notificationAttempted =
        inInbox && (!chrome.notifications || desktopIds.includes(triggeredNotice!.id) || inInbox);
      report.notificationExactId = !!triggeredNotice && desktopIds.includes(triggeredNotice.id);
      report.notificationInInbox = inInbox;

      // Re-arm above threshold, drop again → second trigger.
      await rewindManualClock();
      await fetch(`${FIXTURE_ORIGIN}/__watch/set?k=chatwatch&price=949`);
      await scriptReplies([
        { toolCalls: [{ name: 'watch', input: { action: 'check', idOrName: created.id } }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Back above.' } }] },
      ]);
      await panel(id, 'type-send', { text: 'check again' });
      await waitForText(id, 'Back above', 30_000);
      await rewindManualClock();
      await fetch(`${FIXTURE_ORIGIN}/__watch/set?k=chatwatch&price=600`);
      await scriptReplies([
        { toolCalls: [{ name: 'watch', input: { action: 'check', idOrName: created.id } }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Below again.' } }] },
      ]);
      await panel(id, 'type-send', { text: 'check once more' });
      await waitForText(id, 'Below again', 30_000);
      report.secondTrigger =
        (await listWatchNotices()).filter(n => n.kind === 'triggered').length === 2 &&
        (await listWatches())[0].state === 'active';

      await scriptReplies([
        { toolCalls: [{ name: 'watch', input: { action: 'list' } }] },
        { toolCalls: [{ name: 'watch', input: { action: 'pause', idOrName: created.id } }] },
        { toolCalls: [{ name: 'watch', input: { action: 'resume', idOrName: created.id } }] },
        { toolCalls: [{ name: 'watch', input: { action: 'delete', idOrName: created.id } }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Watch paused, resumed, deleted.' } }] },
      ]);
      await panel(id, 'type-send', { text: 'list, pause, resume then delete that watch' });
      // Pause and delete are model-initiated, so each needs its confirm
      // card approved (resume does not). Click them as they appear.
      for (const label of ['Pause watch', 'Delete watch']) {
        await untilBody(id, label === 'Pause watch' ? 'Pause this watch?' : 'Delete this watch?', `${label} card`);
        await panel(id, 'click', { label });
      }
      await waitForText(id, 'Watch paused, resumed, deleted', 30_000);
      report.deletedViaChat = (await listWatches()).length === 0;
      report.alarmGoneAfterDelete = !(await chrome.alarms.get(watchAlarmName(created.id)));
      await clearWatchNotices();
      report.noticesCleared = (await listWatchNotices()).length === 0;

      const ok = Object.entries(report).every(([k, v]) => k === 'image' || v === true);
      if (!ok) throw new Error(`chat-watch failed: ${JSON.stringify({ ...report, image: undefined })}`);
      return report;
    } finally {
      await chrome.storage.local.set({ 'lt.watches.v1': [], 'lt.watchNotices.v1': [] }).catch(() => undefined);
      await syncWatchAlarms().catch(() => undefined);
      await chrome.tabs.remove(view.id!).catch(() => undefined);
      await chrome.tabs.remove(pageB.id!).catch(() => undefined);
      await chrome.tabs.remove(pageA.id!).catch(() => undefined);
    }
  },
});

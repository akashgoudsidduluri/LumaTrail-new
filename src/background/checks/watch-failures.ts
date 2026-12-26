// Watch failure/baseline check (fixture): snapshot baselines refresh,
// blocked auto-pause + resume, empty-SPA uncertain (no false text-lacks),
// opaque (login) redirect refused outright and never followed, orphan
// alarm cleanup. No model involved.
import { defineCheck } from './registry';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { newWatch, validateWatchInput } from '@src/lumatrail/watch';
import type { WatchInput } from '@src/lumatrail/watch';
import { clearWatchNotices, eraseAllWatches, listWatchNotices, listWatches, upsertWatch } from '@src/store/watches';
import { runWatchCheck, syncWatchAlarms, watchAlarmName } from '@src/extension/watch-runner';

function recipe(id: string, over: Partial<WatchInput>) {
  const valid = validateWatchInput({
    name: id,
    url: `${FIXTURE_ORIGIN}/__watch/page?k=failures`,
    condition: { kind: 'text-changes' },
    intervalMinutes: 15,
    lifetimeDays: 1,
    maxRuns: 20,
    ...over,
  });
  if (!valid.ok) throw new Error(valid.error);
  return newWatch(valid.input, Date.now(), id);
}

defineCheck({
  name: 'watch-failures',
  title: 'Watch baselines, blocked auto-pause, absence safety, orphan alarms (fixture)',
  description:
    'text-changes/new-item baselines trigger and refresh; 403 blocks then auto-pauses; empty and login pages never false-trigger; delete clears alarms/notices.',
  async run() {
    const report: Record<string, boolean> = {};
    await eraseAllWatches();
    await clearWatchNotices();
    await syncWatchAlarms();
    try {
      // Snapshot baselines: first ok, mutation triggers, refresh, again.
      await fetch(`${FIXTURE_ORIGIN}/__watch/set?k=failures&price=949&text=Operational&items=Alpha`);
      await upsertWatch(recipe('wf-changes', {}));
      report.baselineFirstOk = (await runWatchCheck('wf-changes'))?.lastStatus === 'ok';
      await fetch(`${FIXTURE_ORIGIN}/__watch/set?k=failures&text=Maintenance`);
      report.changeTriggers = (await runWatchCheck('wf-changes'))?.lastStatus === 'triggered';
      report.baselineRefreshed = (await runWatchCheck('wf-changes'))?.lastStatus === 'ok';
      await upsertWatch(recipe('wf-items', { condition: { kind: 'new-item' }, selector: '.jobs' }));
      report.listBaselineOk = (await runWatchCheck('wf-items'))?.lastStatus === 'ok';
      await fetch(`${FIXTURE_ORIGIN}/__watch/set?k=failures&items=Alpha,Beta`);
      const items = await runWatchCheck('wf-items');
      report.newItemTriggers = items?.lastStatus === 'triggered' && items.history.at(-1)!.detail.includes('Beta');

      // Blocked: first alert, second auto-pauses with reason, resume works.
      await upsertWatch(
        recipe('wf-blocked', {
          url: `${FIXTURE_ORIGIN}/__watch/status?code=403`,
          condition: { kind: 'text-contains', text: 'Operational' },
        }),
      );
      report.blockedFirst = (await runWatchCheck('wf-blocked'))?.lastStatus === 'blocked';
      const paused = await runWatchCheck('wf-blocked');
      report.blockedAutoPause = paused?.state === 'paused' && paused.pauseReason === 'blocked';
      report.blockedAlarmCleared = !(await chrome.alarms.get(watchAlarmName('wf-blocked')));
      await upsertWatch({
        ...paused!,
        state: 'active',
        pauseReason: undefined,
        consecutiveFailures: 0,
        consecutiveBlocked: 0,
        url: `${FIXTURE_ORIGIN}/__watch/page?k=failures`,
        source: { kind: 'page', url: `${FIXTURE_ORIGIN}/__watch/page?k=failures`, render: 'static' },
        nextRunAt: Date.now(),
      });
      report.resumeWorks = (await runWatchCheck('wf-blocked'))?.state === 'active';

      // Absence safety: empty SPA uncertain + alert at 2, never triggered.
      await upsertWatch(
        recipe('wf-empty', {
          url: `${FIXTURE_ORIGIN}/__watch/empty`,
          condition: { kind: 'text-lacks', text: 'Operational' },
        }),
      );
      report.emptyUncertain = (await runWatchCheck('wf-empty'))?.lastStatus === 'uncertain';
      await runWatchCheck('wf-empty');
      report.emptyAlertAtTwo = (await listWatchNotices()).some(n => n.watchId === 'wf-empty' && n.kind === 'uncertain');
      report.emptyNeverTriggered = !(await listWatches())
        .find(w => w.id === 'wf-empty')!
        .history.some(h => h.status === 'triggered');

      // Login redirect: Chrome hides the destination (opaque redirect),
      // so it is refused outright and never followed — blocked, not a
      // text-lacks trigger, and the login page is never read as absence.
      await upsertWatch(
        recipe('wf-login', {
          url: `${FIXTURE_ORIGIN}/__watch/login-redirect`,
          condition: { kind: 'text-lacks', text: 'Operational' },
        }),
      );
      const login = await runWatchCheck('wf-login');
      report.loginBlocked = login?.lastStatus === 'blocked';
      report.opaqueRedirectRefused =
        login?.history.at(-1)?.detail.includes('hid the redirect destination') === true &&
        login?.history.at(-1)?.detail.includes('not followed') === true;

      // Orphan alarm cleanup on sync after erase.
      await chrome.alarms.create('lt-watch-ghost', { when: Date.now() + 60_000 });
      await eraseAllWatches();
      await syncWatchAlarms();
      report.orphanAlarmCleared = !(await chrome.alarms.get('lt-watch-ghost'));
      report.allAlarmsCleared = (await chrome.alarms.getAll()).every(a => !a.name.startsWith('lt-watch-'));
      await clearWatchNotices();
      report.noticesCleared = (await listWatchNotices()).length === 0;

      const failed = Object.entries(report).filter(([, v]) => !v);
      if (failed.length) throw new Error(`watch-failures failed: ${JSON.stringify(report)}`);
      return report;
    } finally {
      await eraseAllWatches().catch(() => undefined);
      await clearWatchNotices().catch(() => undefined);
      await syncWatchAlarms().catch(() => undefined);
    }
  },
});

// Stage 5 check (fixture, on-device proof): bounded watch price
// no-trigger -> trigger, pause, expiry, alarm sync/restart persistence,
// history. Fixture page only; no model, no writes.
import { defineCheck } from './registry';
import { FIXTURE_ORIGIN } from '../fixtures-config';
import { newWatch, validateWatchInput } from '@src/lumatrail/watch';
import { clearWatchNotices, eraseAllWatches, listWatches, upsertWatch } from '@src/store/watches';
import { runWatchCheck, syncWatchAlarms, watchAlarmName } from '@src/extension/watch-runner';

defineCheck({
  name: 'stage5-watches',
  title: 'Stage 5: bounded watches scheduling/monitoring (fixture)',
  description: 'Price no-trigger/trigger, pause, expiry, alarms, restart sync, history.',
  async run() {
    const report: Record<string, boolean> = {};
    await eraseAllWatches();
    await clearWatchNotices();
    const input = {
      name: 'Fixture earbuds',
      url: `${FIXTURE_ORIGIN}/__watch/price?p=949`,
      condition: { kind: 'price-below' as const, threshold: 700, currency: 'INR' },
      intervalMinutes: 15,
      lifetimeDays: 1,
      maxRuns: 10,
    };
    const valid = validateWatchInput(input);
    report.validRecipe = valid.ok;
    report.unboundedRefused = !validateWatchInput({ ...input, intervalMinutes: 1 }).ok;
    if (!valid.ok) throw new Error(JSON.stringify(report));
    // Alarm assertion (.30.1 P1-4): a watch due *now* gets a one-shot alarm
    // at now, which Chrome may fire and clear before it is read back — the
    // old check raced delivery and failed red. Schedule the first check in
    // the future and assert that future alarm; the due check itself is
    // exercised directly below (runWatchCheck), separately from delivery.
    const watch = { ...newWatch(valid.input, Date.now(), 'stage5-watch'), nextRunAt: Date.now() + 10 * 60_000 };
    await upsertWatch(watch);
    await syncWatchAlarms();
    const alarm = await chrome.alarms.get(watchAlarmName(watch.id));
    report.alarmCreated = !!alarm;
    report.alarmScheduledFuture =
      !!alarm && alarm.scheduledTime > Date.now() && Math.abs(alarm.scheduledTime - watch.nextRunAt) < 60_000;

    const noTrigger = await runWatchCheck(watch.id);
    report.dueCheckRuns = noTrigger?.runs === 1;
    report.noTriggerAt949 =
      noTrigger?.state === 'active' && noTrigger.lastStatus === 'ok' && noTrigger.lastValue === 'INR 949';

    // Price drops: same recipe, fixture now serves 649.
    await upsertWatch({
      ...watch,
      url: `${FIXTURE_ORIGIN}/__watch/price?p=649`,
      source: { kind: 'page', url: `${FIXTURE_ORIGIN}/__watch/price?p=649`, render: 'static' },
      runs: noTrigger?.runs ?? 1,
      history: noTrigger?.history ?? [],
    });
    const triggered = await runWatchCheck(watch.id);
    report.triggeredAt649 = triggered?.state === 'active' && triggered.lastStatus === 'triggered';
    report.alarmKeptAfterTrigger = !!(await chrome.alarms.get(watchAlarmName(watch.id)));
    report.historyRecorded = (triggered?.history.length ?? 0) === 2;

    // Paused watch does not run.
    const paused = { ...watch, id: 'stage5-paused', state: 'paused' as const, runs: 0, history: [] };
    await upsertWatch(paused);
    const pausedResult = await runWatchCheck(paused.id);
    report.pausedDoesNotRun = pausedResult?.runs === 0 && pausedResult.state === 'paused';

    // Expired watch transitions honestly, no fetch run counted.
    const expired = { ...watch, id: 'stage5-expired', expiresAt: Date.now() - 1, runs: 0, history: [] };
    await upsertWatch(expired);
    const expiredResult = await runWatchCheck(expired.id);
    report.expiredNoRun = expiredResult?.state === 'expired' && expiredResult.runs === 0;

    // Restart persistence: stored recipes + alarm re-sync from storage alone.
    // Future due time again, so the recreated alarm cannot fire-and-clear
    // before the read-back (same race as alarmCreated above).
    const active = {
      ...watch,
      id: 'stage5-active',
      state: 'active' as const,
      runs: 0,
      history: [],
      nextRunAt: Date.now() + 10 * 60_000,
    };
    await upsertWatch(active);
    await chrome.alarms.clear(watchAlarmName(active.id));
    const afterSync = await syncWatchAlarms();
    const recreated = await chrome.alarms.get(watchAlarmName(active.id));
    report.restartSyncRecreatesAlarm = !!recreated && recreated.scheduledTime > Date.now();
    report.persistedInStorage = afterSync.length === 4 && (await listWatches()).length === 4;

    await eraseAllWatches();
    await clearWatchNotices();
    await syncWatchAlarms();
    const failed = Object.entries(report).filter(([, v]) => !v);
    if (failed.length) throw new Error(JSON.stringify(report));
    return report;
  },
});

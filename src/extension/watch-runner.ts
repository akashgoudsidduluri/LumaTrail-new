// Watch runner (Stage 5): chrome.alarms drive bounded, read-only checks.
// Fetch is credential-free, size/time capped, extraction on-device, no model
// call, no writes/submits/purchases/sign-in ever. Blocked or failed pages
// are recorded honestly and never retried in a loop.
import {
  applyWatchRun,
  evaluateWatch,
  WATCH_MAX_BYTES,
  watchStateAt,
} from '@src/lumatrail/watch';
import type { WatchEvaluation, WatchRecipe } from '@src/lumatrail/watch';
import { listWatches, upsertWatch, writeWatches } from '@src/store/watches';

export const WATCH_ALARM_PREFIX = 'lt-watch-';
const FETCH_TIMEOUT_MS = 15_000;

export function watchAlarmName(id: string): string {
  return `${WATCH_ALARM_PREFIX}${id}`;
}

/** (Re)create alarms for active watches; clear the rest. Safe on restart. */
export async function syncWatchAlarms(now: number = Date.now()): Promise<WatchRecipe[]> {
  const watches = await listWatches();
  let changed = false;
  for (const watch of watches) {
    const state = watchStateAt(watch, now);
    if (state !== watch.state) {
      watch.state = state;
      changed = true;
    }
    if (watch.state === 'active') {
      await chrome.alarms.create(watchAlarmName(watch.id), {
        delayInMinutes: Math.max(0.5, watch.intervalMinutes),
        periodInMinutes: watch.intervalMinutes,
      });
    } else {
      await chrome.alarms.clear(watchAlarmName(watch.id));
    }
  }
  if (changed) await writeWatches(watches);
  return watches;
}

async function fetchWatchPage(url: string): Promise<WatchEvaluation | { html: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'follow',
      signal: controller.signal,
      headers: { accept: 'text/html,application/xhtml+xml,text/plain' },
    });
    if ([401, 403, 429, 503].includes(response.status)) {
      return {
        status: 'blocked',
        triggered: false,
        detail: `Site answered HTTP ${response.status}; treated as blocked, not retried.`,
      };
    }
    if (!response.ok) {
      return { status: 'error', triggered: false, detail: `Site answered HTTP ${response.status}.` };
    }
    const text = await response.text();
    return { html: text.slice(0, WATCH_MAX_BYTES) };
  } catch (error) {
    const aborted = error instanceof Error && error.name === 'AbortError';
    return {
      status: aborted ? 'uncertain' : 'error',
      triggered: false,
      detail: aborted ? 'Check timed out; result uncertain.' : 'Network error during check.',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function notifyWatch(watch: WatchRecipe, detail: string): Promise<void> {
  if (!globalThis.chrome?.notifications) return;
  await chrome.notifications
    .create(`watch-${watch.id}`, {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('/icon-128.png'),
      title: `LumaTrail watch: ${watch.name}`,
      message: detail,
    })
    .catch(() => undefined);
}

/** Run one check now (alarm tick or user "Check now"). Bounds enforced first. */
export async function runWatchCheck(id: string, now: number = Date.now()): Promise<WatchRecipe | undefined> {
  const watch = (await listWatches()).find(w => w.id === id);
  if (!watch) return undefined;
  const state = watchStateAt(watch, now);
  if (state !== 'active') {
    if (state !== watch.state) {
      watch.state = state;
      await upsertWatch(watch);
      await chrome.alarms.clear(watchAlarmName(id));
    }
    return watch;
  }
  const fetched = await fetchWatchPage(watch.url);
  const evaluation = 'html' in fetched ? evaluateWatch(watch, fetched.html) : fetched;
  const updated = applyWatchRun(watch, evaluation, now);
  await upsertWatch(updated);
  if (updated.state !== 'active') await chrome.alarms.clear(watchAlarmName(id));
  if (evaluation.triggered) await notifyWatch(updated, evaluation.detail);
  return updated;
}

export function listenForWatchAlarms(): void {
  chrome.alarms?.onAlarm.addListener(alarm => {
    if (!alarm.name.startsWith(WATCH_ALARM_PREFIX)) return;
    const id = alarm.name.slice(WATCH_ALARM_PREFIX.length);
    void runWatchCheck(id).catch(error => console.error('[watches] check failed', error));
  });
  // Restart persistence: alarms + stored recipes survive worker restarts;
  // re-syncing on start also expires/exhausts watches whose bounds passed.
  void syncWatchAlarms().catch(error => console.error('[watches] sync failed', error));
}

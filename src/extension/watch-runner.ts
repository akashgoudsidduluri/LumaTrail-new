// Watch runner (.21 EPIC 1): one-shot chrome.alarms at stored nextRunAt,
// orphan reconciliation, overdue catch-up, serialized checks/mutations with
// a per-watch in-flight guard, failure-policy alerts saved as persistent
// pending notices plus a desktop notification when permitted. Fetch is
// credential-free, size/time capped, extraction on-device, no model call,
// no writes/submits/purchases/sign-in ever. Chrome must be open; alarms are
// best-effort, not exact-time.
import {
  applyWatchRun,
  evaluateWatch,
  newWatch,
  validateWatchInput,
  watchAlerts,
  watchUrlBlockReason,
  WATCH_MAX_BYTES,
  WATCH_MAX_COUNT,
  watchStateAt,
} from '@src/lumatrail/watch';
import type { LegacyWatchPlan } from '@src/store/watches';
import type {
  WatchCondition,
  WatchEvaluation,
  WatchInput,
  WatchNotice,
  WatchNoticeKind,
  WatchRecipe,
} from '@src/lumatrail/watch';
import {
  addWatchNotices,
  claimLegacyWatches,
  clearWatchNotices,
  deleteWatchNotices,
  discardLegacyWatches,
  legacyWatchPreview,
  eraseAllWatches,
  currentWatchWorkspace,
  ensureWatchWorkspace,
  listWatches,
  writeWatches,
} from '@src/store/watches';
import { removeNotificationsByIdPrefix } from '@src/store/notifications';
import {
  assertIdentityEpoch,
  assertWipeEpoch,
  currentIdentityEpoch,
  currentWipeEpoch,
  identityEpochCurrent,
  wipeEpochCurrent,
  withDataLock,
} from '@src/store/generation';
import { clearNotification, notifyWatchNotice } from './notify';

export const WATCH_ALARM_PREFIX = 'lt-watch-';
const FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
/** Manual "Check now" (Settings/chat) floor; alarms/first/resume checks are exempt. */
export const WATCH_MANUAL_CHECK_MIN_MS = 60_000;

/** Owner+generation binding for watch work (.30.2): captured when an
 *  approval card opens / a check is queued, rechecked inside the
 *  serialized commit and before alarm, fetch and notification. An
 *  account switch in between means zero effects in either account. */
export interface WatchBinding {
  principal: string;
  identityEpoch: number;
  wipeEpoch: number;
}
export async function captureWatchBinding(): Promise<WatchBinding> {
  return {
    // Creation intent (.30.11): ensure an exact local partition so a
    // new watch is never stored under the unminted local-only label.
    principal: await ensureWatchWorkspace(),
    identityEpoch: currentIdentityEpoch(),
    wipeEpoch: currentWipeEpoch(),
  };
}
export async function assertWatchBinding(binding: WatchBinding, what = 'Watch change'): Promise<void> {
  assertWipeEpoch(binding.wipeEpoch, what);
  assertIdentityEpoch(binding.identityEpoch, what);
  if ((await currentWatchWorkspace()) !== binding.principal)
    throw new Error(
      `${what}: the account changed since this was approved — aborted; nothing was created or changed in either account. Review it again under the current account.`,
    );
}

export function watchAlarmName(id: string): string {
  return `${WATCH_ALARM_PREFIX}${id}`;
}

// --- Serialization: storage read-modify-write is not transactional, so all
// watch mutations/checks run through one queue; a watch already checking
// returns the same promise instead of double-running.
let queue: Promise<unknown> = Promise.resolve();
const inFlight = new Map<string, Promise<WatchCheckResult>>();

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

/** Run a watch storage mutation inside the queue, then re-sync alarms. */
export function serializedWatchMutation<T>(
  fn: (
    watches: WatchRecipe[],
  ) => Promise<{ watches?: WatchRecipe[]; result: T }> | { watches?: WatchRecipe[]; result: T },
  binding?: WatchBinding,
): Promise<T> {
  const epoch = binding?.wipeEpoch ?? currentWipeEpoch();
  return enqueue(async () => {
    // Queued before a wipe/switch, executing after it: refuse instead
    // of resurrecting recipes or landing them in the new account.
    const bound = binding ?? (await captureWatchBinding());
    await assertWatchBinding(bound);
    const { watches, result } = await fn(await listWatches(bound.principal));
    await assertWatchBinding(bound);
    if (watches) await persistWatches(epoch, watches, bound.principal);
    await assertWatchBinding(bound);
    await syncWatchAlarmsLocked(Date.now(), epoch, bound.principal);
    return result;
  });
}

/** Persist recipes only if no wipe intervened; serialized vs the erase clear. */
async function persistWatches(epoch: number, watches: readonly WatchRecipe[], principal?: string): Promise<void> {
  await withDataLock(async () => {
    assertWipeEpoch(epoch, 'Watch change');
    await writeWatches(watches, principal);
  });
}

async function clearWatchAlarms(keep: ReadonlySet<string>): Promise<void> {
  if (!chrome.alarms?.getAll) return;
  const alarms = await chrome.alarms.getAll().catch(() => []);
  for (const alarm of alarms) {
    if (alarm.name.startsWith(WATCH_ALARM_PREFIX) && !keep.has(alarm.name))
      await chrome.alarms.clear(alarm.name).catch(() => undefined);
  }
}

function noticeFor(watch: WatchRecipe, kind: WatchNoticeKind, detail: string, at: number): WatchNotice {
  const titles: Record<WatchNoticeKind, string> = {
    triggered: `LumaTrail watch: ${watch.name}`,
    blocked: `LumaTrail watch blocked: ${watch.name}`,
    error: `LumaTrail watch failing: ${watch.name}`,
    uncertain: `LumaTrail watch uncertain: ${watch.name}`,
    expired: `LumaTrail watch expired: ${watch.name}`,
    exhausted: `LumaTrail watch finished: ${watch.name}`,
    'product-changed': `LumaTrail watch paused — product changed: ${watch.name}`,
  };
  return {
    // runs in the id (.30.2): two checks in the same millisecond are
    // distinct alerts; dedupe-by-id must only collapse the exact same
    // notice re-persisted after a crash, never a second blocked check.
    id: `notice-${watch.id}-${watch.runs}-${at}-${kind}`,
    watchId: watch.id,
    watchName: watch.name,
    kind,
    title: titles[kind],
    detail,
    url: watch.url,
    at,
    read: false,
  };
}

/** Desktop + in-app notification via the unified service; never throws.
 *  The pending watch notice is saved regardless (raiseAlerts). */
export async function notifyWatch(
  watch: WatchRecipe,
  notice: WatchNotice,
  epoch?: number,
  principal?: string,
): Promise<{ ok: boolean; reason?: string }> {
  try {
    return await notifyWatchNotice(watch, notice, epoch, principal);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function raiseAlerts(
  epoch: number,
  watch: WatchRecipe,
  notices: WatchNotice[],
  principal?: string,
): Promise<void> {
  if (!notices.length) return;
  // Generation+owner check before every persist/notify (.30.2): a check
  // that completes after a wipe or account switch creates zero
  // notices/inbox/desktop alerts in either account.
  const owner = principal ?? (await currentWatchWorkspace());
  if ((await currentWatchWorkspace()) !== owner) return;
  await withDataLock(async () => {
    assertWipeEpoch(epoch, 'Watch alert');
    await addWatchNotices(notices, owner);
  });
  for (const notice of notices) {
    assertWipeEpoch(epoch, 'Watch alert');
    if ((await currentWatchWorkspace()) !== owner) return;
    await notifyWatch(watch, notice, epoch, owner);
  }
}

function alertDetail(kind: WatchNoticeKind, watch: WatchRecipe, evaluation?: WatchEvaluation): string {
  if (kind === 'blocked' && watch.state === 'paused' && watch.pauseReason === 'blocked')
    return 'Watch paused: the site blocked/rate-limited checks twice. Resume it after fixing access.';
  if (kind === 'expired') return 'Watch expired and stopped monitoring. Create a new watch to continue.';
  if (kind === 'exhausted') return `Watch reached its ${watch.maxRuns}-check limit and stopped monitoring.`;
  return evaluation?.detail ?? kind;
}

async function syncWatchAlarmsLocked(
  now: number = Date.now(),
  epoch: number = currentWipeEpoch(),
  principal?: string,
): Promise<WatchRecipe[]> {
  const owner = principal ?? (await currentWatchWorkspace());
  if (!wipeEpochCurrent(epoch)) return listWatches(owner);
  // Alarms belong to the current principal only: syncing under B
  // clears A's alarms (they are recreated when A returns), so a stale
  // alarm can never fetch or notify under the wrong account.
  if ((await currentWatchWorkspace()) !== owner) return listWatches(owner);
  const watches = await listWatches(owner);
  let changed = false;
  const terminalAlerts: Array<{ watch: WatchRecipe; notice: WatchNotice }> = [];
  for (const watch of watches) {
    const state = watchStateAt(watch, now);
    if (state !== watch.state) {
      const was = watch.state;
      watch.state = state;
      if (state !== 'active') watch.nextRunAt = undefined;
      changed = true;
      if ((state === 'expired' || state === 'exhausted') && was !== state)
        terminalAlerts.push({ watch, notice: noticeFor(watch, state, alertDetail(state, watch), now) });
    }
    if (watch.state === 'active' && watch.nextRunAt === undefined) {
      watch.nextRunAt = now;
      changed = true;
    }
  }
  // Alert before state (.30.2 eval): persisting expired/exhausted
  // first meant a crash before raiseAlerts lost the alert forever.
  // Notices persist first (deduped by id); a crash then re-alerts
  // at-least-once instead of never.
  for (const { watch, notice } of terminalAlerts) await raiseAlerts(epoch, watch, [notice], owner);
  if (changed) await persistWatches(epoch, watches, owner);
  const keep = new Set<string>();
  for (const watch of watches) {
    if (watch.state === 'active') {
      if (!wipeEpochCurrent(epoch)) return watches;
      const name = watchAlarmName(watch.id);
      keep.add(name);
      // One-shot at the stored time; overdue catches up at now. Repeated
      // syncs never push a future check later (no delayInMinutes).
      try {
        if (!chrome.alarms?.create) throw new Error('chrome.alarms unavailable');
        await chrome.alarms.create(name, { when: Math.max(Math.min(watch.nextRunAt ?? now, watch.expiresAt), now) });
        if (watch.schedulingError) {
          watch.schedulingError = undefined;
          changed = true;
        }
      } catch (error) {
        // Alarm failure is persisted on the watch and shown, not swallowed.
        watch.schedulingError = `Scheduling failed: ${error instanceof Error ? error.message : String(error)} — checks will not run until this is fixed; reopen Settings or recreate the watch.`;
        changed = true;
        console.error('[watches] alarm scheduling failed', watch.id, error);
      }
    }
  }
  if (changed) await persistWatches(epoch, watches, owner);
  if (!wipeEpochCurrent(epoch) || (await currentWatchWorkspace()) !== owner) return watches;
  await clearWatchAlarms(keep);
  return watches;
}

/** Reconcile alarms with stored watches (orphans cleared). Serialized. */
export function syncWatchAlarms(now: number = Date.now()): Promise<WatchRecipe[]> {
  const epoch = currentWipeEpoch();
  return enqueue(() => syncWatchAlarmsLocked(now, epoch));
}

/**
 * Delete a watch AND its alerts (.24): recipe, alarm, pending watch
 * notices, unified inbox entries and desktop notifications. Notices
 * surviving deletion was a Codex finding (noticesAfterDelete=2).
 */
export function deleteWatchAndNotices(id: string): Promise<{ deleted: boolean; noticesRemoved: number }> {
  const epoch = currentWipeEpoch();
  return enqueue(async () => {
    if (!wipeEpochCurrent(epoch)) return { deleted: false, noticesRemoved: 0 };
    const owner = await currentWatchWorkspace();
    const watches = await listWatches(owner);
    const kept = watches.filter(w => w.id !== id);
    const deleted = kept.length !== watches.length;
    if (deleted) await persistWatches(epoch, kept, owner);
    await syncWatchAlarmsLocked(Date.now(), epoch, owner);
    assertWipeEpoch(epoch, 'Watch delete');
    const legacy = await deleteWatchNotices(id, owner);
    assertWipeEpoch(epoch, 'Watch delete');
    const unified = await removeNotificationsByIdPrefix(`notice-${id}-`);
    for (const noticeId of new Set([...legacy, ...unified])) clearNotification(noticeId);
    return { deleted, noticesRemoved: new Set([...legacy, ...unified]).size };
  });
}

/** Delete-all: watches, every lt-watch-* alarm, and pending notices. */
export function clearAllWatchData(): Promise<void> {
  return enqueue(async () => {
    await eraseAllWatches();
    await clearWatchNotices();
    const unified = await removeNotificationsByIdPrefix('notice-');
    for (const noticeId of unified) clearNotification(noticeId);
    await clearWatchAlarms(new Set());
  });
}

function conditionHasHttpNotOk(condition: WatchCondition): boolean {
  return condition.kind === 'http-not-ok' || (condition.conditions ?? []).some(conditionHasHttpNotOk);
}

/**
 * Read a response body with a hard streaming cap: at most `cap` bytes are
 * ever held, the reader is cancelled the moment the cap is exceeded, and
 * `truncated` tells evaluation not to judge absence from a prefix. Falls
 * back to text() only when no readable stream exists.
 */
export async function readWatchBody(
  response: Response,
  cap: number = WATCH_MAX_BYTES,
): Promise<{ body: string; truncated: boolean }> {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    return { body: text.slice(0, cap), truncated: text.length > cap };
  }
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let body = '';
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value?.length) continue;
    total += value.length;
    if (total > cap) {
      const keep = value.length - (total - cap);
      if (keep > 0) body += decoder.decode(value.subarray(0, keep), { stream: true });
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    body += decoder.decode(value, { stream: true });
  }
  body += decoder.decode();
  return { body, truncated };
}

async function fetchAndEvaluate(watch: WatchRecipe, now: number): Promise<WatchEvaluation> {
  const initialBlock = watchUrlBlockReason(watch.url);
  if (initialBlock) return { status: 'blocked', triggered: false, detail: initialBlock };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    // Redirects are followed manually, hop by hop, revalidating every target:
    // a public page must not bounce the watch into loopback/private/metadata
    // space, embedded credentials, a non-http scheme, or an https->http
    // downgrade. `redirect: 'follow'` would fetch first and ask later.
    let current = new URL(watch.url);
    const visited = new Set<string>([current.toString()]);
    let response: Response | undefined;
    for (let hop = 0; ; hop++) {
      response = await fetch(current.toString(), {
        method: 'GET',
        credentials: 'omit',
        redirect: 'manual',
        signal: controller.signal,
        headers: { accept: 'text/html,application/xhtml+xml,application/json,text/plain' },
      });
      const location = response.headers?.get?.('location');
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) break;
      await response.body?.cancel?.().catch(() => undefined);
      if (hop >= MAX_REDIRECTS)
        return { status: 'error', triggered: false, detail: `Too many redirects (>${MAX_REDIRECTS}).` };
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return { status: 'error', triggered: false, detail: 'Redirect to an invalid URL; not following.' };
      }
      const block = watchUrlBlockReason(next);
      if (block) return { status: 'blocked', triggered: false, detail: `Redirect refused: ${block}` };
      if (current.protocol === 'https:' && next.protocol === 'http:')
        return { status: 'blocked', triggered: false, detail: 'Redirect refused: https downgrade to http.' };
      if (visited.has(next.toString()))
        return { status: 'error', triggered: false, detail: 'Redirect loop; not following.' };
      visited.add(next.toString());
      current = next;
    }
    if (response.type === 'opaqueredirect' || response.status === 0) {
      // Chrome hides redirect targets from extension fetches: a manual
      // redirect comes back opaque (status 0, no Location), so hop-by-hop
      // validation above never sees a target in the real browser.
      // Following anyway and validating only the final URL would still
      // send a credential-free GET to every intermediate hop — including
      // a private/metadata one — before any refusal. So an opaque
      // redirect is refused outright, never followed: the destination is
      // unverifiable, and the honest result is blocked (alerts once,
      // auto-pauses after repeated blocks), not a guessed page read.
      // The user can watch the final URL directly.
      await response.body?.cancel?.().catch(() => undefined);
      return {
        status: 'blocked',
        triggered: false,
        detail:
          'Redirect refused: Chrome hid the redirect destination, so it was not followed ' +
          '(it could point at a private address). Watch the final URL directly instead.',
      };
    }
    const { body, truncated } = await readWatchBody(response);
    const ctx = {
      status: response.status,
      finalUrl: current.toString(),
      contentType: response.headers?.get?.('content-type') ?? undefined,
      now,
      truncated,
    };
    if (response.ok || conditionHasHttpNotOk(watch.condition)) return evaluateWatch(watch, body, ctx);
    if ([401, 403, 429].includes(response.status))
      return {
        status: 'blocked',
        triggered: false,
        detail: `Site answered HTTP ${response.status}; treated as blocked, not hammered.`,
      };
    return { status: 'error', triggered: false, detail: `Site answered HTTP ${response.status}.` };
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

export interface WatchCheckResult {
  watch?: WatchRecipe;
  /** Manual check refused by the rate limit; no fetch happened. */
  rateLimited?: boolean;
  retryAfterMs?: number;
  noticesRemoved?: number;
  legacy?: LegacyWatchPlan;
  claimed?: number;
  noticesClaimed?: number;
  duplicatesSkipped?: number;
  overflow?: number;
  discardedPartitions?: number;
  discardedWatches?: number;
  discardedNotices?: number;
}

async function runWatchCheckLocked(
  id: string,
  now: number,
  manual: boolean,
  epoch: number,
  binding?: WatchBinding,
): Promise<WatchCheckResult> {
  // Queued before a wipe/switch: do not even fetch, let alone
  // persist/notify (.30.2 owner+generation binding).
  if (!wipeEpochCurrent(epoch)) return {};
  const bound = binding ?? (await captureWatchBinding());
  const owner = bound.principal;
  if (!identityEpochCurrent(bound.identityEpoch) || (await currentWatchWorkspace()) !== owner) return {};
  const watch = (await listWatches(owner)).find(w => w.id === id);
  if (!watch) {
    await syncWatchAlarmsLocked(now, epoch, owner);
    return {};
  }
  if (manual && watch.lastCheckedAt !== undefined && now - watch.lastCheckedAt < WATCH_MANUAL_CHECK_MIN_MS)
    return { watch, rateLimited: true, retryAfterMs: WATCH_MANUAL_CHECK_MIN_MS - (now - watch.lastCheckedAt) };
  // Recipe revision fingerprint: if the stored recipe is deleted or
  // changed while the fetch is in flight (wipe bypasses this queue;
  // direct storage writes too), the result is discarded — no persist,
  // no notice, no inbox, no desktop notification, no alarm (.25 B).
  const fingerprint = JSON.stringify(watch);
  const stillCurrent = async (): Promise<WatchRecipe | undefined> => {
    if (!wipeEpochCurrent(epoch) || !identityEpochCurrent(bound.identityEpoch)) return undefined;
    if ((await currentWatchWorkspace()) !== owner) return undefined;
    const current = (await listWatches(owner)).find(w => w.id === id);
    return current && JSON.stringify(current) === fingerprint ? current : undefined;
  };
  const state = watchStateAt(watch, now);
  if (state !== 'active') {
    if (state !== watch.state) {
      if (!(await stillCurrent())) return {};
      const prev = { ...watch };
      watch.state = state;
      watch.nextRunAt = undefined;
      if ((state === 'expired' || state === 'exhausted') && prev.state !== state)
        await raiseAlerts(epoch, watch, [noticeFor(watch, state, alertDetail(state, watch), now)], owner);
      await persistWatches(
        epoch,
        (await listWatches(owner)).map(w => (w.id === id ? watch : w)),
        owner,
      );
    }
    await syncWatchAlarmsLocked(now, epoch, owner);
    return { watch };
  }
  // Recheck owner+generation immediately before the fetch itself.
  if (!(await stillCurrent())) return {};
  const evaluation = await fetchAndEvaluate(watch, now);
  if (!(await stillCurrent())) return {};
  const updated = applyWatchRun(watch, evaluation, now);
  const kinds = watchAlerts(watch, updated, evaluation);
  // Notices first, then the wasTrue/state persist (crash-safe alert).
  await raiseAlerts(
    epoch,
    updated,
    kinds.map(kind => noticeFor(updated, kind, alertDetail(kind, updated, evaluation), now)),
    owner,
  );
  await persistWatches(
    epoch,
    (await listWatches(owner)).map(w => (w.id === id ? updated : w)),
    owner,
  );
  await syncWatchAlarmsLocked(now, epoch, owner);
  return { watch: updated };
}

function runWatchCheckResult(id: string, now: number, manual: boolean): Promise<WatchCheckResult> {
  const existing = inFlight.get(id);
  if (existing) return existing;
  const epoch = currentWipeEpoch();
  const identityEpoch = currentIdentityEpoch();
  const bindingPromise = captureWatchBinding();
  const run = enqueue(async () =>
    runWatchCheckLocked(id, now, manual, epoch, { ...(await bindingPromise), identityEpoch }),
  ).finally(() => inFlight.delete(id));
  inFlight.set(id, run);
  return run;
}

/** Run one check now (alarm, first check, resume). Serialized, not rate-limited. */
export function runWatchCheck(id: string, now: number = Date.now()): Promise<WatchRecipe | undefined> {
  return runWatchCheckResult(id, now, false).then(r => r.watch);
}

/**
 * User-pressed "Check now" (Settings/chat): at most one fetch per watch per
 * WATCH_MANUAL_CHECK_MIN_MS, so a held button or a model loop cannot hammer
 * the watched site or burn the run budget.
 */
export function checkWatchManually(id: string, now: number = Date.now()): Promise<WatchCheckResult> {
  return runWatchCheckResult(id, now, true);
}

// --- Settings request route -------------------------------------------------
// Settings must never write watch storage directly: a direct upsert/erase
// races the runner's serialized read-modify-write and can resurrect a deleted
// watch or drop a check result. Every mutation arrives here and runs through
// the same queue; creation is revalidated (incl. SSRF) and count-capped in
// the worker, never silently evicting the oldest watch.
export interface WatchRequestMessage {
  op?: string;
  id?: string;
  legacyFingerprint?: string;
  input?: WatchInput;
}
export interface WatchRequestResult {
  ok: boolean;
  error?: string;
  watch?: WatchRecipe;
  watches?: WatchRecipe[];
  rateLimited?: boolean;
  retryAfterMs?: number;
  noticesRemoved?: number;
  legacy?: LegacyWatchPlan;
  claimed?: number;
  noticesClaimed?: number;
  duplicatesSkipped?: number;
  overflow?: number;
  discardedPartitions?: number;
  discardedWatches?: number;
  discardedNotices?: number;
}

export async function handleWatchRequest(message: WatchRequestMessage): Promise<WatchRequestResult> {
  switch (message.op) {
    case 'sync':
      return { ok: true, watches: await syncWatchAlarms() };
    case 'check': {
      if (!message.id) return { ok: false, error: 'Missing watch id.' };
      const result = await checkWatchManually(message.id);
      return { ok: true, watch: result.watch, rateLimited: result.rateLimited, retryAfterMs: result.retryAfterMs };
    }
    case 'create': {
      if (!message.input) return { ok: false, error: 'Missing watch input.' };
      const valid = validateWatchInput(message.input);
      if (!valid.ok) return { ok: false, error: valid.error };
      const created = await serializedWatchMutation(current => {
        if (current.length >= WATCH_MAX_COUNT)
          return {
            result: undefined as WatchRecipe | undefined,
          };
        const watch = newWatch(valid.input);
        return { watches: [...current, watch], result: watch as WatchRecipe | undefined };
      });
      if (!created)
        return {
          ok: false,
          error: `Already ${WATCH_MAX_COUNT} watches (the limit); delete one before creating another. Nothing was removed.`,
        };
      const checked = await runWatchCheck(created.id);
      return { ok: true, watch: checked ?? created };
    }
    case 'pause': {
      if (!message.id) return { ok: false, error: 'Missing watch id.' };
      const paused = await serializedWatchMutation(current => {
        const target = current.find(w => w.id === message.id);
        if (target && target.state === 'active') {
          target.state = 'paused';
          target.pauseReason = 'user';
          target.nextRunAt = undefined;
        }
        return { watches: current, result: target };
      });
      return paused ? { ok: true, watch: paused } : { ok: false, error: 'Watch not found.' };
    }
    case 'resume': {
      if (!message.id) return { ok: false, error: 'Missing watch id.' };
      const resumed = await serializedWatchMutation(current => {
        const target = current.find(w => w.id === message.id);
        if (target && target.state === 'paused') {
          // Resuming a product-changed watch is the explicit decision
          // to accept the new product: reset the variant baseline.
          if (target.pauseReason === 'product-changed') {
            target.variantFingerprint = undefined;
            target.baselineProduct = undefined;
            target.wasTrue = undefined;
            // Accept rebinds intended identity (.30.8 P0-23).
            if (target.pendingProduct) target.intendedProduct = target.pendingProduct;
            target.pendingProduct = undefined;
          }
          target.state = 'active';
          target.pauseReason = undefined;
          target.consecutiveFailures = 0;
          target.consecutiveBlocked = 0;
          target.nextRunAt = Date.now();
        }
        return { watches: current, result: target };
      });
      if (!resumed) return { ok: false, error: 'Watch not found.' };
      if (resumed.state !== 'active')
        return { ok: false, error: `"${resumed.name}" is ${resumed.state} and cannot resume; create a new watch.` };
      const checked = await runWatchCheck(resumed.id);
      return { ok: true, watch: checked ?? resumed };
    }
    case 'delete': {
      if (!message.id) return { ok: false, error: 'Missing watch id.' };
      const { noticesRemoved } = await deleteWatchAndNotices(message.id);
      return { ok: true, watches: await listWatches(), noticesRemoved };
    }
    case 'clear-notices': {
      const epoch = currentWipeEpoch();
      await enqueue(async () => {
        if (!wipeEpochCurrent(epoch)) return;
        await clearWatchNotices();
        if (!wipeEpochCurrent(epoch)) return;
        await removeNotificationsByIdPrefix('notice-');
      });
      return { ok: true };
    }
    // .30.2 leftover: quarantined email-keyed partitions. Preview is a
    // pure count; claim/discard run in the serialized queue bound to
    // the principal captured at click time — a switch before execution
    // aborts instead of assigning to the new account.
    case 'legacy-preview':
      return { ok: true, legacy: await legacyWatchPreview() };
    case 'claim-legacy': {
      const binding = await captureWatchBinding();
      const result = await enqueue(async () => {
        await assertWatchBinding(binding, 'Watch claim');
        const claimed = await claimLegacyWatches(binding.principal, message.legacyFingerprint);
        await assertWatchBinding(binding, 'Watch claim');
        await syncWatchAlarmsLocked(Date.now(), binding.wipeEpoch, binding.principal);
        return claimed;
      });
      return {
        ok: true,
        claimed: result.claimed,
        noticesClaimed: result.noticesClaimed,
        duplicatesSkipped: result.duplicatesSkipped,
        overflow: result.overflow,
        legacy: await legacyWatchPreview(),
        watches: await listWatches(),
      };
    }
    case 'discard-legacy': {
      const binding = await captureWatchBinding();
      const result = await enqueue(async () => {
        await assertWatchBinding(binding, 'Watch discard');
        return discardLegacyWatches(message.legacyFingerprint);
      });
      return { ok: true, ...result, legacy: await legacyWatchPreview() };
    }
    default:
      return { ok: false, error: `Unknown watch op "${message.op ?? ''}".` };
  }
}

let listening = false;

export function listenForWatchAlarms(): void {
  if (listening) return;
  listening = true;
  chrome.alarms?.onAlarm.addListener(alarm => {
    if (!alarm.name.startsWith(WATCH_ALARM_PREFIX)) return;
    const id = alarm.name.slice(WATCH_ALARM_PREFIX.length);
    void runWatchCheck(id).catch(error => console.error('[watches] check failed', error));
  });
  // Notification clicks are owned by the unified notify service
  // (persisted destination per event); no second listener here.
  // Sign-in/out/account switch (.30.2 eval): alarms belong to the
  // current principal, so recreate/clear them on identity change —
  // startup-only sync left B with A's alarms (or none) until a watch op.
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes['lt.sync.v1']) return;
    void syncWatchAlarms().catch(error => console.error('[watches] identity alarm sync failed', error));
  });
  // Startup: reconcile alarms (restart may have cleared them), then catch
  // up overdue watches immediately instead of waiting for a fresh interval.
  void syncWatchAlarms()
    .then(watches => {
      const now = Date.now();
      for (const watch of watches) {
        if (watch.state === 'active' && (watch.nextRunAt ?? 0) <= now)
          void runWatchCheck(watch.id).catch(error => console.error('[watches] catch-up failed', error));
      }
    })
    .catch(error => console.error('[watches] sync failed', error));
}

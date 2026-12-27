// Watch recipes + pending notices in chrome.storage.local. User-created
// only; reads revalidate and drop malformed records. Notices persist even
// when desktop-notification permission is missing, so alerts are never lost.
//
// .30.2 (Codex .30.1 P0): watches and their notices are partitioned by
// immutable principal, like memory facts. The workspace is the
// token-bound account (`sync:<server>|acct:<account id>`) or the
// device-local principal when signed out; signing in as B neither
// lists, runs, nor shows notices for A's watches, returning to A
// restores A's partition untouched, and a re-registered same-email
// account (new account id) inherits nothing. Legacy email-keyed
// partitions are quarantined: no current principal resolves to them.
// Pre-.30.1 profile-wide records live under the legacy keys, which are
// now the local-only partition: they stay visible signed-out, are never
// shown to a signed-in account, and are never claimed by the first
// account to sign in (fail closed; no silent cross-account import).
//
// .30.2 leftover: email-keyed watch/notice partitions get an explicit
// claim/discard path in Settings → Data → Watches, bound to the current
// principal with counts previewed first. Claim merges cap-preflighted
// (no current watch/notice evicted, duplicates skipped, overflow stays
// quarantined); nothing is ever assigned silently, and a
// pending-principal session cannot claim.
//
// Stale writes fail closed: a whole-array write whose watch IDs belong
// to another workspace's partition (a check/mutation that started under
// A completing after a switch to B) is refused instead of landing A's
// watches in B, and notices for another workspace's watch are dropped.
import { sanitizeWatchNotices, sanitizeWatches, WATCH_MAX_COUNT, WATCH_NOTICE_CAP } from '@src/lumatrail/watch';
import type { WatchNotice, WatchRecipe } from '@src/lumatrail/watch';

import { currentIdentityEpoch, StaleOperationError } from './generation';
import {
  isLegacyEmailWorkspace,
  isPrincipal,
  legacyWorkspaceFromRawConfig,
  localPrincipal,
  localPrincipalId,
  planFingerprint,
  principalFromRawConfig,
} from './principal';
import { withStorageLock } from './storage-lock';

/** Legacy profile-wide keys; now the local-only partition. */
export const WATCHES_KEY = 'lt.watches.v1';
export const WATCH_NOTICES_KEY = 'lt.watchNotices.v1';
const WATCHES_PREFIX = 'lt.watches.v2.';
const WATCH_NOTICES_PREFIX = 'lt.watchNotices.v2.';
export const LOCAL_ONLY_WATCH_WORKSPACE = 'local-only';
const SYNC_CONFIG_KEY = 'lt.sync.v1';

/**
 * Workspace for a raw stored sync config (.30.2): the token-bound
 * principal `sync:<server>|acct:<account id>`, the pending-principal
 * partition for a pre-.30.2 token, or null when signed out. Email is
 * never part of the partition key, so a re-registered same-email
 * account inherits no watches or notices.
 */
export function resolveWatchWorkspace(rawConfig: unknown): string {
  return principalFromRawConfig(rawConfig) ?? LOCAL_ONLY_WATCH_WORKSPACE;
}

/** Current workspace: token-bound principal, else the local principal. */
export async function currentWatchWorkspace(): Promise<string> {
  const got = await chrome.storage.local.get(SYNC_CONFIG_KEY);
  const principal = principalFromRawConfig(got[SYNC_CONFIG_KEY]);
  return principal ?? localPrincipal(await localPrincipalId());
}

export function watchKeyForWorkspace(workspace: string): string {
  return !workspace || workspace === LOCAL_ONLY_WATCH_WORKSPACE || workspace.startsWith('local:')
    ? WATCHES_KEY
    : `${WATCHES_PREFIX}${encodeURIComponent(workspace)}`;
}

export function watchNoticesKeyForWorkspace(workspace: string): string {
  return !workspace || workspace === LOCAL_ONLY_WATCH_WORKSPACE || workspace.startsWith('local:')
    ? WATCH_NOTICES_KEY
    : `${WATCH_NOTICES_PREFIX}${encodeURIComponent(workspace)}`;
}

/** Remove one principal's watches + notices (account deletion, .30.2). */
export async function eraseWatchWorkspace(workspace: string): Promise<void> {
  await chrome.storage.local.remove([watchKeyForWorkspace(workspace), watchNoticesKeyForWorkspace(workspace)]);
}

const workspaceOf = async (workspace?: string): Promise<string> => workspace ?? currentWatchWorkspace();

// Identity epoch of the most recent list in this context: a whole-array
// write that follows a list from before an account switch, with no list
// since, is stale. (The ID-partition guard below catches the rest.)
let lastListIdentityEpoch: number | null = null;

async function readWatches(workspace: string): Promise<WatchRecipe[]> {
  const key = watchKeyForWorkspace(workspace);
  const stored = (await chrome.storage.local.get(key))[key];
  return sanitizeWatches(stored);
}

export async function listWatches(workspace?: string): Promise<WatchRecipe[]> {
  const ws = await workspaceOf(workspace);
  if (workspace === undefined) lastListIdentityEpoch = currentIdentityEpoch();
  return readWatches(ws);
}

/** Watch IDs owned by partitions other than `workspace` (stale-write guard). */
async function otherWorkspaceWatchIds(workspace: string): Promise<Set<string>> {
  const ids = new Set<string>();
  const all = (await chrome.storage.local.get(null)) as Record<string, unknown> | undefined;
  if (!all || typeof all !== 'object') return ids;
  const ownKey = watchKeyForWorkspace(workspace);
  for (const [key, value] of Object.entries(all)) {
    if (key === ownKey) continue;
    if (key !== WATCHES_KEY && !key.startsWith(WATCHES_PREFIX)) continue;
    for (const watch of sanitizeWatches(value)) ids.add(watch.id);
  }
  return ids;
}

export async function writeWatches(watches: readonly WatchRecipe[], workspace?: string): Promise<void> {
  const ws = await workspaceOf(workspace);
  if (workspace === undefined && lastListIdentityEpoch !== null && lastListIdentityEpoch !== currentIdentityEpoch())
    throw new StaleOperationError(
      'Watch change: the account changed since these watches were read — aborted; nothing was written under the new account.',
    );
  if (watches.length) {
    const [own, otherIds] = await Promise.all([readWatches(ws), otherWorkspaceWatchIds(ws)]);
    const ownIds = new Set(own.map(w => w.id));
    const foreign = watches.find(w => otherIds.has(w.id) && !ownIds.has(w.id));
    if (foreign)
      throw new StaleOperationError(
        'Watch change: these watches belong to a different account/workspace — aborted; nothing was written under the current account.',
      );
  }
  await chrome.storage.local.set({
    [watchKeyForWorkspace(ws)]: watches.slice(0, WATCH_MAX_COUNT).map(w => ({ ...w })),
  });
}

export async function upsertWatch(watch: WatchRecipe, workspace?: string): Promise<WatchRecipe[]> {
  return withStorageLock('watches', () => upsertWatchLocked(watch, workspace));
}

async function upsertWatchLocked(watch: WatchRecipe, workspace?: string): Promise<WatchRecipe[]> {
  const ws = await workspaceOf(workspace);
  const current = await readWatches(ws);
  const watches = current.filter(w => w.id !== watch.id);
  // At the cap a brand-new watch is refused (returned list unchanged) rather
  // than silently evicting the oldest watch to make room.
  if (watches.length >= WATCH_MAX_COUNT) return current;
  watches.push(watch);
  // writeWatches refuses an ID owned by another workspace's partition.
  await writeWatches(watches, ws);
  return watches;
}

export async function eraseWatch(id: string, workspace?: string): Promise<WatchRecipe[]> {
  return withStorageLock('watches', () => eraseWatchLocked(id, workspace));
}

async function eraseWatchLocked(id: string, workspace?: string): Promise<WatchRecipe[]> {
  const ws = await workspaceOf(workspace);
  const kept = (await readWatches(ws)).filter(w => w.id !== id);
  await writeWatches(kept, ws);
  return kept;
}

/**
 * Delete-everything: every workspace's watches AND notices, legacy keys
 * included. (Per-workspace clearing is clearWatchNotices/eraseWatch.)
 */
export async function eraseAllWatches(): Promise<void> {
  const all = (await chrome.storage.local.get(null)) as Record<string, unknown> | undefined;
  const keys = new Set<string>([WATCHES_KEY, WATCH_NOTICES_KEY]);
  if (all && typeof all === 'object')
    for (const key of Object.keys(all))
      if (key.startsWith(WATCHES_PREFIX) || key.startsWith(WATCH_NOTICES_PREFIX)) keys.add(key);
  for (const key of keys) await chrome.storage.local.remove(key);
}

async function readWatchNotices(workspace: string): Promise<WatchNotice[]> {
  const key = watchNoticesKeyForWorkspace(workspace);
  const stored = (await chrome.storage.local.get(key))[key];
  return sanitizeWatchNotices(stored);
}

export async function listWatchNotices(workspace?: string): Promise<WatchNotice[]> {
  return readWatchNotices(await workspaceOf(workspace));
}

export async function writeWatchNotices(notices: readonly WatchNotice[], workspace?: string): Promise<void> {
  const ws = await workspaceOf(workspace);
  await chrome.storage.local.set({
    [watchNoticesKeyForWorkspace(ws)]: notices.slice(-WATCH_NOTICE_CAP).map(n => ({ ...n })),
  });
}

export async function addWatchNotices(notices: readonly WatchNotice[], workspace?: string): Promise<WatchNotice[]> {
  return withStorageLock('watches', () => addWatchNoticesLocked(notices, workspace));
}

async function addWatchNoticesLocked(notices: readonly WatchNotice[], workspace?: string): Promise<WatchNotice[]> {
  const ws = await workspaceOf(workspace);
  if (!notices.length) return readWatchNotices(ws);
  // Fail closed across a switch: a notice for a watch owned by another
  // workspace (check started under A, account now B) is dropped, never
  // shown to or stored under B.
  const [own, otherIds] = await Promise.all([readWatches(ws), otherWorkspaceWatchIds(ws)]);
  const ownIds = new Set(own.map(w => w.id));
  const accepted = notices.filter(n => ownIds.has(n.watchId) || !otherIds.has(n.watchId));
  if (!accepted.length) return readWatchNotices(ws);
  const existing = await readWatchNotices(ws);
  const seen = new Set(existing.map(n => n.id));
  const kept = [...existing, ...accepted.filter(n => !seen.has(n.id))].slice(-WATCH_NOTICE_CAP);
  await writeWatchNotices(kept, ws);
  return kept;
}

export async function markWatchNoticesRead(ids?: readonly string[], workspace?: string): Promise<WatchNotice[]> {
  return withStorageLock('watches', () => markWatchNoticesReadLocked(ids, workspace));
}

async function markWatchNoticesReadLocked(ids?: readonly string[], workspace?: string): Promise<WatchNotice[]> {
  const ws = await workspaceOf(workspace);
  const current = await readWatchNotices(ws);
  const notices = current.map(n => (!ids || ids.includes(n.id) ? { ...n, read: true } : n));
  if (notices.some((n, i) => n.read !== current[i].read)) await writeWatchNotices(notices, ws);
  return notices;
}

/** Clear the current workspace's notices only (other accounts keep theirs). */
export async function clearWatchNotices(workspace?: string): Promise<void> {
  await chrome.storage.local.remove(watchNoticesKeyForWorkspace(await workspaceOf(workspace)));
}

/** Remove one watch's pending notices (deleting a watch erases its alerts). */
export async function deleteWatchNotices(watchId: string, workspace?: string): Promise<string[]> {
  return withStorageLock('watches', () => deleteWatchNoticesLocked(watchId, workspace));
}

async function deleteWatchNoticesLocked(watchId: string, workspace?: string): Promise<string[]> {
  const ws = await workspaceOf(workspace);
  const notices = await readWatchNotices(ws);
  const removed = notices.filter(n => n.watchId === watchId).map(n => n.id);
  if (removed.length)
    await writeWatchNotices(
      notices.filter(n => n.watchId !== watchId),
      ws,
    );
  return removed;
}

// --- Email-keyed partition claim/discard (.30.2 leftover) ------------------

/** Exact preflight for claiming quarantined email-keyed watch partitions. */
export interface LegacyWatchPlan {
  /** Email-keyed partitions found (watch and/or notice keys). */
  partitions: number;
  watches: number;
  notices: number;
  /** Watches already in the current partition (same ID). */
  duplicates: number;
  current: number;
  cap: number;
  /** How many watches a claim now would move (bounded by free capacity). */
  willClaim: number;
  /** Non-duplicate watches that would stay quarantined for lack of room. */
  overflow: number;
  /** Notices a claim now would move with their watches. */
  noticesWillClaim: number;
  /** Partitions for other accounts, held aside untouched (.30.2 eval). */
  heldPartitions: number;
  /** Binds claim/discard to exactly this preview (stale-preview guard). */
  fingerprint: string;
}

interface LegacyWatchPartition {
  workspace: string;
  watchKey: string | null;
  noticeKey: string | null;
  watches: WatchRecipe[];
  notices: WatchNotice[];
}

async function allowedLegacyWorkspace(): Promise<string | null> {
  const got = await chrome.storage.local.get(SYNC_CONFIG_KEY);
  return legacyWorkspaceFromRawConfig(got[SYNC_CONFIG_KEY]);
}

async function readLegacyWatchPartitions(): Promise<{ mine: LegacyWatchPartition[]; held: number }> {
  const all = (await chrome.storage.local.get(null)) as Record<string, unknown> | undefined;
  if (!all || typeof all !== 'object') return { mine: [], held: 0 };
  const allowed = await allowedLegacyWorkspace();
  const byWorkspace = new Map<string, LegacyWatchPartition>();
  const decode = (key: string, prefix: string): string => {
    try {
      return decodeURIComponent(key.slice(prefix.length));
    } catch {
      return '';
    }
  };
  for (const key of Object.keys(all).sort()) {
    const isWatch = key.startsWith(WATCHES_PREFIX);
    const isNotice = key.startsWith(WATCH_NOTICES_PREFIX);
    if (!isWatch && !isNotice) continue;
    const workspace = decode(key, isWatch ? WATCHES_PREFIX : WATCH_NOTICES_PREFIX);
    if (!isLegacyEmailWorkspace(workspace)) continue;
    const partition = byWorkspace.get(workspace) ?? {
      workspace,
      watchKey: null,
      noticeKey: null,
      watches: [],
      notices: [],
    };
    if (isWatch) {
      partition.watchKey = key;
      partition.watches = sanitizeWatches(all[key]);
    } else {
      partition.noticeKey = key;
      partition.notices = sanitizeWatchNotices(all[key]);
    }
    byWorkspace.set(workspace, partition);
  }
  const allPartitions = [...byWorkspace.values()];
  return {
    mine: allowed ? allPartitions.filter(part => part.workspace === allowed) : [],
    held: allPartitions.filter(part => part.workspace !== allowed).length,
  };
}

interface LegacyWatchWork {
  plan: LegacyWatchPlan;
  toClaim: WatchRecipe[];
  noticesToClaim: WatchNotice[];
  remainders: { key: string; value: unknown[] }[];
  removals: string[];
}

function planLegacyWatches(
  current: readonly WatchRecipe[],
  currentNotices: readonly WatchNotice[],
  partitions: LegacyWatchPartition[],
  heldPartitions = 0,
): LegacyWatchWork {
  const currentIds = new Set(current.map(w => w.id));
  const seenIds = new Set(currentIds);
  let capacity = Math.max(0, WATCH_MAX_COUNT - current.length);
  let duplicates = 0;
  let totalWatches = 0;
  const toClaim: WatchRecipe[] = [];
  const claimedIds = new Set<string>();
  const watchRemainders = new Map<string, WatchRecipe[]>();
  for (const partition of partitions) {
    const remainder: WatchRecipe[] = [];
    for (const watch of partition.watches) {
      totalWatches += 1;
      if (seenIds.has(watch.id)) {
        duplicates += 1;
        continue;
      }
      seenIds.add(watch.id);
      if (capacity > 0) {
        capacity -= 1;
        toClaim.push(watch);
        claimedIds.add(watch.id);
      } else remainder.push(watch);
    }
    watchRemainders.set(partition.workspace, remainder);
  }
  // Notices move only with a claimed watch (or one already current, the
  // duplicate case), deduped by notice ID and bounded by free notice
  // capacity — no current notice is evicted to make room. Notices for
  // overflow/unknown watches stay quarantined with their partition.
  const movableWatchIds = new Set([...currentIds, ...claimedIds]);
  const seenNoticeIds = new Set(currentNotices.map(n => n.id));
  let noticeCapacity = Math.max(0, WATCH_NOTICE_CAP - currentNotices.length);
  let totalNotices = 0;
  const noticesToClaim: WatchNotice[] = [];
  const remainders: { key: string; value: unknown[] }[] = [];
  const removals: string[] = [];
  for (const partition of partitions) {
    const noticeRemainder: WatchNotice[] = [];
    for (const notice of partition.notices) {
      totalNotices += 1;
      if (seenNoticeIds.has(notice.id)) continue;
      seenNoticeIds.add(notice.id);
      if (movableWatchIds.has(notice.watchId) && noticeCapacity > 0) {
        noticeCapacity -= 1;
        noticesToClaim.push(notice);
      } else noticeRemainder.push(notice);
    }
    const watchRemainder = watchRemainders.get(partition.workspace) ?? [];
    if (partition.watchKey) {
      if (watchRemainder.length)
        remainders.push({ key: partition.watchKey, value: watchRemainder.map(w => ({ ...w })) });
      else removals.push(partition.watchKey);
    }
    if (partition.noticeKey) {
      if (noticeRemainder.length)
        remainders.push({ key: partition.noticeKey, value: noticeRemainder.map(n => ({ ...n })) });
      else removals.push(partition.noticeKey);
    }
  }
  return {
    plan: {
      partitions: partitions.length,
      watches: totalWatches,
      notices: totalNotices,
      duplicates,
      current: current.length,
      cap: WATCH_MAX_COUNT,
      willClaim: toClaim.length,
      overflow: [...watchRemainders.values()].reduce((n, r) => n + r.length, 0),
      noticesWillClaim: noticesToClaim.length,
      heldPartitions,
      fingerprint: planFingerprint([
        ...current.map(w => `cur:${w.id}`),
        ...partitions.flatMap(part => [
          part.workspace,
          ...part.watches.map(w => `w:${w.id}`),
          ...part.notices.map(n => `n:${n.id}`),
        ]),
      ]),
    },
    toClaim,
    noticesToClaim,
    remainders,
    removals,
  };
}

/** Counts preview only — reads quarantined partitions, moves nothing. */
export async function legacyWatchPreview(workspace?: string): Promise<LegacyWatchPlan> {
  const ws = await workspaceOf(workspace);
  const [current, notices, found] = await Promise.all([
    readWatches(ws),
    readWatchNotices(ws),
    readLegacyWatchPartitions(),
  ]);
  return planLegacyWatches(current, notices, found.mine, found.held).plan;
}

/**
 * Explicit claim of quarantined email-keyed watch partitions into the
 * current principal's partition. The target is always the current
 * principal: an explicit workspace that is not current (or a
 * pending-principal session) is refused and nothing moves. Current
 * watches/notices are written before partitions are rewritten, so an
 * interruption leaves partitions intact and a retry dedupes by ID.
 * Writes go direct (not writeWatches): its stale-write guard would
 * refuse these IDs precisely because they still sit in legacy
 * partitions — this claim is the one authorized move, under the lock.
 */
export async function claimLegacyWatches(
  workspace?: string,
  expectedFingerprint?: string,
): Promise<{
  claimed: number;
  noticesClaimed: number;
  duplicatesSkipped: number;
  overflow: number;
  planBefore: LegacyWatchPlan;
}> {
  return withStorageLock('watches', async () => {
    const current = await currentWatchWorkspace();
    const sameLocal = workspace !== undefined && isLocalWs(workspace) && isLocalWs(current);
    if (workspace !== undefined && workspace !== current && !sameLocal)
      throw new StaleOperationError(
        'Watch claim: these watches can only be claimed for the current account/local space — nothing was moved.',
      );
    if (!isPrincipal(current))
      throw new StaleOperationError(
        'Watch claim: this account has no confirmed identity yet — nothing was moved. Finish signing in, then claim from Settings → Data → Watches.',
      );
    const [own, ownNotices, found] = await Promise.all([
      readWatches(current),
      readWatchNotices(current),
      readLegacyWatchPartitions(),
    ]);
    const work = planLegacyWatches(own, ownNotices, found.mine, found.held);
    if (expectedFingerprint && expectedFingerprint !== work.plan.fingerprint)
      throw new StaleOperationError(
        'Watch claim: the held-aside watches changed since the preview — nothing was moved. Review the refreshed counts and claim again.',
      );
    if (work.toClaim.length)
      await chrome.storage.local.set({
        [watchKeyForWorkspace(current)]: [...own, ...work.toClaim].map(w => ({ ...w })),
      });
    if (work.noticesToClaim.length)
      await chrome.storage.local.set({
        [watchNoticesKeyForWorkspace(current)]: [...ownNotices, ...work.noticesToClaim].map(n => ({ ...n })),
      });
    for (const remainder of work.remainders) await chrome.storage.local.set({ [remainder.key]: remainder.value });
    if (work.removals.length) await chrome.storage.local.remove(work.removals);
    return {
      claimed: work.toClaim.length,
      noticesClaimed: work.noticesToClaim.length,
      duplicatesSkipped: work.plan.duplicates,
      overflow: work.plan.overflow,
      planBefore: work.plan,
    };
  });
}

const isLocalWs = (ws: string): boolean => ws === LOCAL_ONLY_WATCH_WORKSPACE || ws.startsWith('local:');

/** Explicit discard of quarantined email-keyed watch partitions. Never implicit. */
export async function discardLegacyWatches(expectedFingerprint?: string): Promise<{
  discardedPartitions: number;
  discardedWatches: number;
  discardedNotices: number;
}> {
  return withStorageLock('watches', async () => {
    const found = await readLegacyWatchPartitions();
    const partitions = found.mine;
    if (expectedFingerprint) {
      const current = await currentWatchWorkspace();
      const plan = planLegacyWatches(
        await readWatches(current),
        await readWatchNotices(current),
        partitions,
        found.held,
      ).plan;
      if (expectedFingerprint !== plan.fingerprint)
        throw new StaleOperationError(
          'Watch discard: the held-aside watches changed since the preview — nothing was removed. Review the refreshed counts and discard again.',
        );
    }
    const keys = partitions.flatMap(part => [part.watchKey, part.noticeKey]).filter((k): k is string => k !== null);
    if (keys.length) await chrome.storage.local.remove(keys);
    return {
      discardedPartitions: partitions.length,
      discardedWatches: partitions.reduce((n, part) => n + part.watches.length, 0),
      discardedNotices: partitions.reduce((n, part) => n + part.notices.length, 0),
    };
  });
}

// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// Long-term memory facts in chrome.storage.local (Stage 4). Only
// user-approved facts are written here (approval card or Settings entry);
// reads strictly validate and filter expired/sensitive/malformed records.
//
// .28 A1 (Codex .27 P0 B): Settings pages are NOT direct writers. Every
// mutation/export is a per-operation worker command bound to the view
// generation (worker boot id + wipe/identity epochs — a wipe, account
// switch or worker restart invalidates old views), the workspace
// (sync identity or local-only), the fact ID and its expected version.
// Commands re-read inside the data lock; an edit/erase of a missing ID
// is rejected (no silent upsert), so a stale editor can never restore
// an unrelated fact a wipe deleted.
//
// .30 P0-1 (Codex .28): facts are partitioned by workspace — local-only
// and each sync server+principal get separate storage keys, so account B
// in the same Chrome profile cannot list, prompt with, edit, export or
// sync-push account A's facts. Pre-.30 facts lived in one unlabeled
// global list; they are quarantined (moved, never shown to any workspace
// and never deleted) until the user explicitly imports them into the
// current workspace or explicitly discards them. List/snapshot is pure:
// pruning expired records happens inside locked mutations, or via
// pruneMemoryFacts under the data lock with an epoch check.
//
// .30.2 leftover: email-keyed fact partitions from .30/.30.1
// (`sync:<server>|<email>`) are quarantined — no principal resolves to
// them — with an explicit claim/discard path in Settings → Memory.
// Claim is bound to the current principal's view (generation +
// workspace), cap-preflighted with exact counts previewed first, and
// never assigns silently: listing/snapshotting moves nothing, a
// pending-principal session cannot claim, duplicates are skipped and
// overflow stays in its partition. The current workspace is written
// before partitions are rewritten, so an interruption is restart-safe
// (a retry dedupes by ID/text).
//
// .30.1 P0-2 (Codex .30): legacy import is cap-preflighted. It imports
// only as many quarantined facts as fit under MEMORY_MAX_FACTS, never
// evicts a current fact, and leaves the overflow in quarantine with
// exact counts (current / quarantined / duplicates / will-import /
// overflow) shown before the user confirms. The workspace is written
// before quarantine is rewritten, so a crash or quota failure between
// the two writes is restart-safe: re-import dedupes by ID/text and
// imports nothing twice.
import {
  activeMemoryFacts,
  exportMemoryFacts,
  MEMORY_MAX_FACTS,
  validateMemoryFact,
} from '@src/lumatrail/long-term-memory';
import type { MemoryFact } from '@src/lumatrail/long-term-memory';
import { assertWipeEpoch, currentIdentityEpoch, currentWipeEpoch, withDataLock } from './generation';
import { withStorageLock } from './storage-lock';
import {
  currentPrincipal,
  isLegacyEmailWorkspace,
  legacyWorkspaceFromRawConfig,
  planFingerprint,
  SEALED_LEGACY_MESSAGE,
} from './principal';

/** Pre-.30 unlabeled global list. Read only to quarantine it. */
export const LONG_TERM_MEMORY_KEY = 'lt.longTermMemory.v1';
export const MEMORY_QUARANTINE_KEY = 'lt.longTermMemory.quarantine.v1';
const WORKSPACE_PREFIX = 'lt.longTermMemory.v2.';
export const LOCAL_ONLY_WORKSPACE = 'local-only';

/** Storage key for one workspace's facts. Workspace is `local-only` or `sync:<server>|<email>`. */
export function memoryKeyForWorkspace(workspace: string): string {
  // The local principal (local:<id>) and the legacy local-only label are
  // one device space (.30.2); sync workspaces are server+account id.
  // Exact local partition (.30.8 P0-18): local:<id> never collapses
  // with another local id; only the legacy label maps to local-only.
  const ws = !workspace ? LOCAL_ONLY_WORKSPACE : workspace;
  return `${WORKSPACE_PREFIX}${encodeURIComponent(ws)}`;
}

const decodeWorkspace = (key: string, prefix: string): string => {
  try {
    return decodeURIComponent(key.slice(prefix.length));
  } catch {
    return '';
  }
};

/** Legacy email-keyed memory partitions (.30/.30.1), quarantined in .30.2. */
export async function legacyMemoryWorkspaceKeys(): Promise<string[]> {
  const all = (await chrome.storage.local.get(null)) as Record<string, unknown> | undefined;
  if (!all || typeof all !== 'object') return [];
  return Object.keys(all).filter(
    k => k.startsWith(WORKSPACE_PREFIX) && isLegacyEmailWorkspace(decodeWorkspace(k, WORKSPACE_PREFIX)),
  );
}

// One boot id per worker lifetime: after a restart every previously
// opened view is stale and must re-list before it may write/export.
const BOOT_ID = Math.random().toString(36).slice(2, 10);
export function memoryGeneration(): string {
  return `${BOOT_ID}:${currentWipeEpoch()}:${currentIdentityEpoch()}`;
}

export class StaleMemoryViewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleMemoryViewError';
  }
}

const STALE =
  'This memory view is out of date (data was deleted, the account changed, or the worker restarted) — nothing was written or exported. The list has been refreshed.';

export interface MemoryViewBinding {
  generation?: string;
  workspace?: string;
  /** Preview fingerprint for legacy claim/discard (stale-preview guard). */
  legacyFingerprint?: string;
}

function assertBinding(binding: MemoryViewBinding, workspace: string): void {
  if (!binding.generation || binding.generation !== memoryGeneration()) throw new StaleMemoryViewError(STALE);
  if (!binding.workspace || binding.workspace !== workspace)
    throw new StaleMemoryViewError(
      'This memory view belongs to a different workspace/account — nothing was written or exported. The list has been refreshed.',
    );
}

/**
 * Move any pre-.30 unlabeled facts into quarantine. Idempotent; caller
 * holds the data lock. Quarantined facts are visible to no workspace,
 * prompt, export or sync until explicit import/discard.
 */
async function quarantineLegacyLocked(): Promise<void> {
  const got = await chrome.storage.local.get([LONG_TERM_MEMORY_KEY, MEMORY_QUARANTINE_KEY]);
  const legacy = got[LONG_TERM_MEMORY_KEY];
  if (legacy === undefined) return;
  const existing = Array.isArray(got[MEMORY_QUARANTINE_KEY]) ? (got[MEMORY_QUARANTINE_KEY] as unknown[]) : [];
  const incoming = Array.isArray(legacy) ? legacy : [];
  await chrome.storage.local.set({ [MEMORY_QUARANTINE_KEY]: [...existing, ...incoming] });
  await chrome.storage.local.remove(LONG_TERM_MEMORY_KEY);
}

async function readFacts(workspace: string, now: number): Promise<MemoryFact[]> {
  const key = memoryKeyForWorkspace(workspace);
  const stored = (await chrome.storage.local.get(key))[key];
  if (stored === undefined && workspace.startsWith('local:')) {
    // Claim-once migration from the shared local-only partition,
    // serialized (.30.9): two local principals racing the claim must
    // not both inherit — re-read both keys inside the claim lock.
    return withStorageLock('legacy-claim', async () => {
      const fresh = (await chrome.storage.local.get(key))[key];
      if (fresh !== undefined) return activeMemoryFacts(fresh, now);
      const legacyKey = memoryKeyForWorkspace(LOCAL_ONLY_WORKSPACE);
      const legacy = (await chrome.storage.local.get(legacyKey))[legacyKey];
      if (legacy !== undefined) {
        await chrome.storage.local.set({ [key]: legacy });
        await chrome.storage.local.remove(legacyKey);
        return activeMemoryFacts(legacy, now);
      }
      return activeMemoryFacts(undefined, now);
    });
  }
  return activeMemoryFacts(stored, now);
}

/** Erase keys for a workspace (.30.9): an exact local principal's
 *  erase also removes the legacy local-only partition, so erased
 *  facts cannot resurrect through the claim-once migration. Caller
 *  holds the data lock; the claim lock serializes against a claim. */
async function removeWorkspaceAndLegacy(workspace: string): Promise<void> {
  if (workspace.startsWith('local:')) {
    await withStorageLock('legacy-claim', async () => {
      await chrome.storage.local.remove([
        memoryKeyForWorkspace(workspace),
        memoryKeyForWorkspace(LOCAL_ONLY_WORKSPACE),
      ]);
    });
  } else {
    await chrome.storage.local.remove(memoryKeyForWorkspace(workspace));
  }
}

async function writeFacts(workspace: string, facts: readonly MemoryFact[]): Promise<void> {
  await chrome.storage.local.set({
    [memoryKeyForWorkspace(workspace)]: facts.slice(-MEMORY_MAX_FACTS).map(f => ({ ...f })),
  });
}

/**
 * Pure list for one workspace: never writes. (Legacy quarantine is the
 * one exception — an unlabeled pre-.30 list must be moved out of reach
 * before any workspace reads, under the lock, exactly once.)
 */
export async function listMemoryFacts(
  workspace: string = LOCAL_ONLY_WORKSPACE,
  now: number = Date.now(),
): Promise<MemoryFact[]> {
  const legacy = (await chrome.storage.local.get(LONG_TERM_MEMORY_KEY))[LONG_TERM_MEMORY_KEY];
  if (legacy !== undefined) await withDataLock(quarantineLegacyLocked);
  return readFacts(workspace, now);
}

/** Valid quarantined entries, exact even past the cap (activeMemoryFacts slices to 100). */
function validQuarantined(raw: unknown, now: number): MemoryFact[] {
  if (!Array.isArray(raw)) return [];
  const out: MemoryFact[] = [];
  for (const item of raw) {
    const fact = validateMemoryFact(item, now);
    if (fact) out.push(fact);
  }
  return out;
}

/** Count of quarantined legacy facts awaiting explicit import/discard. */
export async function quarantinedMemoryCount(now: number = Date.now()): Promise<number> {
  const legacy = (await chrome.storage.local.get(LONG_TERM_MEMORY_KEY))[LONG_TERM_MEMORY_KEY];
  if (legacy !== undefined) await withDataLock(quarantineLegacyLocked);
  const stored = (await chrome.storage.local.get(MEMORY_QUARANTINE_KEY))[MEMORY_QUARANTINE_KEY];
  return validQuarantined(stored, now).length;
}

/** Exact preflight for a legacy import into a workspace holding `facts`. */
export interface LegacyImportPlan {
  /** Facts already in the workspace; import never evicts any of them. */
  current: number;
  cap: number;
  /** Valid quarantined entries awaiting import/discard. */
  quarantined: number;
  /** Quarantined entries skipped as duplicates (same ID or text). */
  duplicates: number;
  /** Non-duplicate quarantined facts. */
  importable: number;
  /** How many an import now would move (bounded by free capacity). */
  willImport: number;
  /** Importable facts that would stay in quarantine for lack of room. */
  overflow: number;
}

interface LegacyImportWork {
  plan: LegacyImportPlan;
  toImport: MemoryFact[];
  overflowFacts: MemoryFact[];
}

function planLegacyImport(facts: readonly MemoryFact[], rawQuarantine: unknown, now: number): LegacyImportWork {
  // .30.3 P0: quarantined facts are sealed — the plan never offers an
  // import, whatever the counts. Only the sealed count is reported.
  const sealed = validQuarantined(rawQuarantine, now).length;
  return {
    plan: {
      current: facts.length,
      cap: MEMORY_MAX_FACTS,
      quarantined: sealed,
      duplicates: 0,
      importable: 0,
      willImport: 0,
      overflow: sealed,
    },
    toImport: [],
    overflowFacts: [],
  };
}

/**
 * Physically prune expired/malformed records for a workspace, serialized
 * under the data lock and abandoned if the generation moved (wipe,
 * account switch, restart) since the caller captured it.
 */
export async function pruneMemoryFacts(workspace: string, generation: string): Promise<boolean> {
  return withDataLock(async () => {
    if (generation !== memoryGeneration()) return false;
    await quarantineLegacyLocked();
    const key = memoryKeyForWorkspace(workspace);
    const stored = (await chrome.storage.local.get(key))[key];
    const facts = activeMemoryFacts(stored, Date.now());
    if (Array.isArray(stored) && facts.length !== stored.length) await writeFacts(workspace, facts);
    return true;
  });
}

/** Internal whole-array write for one workspace (sync apply). Never call from a page. */
export async function writeMemoryFacts(
  facts: readonly MemoryFact[],
  workspace: string = LOCAL_ONLY_WORKSPACE,
): Promise<void> {
  // No lock here: sync apply already holds the data lock (not re-entrant).
  await writeFacts(workspace, facts);
}

/** Worker-internal add (approved proposal card) into one workspace. Duplicate ID is refused, never upserted. */
export async function addMemoryFact(
  fact: MemoryFact,
  workspace: string = LOCAL_ONLY_WORKSPACE,
  binding?: MemoryViewBinding,
): Promise<MemoryFact[]> {
  const capturedEpoch = currentWipeEpoch();
  return withDataLock(async () => {
    assertWipeEpoch(capturedEpoch, 'Memory add');
    // Approval-card adds are bound to the workspace+generation captured
    // when the card opened: an account switch while it was open rejects
    // the write instead of landing the fact in the new account.
    if (binding) assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    const facts = await readFacts(workspace, Date.now());
    if (facts.some(f => f.id === fact.id))
      throw new Error('A memory fact with this ID already exists — nothing was written.');
    const base = facts.filter(f => f.text !== fact.text);
    // At the cap, refuse rather than silently evicting the oldest fact.
    if (base.length >= MEMORY_MAX_FACTS)
      throw new Error(
        `Memory is full (${MEMORY_MAX_FACTS} facts) — nothing was stored and no existing fact was removed. Erase a fact first.`,
      );
    const kept = [...base, { ...fact, version: fact.version ?? 1 }];
    await writeFacts(workspace, kept);
    return kept;
  });
}

export async function eraseMemoryFact(id: string, workspace: string = LOCAL_ONLY_WORKSPACE): Promise<MemoryFact[]> {
  return withDataLock(async () => {
    await quarantineLegacyLocked();
    const facts = (await readFacts(workspace, Date.now())).filter(f => f.id !== id);
    await writeFacts(workspace, facts);
    return facts;
  });
}

/** Erase one workspace's facts; an exact local erase also removes
 *  the legacy partition so nothing resurrects (.30.9). */
export async function eraseAllMemoryFacts(workspace: string = LOCAL_ONLY_WORKSPACE): Promise<void> {
  await withDataLock(async () => {
    await quarantineLegacyLocked();
    await removeWorkspaceAndLegacy(workspace);
  });
}

/** Raw removal of one workspace; caller holds the data lock (account deletion). */
export async function removeMemoryWorkspaceFacts(workspace: string): Promise<void> {
  await chrome.storage.local.remove(memoryKeyForWorkspace(workspace));
}

// --- Per-operation view commands (.28 A1) ---------------------------------

export interface MemorySnapshot {
  generation: string;
  workspace: string;
  facts: MemoryFact[];
  /** Legacy facts quarantined pending explicit import/discard (.30). */
  legacyCount: number;
  /** Cap preflight for importing the quarantined facts here (.30.1 P0-2). */
  legacyImport: LegacyImportPlan;
  /** Email-keyed partitions quarantined in .30.2 + claim preflight. */
  legacyPartitions: LegacyPartitionPlan;
}

export async function memorySnapshot(workspace: string): Promise<MemorySnapshot> {
  const facts = await listMemoryFacts(workspace);
  const stored = (await chrome.storage.local.get(MEMORY_QUARANTINE_KEY))[MEMORY_QUARANTINE_KEY];
  const { plan } = planLegacyImport(facts, stored, Date.now());
  return {
    generation: memoryGeneration(),
    workspace,
    facts,
    legacyCount: plan.quarantined,
    legacyImport: plan,
    legacyPartitions: await legacyPartitionPreview(facts, workspace),
  };
}

export async function memoryAdd(
  binding: MemoryViewBinding,
  workspace: string,
  fact: MemoryFact,
): Promise<MemorySnapshot> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    const facts = await readFacts(workspace, Date.now());
    if (!fact.id) throw new StaleMemoryViewError('Missing fact ID — nothing was written.');
    if (facts.some(f => f.id === fact.id))
      throw new StaleMemoryViewError('That fact already exists — nothing was written. The list has been refreshed.');
    if (facts.length >= MEMORY_MAX_FACTS)
      throw new Error(
        `Memory is full (${MEMORY_MAX_FACTS} facts) — nothing was written and no existing fact was removed. Erase a fact first.`,
      );
    const kept = [...facts, { ...fact, version: 1 }];
    await writeFacts(workspace, kept);
    return snapshotLocked(workspace, kept);
  });
}

async function snapshotLocked(workspace: string, facts: MemoryFact[]): Promise<MemorySnapshot> {
  const stored = (await chrome.storage.local.get(MEMORY_QUARANTINE_KEY))[MEMORY_QUARANTINE_KEY];
  const { plan } = planLegacyImport(facts, stored, Date.now());
  return {
    generation: memoryGeneration(),
    workspace,
    facts,
    legacyCount: plan.quarantined,
    legacyImport: plan,
    legacyPartitions: await legacyPartitionPreview(facts, workspace),
  };
}

export async function memoryEdit(
  binding: MemoryViewBinding,
  workspace: string,
  id: string,
  expectedVersion: number,
  text: string,
): Promise<MemorySnapshot> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    if (!id) throw new StaleMemoryViewError('Missing fact ID — nothing was written.');
    const facts = await readFacts(workspace, Date.now());
    const index = facts.findIndex(f => f.id === id);
    if (index < 0)
      throw new StaleMemoryViewError(
        'That fact no longer exists (it may have been deleted) — nothing was written and no other fact was restored. The list has been refreshed.',
      );
    const current = facts[index]!;
    if ((current.version ?? 1) !== expectedVersion)
      throw new StaleMemoryViewError(
        'That fact changed since this view loaded — nothing was written. The list has been refreshed.',
      );
    const next = facts.map((f, i) => (i === index ? { ...f, text, version: (f.version ?? 1) + 1 } : f));
    await writeFacts(workspace, next);
    return snapshotLocked(workspace, next);
  });
}

export async function memoryErase(
  binding: MemoryViewBinding,
  workspace: string,
  id: string,
  expectedVersion: number,
): Promise<MemorySnapshot> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    if (!id) throw new StaleMemoryViewError('Missing fact ID — nothing was written.');
    const facts = await readFacts(workspace, Date.now());
    const target = facts.find(f => f.id === id);
    if (!target)
      throw new StaleMemoryViewError('That fact no longer exists — nothing was written. The list has been refreshed.');
    if ((target.version ?? 1) !== expectedVersion)
      throw new StaleMemoryViewError(
        'That fact changed since this view loaded — nothing was erased. The list has been refreshed.',
      );
    const next = facts.filter(f => f.id !== id);
    await writeFacts(workspace, next);
    return snapshotLocked(workspace, next);
  });
}

export async function memoryEraseAll(binding: MemoryViewBinding, workspace: string): Promise<MemorySnapshot> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    await removeWorkspaceAndLegacy(workspace);
    return snapshotLocked(workspace, []);
  });
}

/** Export is built in the worker from the current workspace's facts, never a page snapshot. */
export async function memoryExport(
  binding: MemoryViewBinding,
  workspace: string,
  buildId: string,
): Promise<{ markdown: string; count: number; generation: string; workspace: string }> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    const facts = await readFacts(workspace, Date.now());
    // Echo the binding (.30.11) so the options page can refuse a
    // late reply that lands after an account switch.
    return {
      markdown: exportMemoryFacts(facts, buildId),
      count: facts.length,
      generation: memoryGeneration(),
      workspace,
    };
  });
}

/**
 * Legacy import DISABLED (.30.3 P0-01): unlabeled pre-.30 facts are sealed;
 * no principal can import them. Kept as a throwing boundary so any stale
 * UI/worker path fails closed instead of transferring ownership.
 * Cap-preflighted (.30.1 P0-2): only as many facts as fit are imported,
 * no current fact is ever evicted, duplicates (same ID or text) are
 * skipped, and the overflow stays in quarantine — erase facts and
 * import again to move the rest. The workspace write lands before the
 * quarantine rewrite, so an interruption or quota failure between them
 * leaves quarantine intact and a retry dedupes instead of duplicating.
 */
export async function memoryImportLegacy(
  _binding: MemoryViewBinding,
  _workspace: string,
): Promise<
  MemorySnapshot & {
    imported: number;
    duplicatesSkipped: number;
    overflow: number;
    legacyImportBefore: LegacyImportPlan;
  }
> {
  throw new Error(SEALED_LEGACY_MESSAGE);
}

/** Explicit discard of quarantined legacy facts. Never called implicitly. */
export async function memoryDiscardLegacy(_binding: MemoryViewBinding, _workspace: string): Promise<MemorySnapshot> {
  throw new Error(SEALED_LEGACY_MESSAGE);
}

// --- Email-keyed partition claim/discard (.30.2 leftover) ------------------

/** Exact preflight for claiming quarantined email-keyed partitions here. */
export interface LegacyPartitionPlan {
  /** Email-keyed partitions found (one per old server+email key). */
  partitions: number;
  /** Valid facts across those partitions. */
  facts: number;
  /** Facts already in the current workspace (by ID or text). */
  duplicates: number;
  current: number;
  cap: number;
  /** How many a claim now would move (bounded by free capacity). */
  willClaim: number;
  /** Non-duplicate facts that would stay quarantined for lack of room. */
  overflow: number;
  heldPartitions: number;
  fingerprint: string;
}

interface LegacyPartition {
  key: string;
  workspace: string;
  facts: MemoryFact[];
}

/** Only the current session's own email partition is claimable. */
async function allowedLegacyWorkspace(workspace?: string): Promise<string | null> {
  if (!workspace || workspace !== (await currentPrincipal())) return null;
  const got = await chrome.storage.local.get('lt.sync.v1');
  return legacyWorkspaceFromRawConfig(got['lt.sync.v1']);
}

async function readLegacyPartitions(
  now: number,
  workspace?: string,
): Promise<{ mine: LegacyPartition[]; held: number }> {
  const all = (await chrome.storage.local.get(null)) as Record<string, unknown> | undefined;
  if (!all || typeof all !== 'object') return { mine: [], held: 0 };
  const allowed = await allowedLegacyWorkspace(workspace);
  const partitions = Object.keys(all)
    .filter(k => k.startsWith(WORKSPACE_PREFIX) && isLegacyEmailWorkspace(decodeWorkspace(k, WORKSPACE_PREFIX)))
    .sort()
    .map(key => ({
      key,
      workspace: decodeWorkspace(key, WORKSPACE_PREFIX),
      facts: validQuarantined(all[key], now),
    }));
  return {
    mine: allowed ? partitions.filter(part => part.workspace === allowed) : [],
    held: partitions.filter(part => part.workspace !== allowed).length,
  };
}

interface LegacyPartitionWork {
  plan: LegacyPartitionPlan;
  toClaim: MemoryFact[];
  /** Per-partition overflow remainder to write back (empty = remove key). */
  remainders: { key: string; facts: MemoryFact[] }[];
}

function planLegacyPartitions(
  current: readonly MemoryFact[],
  partitions: LegacyPartition[],
  heldPartitions = 0,
): LegacyPartitionWork {
  const seenIds = new Set(current.map(f => f.id));
  const seenTexts = new Set(current.map(f => f.text));
  let capacity = Math.max(0, MEMORY_MAX_FACTS - current.length);
  let duplicates = 0;
  const toClaim: MemoryFact[] = [];
  const remainders: { key: string; facts: MemoryFact[] }[] = [];
  for (const partition of partitions) {
    const remainder: MemoryFact[] = [];
    for (const fact of partition.facts) {
      if (seenIds.has(fact.id) || seenTexts.has(fact.text)) {
        duplicates += 1;
        continue;
      }
      seenIds.add(fact.id);
      seenTexts.add(fact.text);
      if (capacity > 0) {
        capacity -= 1;
        toClaim.push(fact);
      } else remainder.push(fact);
    }
    remainders.push({ key: partition.key, facts: remainder });
  }
  return {
    plan: {
      // .30.3 sealed: report only that sealed partitions exist.
      partitions: heldPartitions,
      facts: 0,
      duplicates,
      current: current.length,
      cap: MEMORY_MAX_FACTS,
      willClaim: toClaim.length,
      overflow: remainders.reduce((n, r) => n + r.facts.length, 0),
      heldPartitions,
      fingerprint: planFingerprint([
        ...current.map(f => `cur:${f.id}`),
        ...partitions.flatMap(part => [part.workspace, ...part.facts.map(f => `f:${f.id}`)]),
      ]),
    },
    toClaim,
    remainders,
  };
}

/** Counts preview only — reads quarantined partitions, moves nothing. */
export async function legacyPartitionPreview(
  current: readonly MemoryFact[],
  workspace?: string,
): Promise<LegacyPartitionPlan> {
  const found = await readLegacyPartitions(Date.now(), workspace);
  return planLegacyPartitions(current, found.mine, found.held).plan;
}

/**
 * Explicit claim of quarantined email-keyed fact partitions into the
 * current principal's workspace (.30.2 leftover). Bound to the view
 * generation + workspace the user previewed counts under; the target is
 * always that current principal, never a partition's old email. No
 * current fact is evicted, duplicates are skipped, overflow stays in
 * its partition. Current workspace is written before partitions are
 * rewritten, so a crash/quota failure between writes leaves partitions
 * intact and a retry dedupes instead of duplicating.
 */
export async function memoryClaimLegacyPartitions(
  _binding: MemoryViewBinding,
  _workspace: string,
): Promise<
  MemorySnapshot & { claimed: number; duplicatesSkipped: number; overflow: number; planBefore: LegacyPartitionPlan }
> {
  throw new Error(SEALED_LEGACY_MESSAGE);
}

/** Explicit discard of quarantined email-keyed fact partitions. Never implicit. */
export async function memoryDiscardLegacyPartitions(
  _binding: MemoryViewBinding,
  _workspace: string,
): Promise<MemorySnapshot & { discardedPartitions: number; discardedFacts: number }> {
  throw new Error(SEALED_LEGACY_MESSAGE);
}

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
import { currentIdentityEpoch, currentWipeEpoch, withDataLock } from './generation';
import {
  currentPrincipal,
  isLegacyEmailWorkspace,
  isPrincipal,
  legacyWorkspaceFromRawConfig,
  planFingerprint,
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
  const ws =
    !workspace || workspace === LOCAL_ONLY_WORKSPACE || workspace.startsWith('local:')
      ? LOCAL_ONLY_WORKSPACE
      : workspace;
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
  return activeMemoryFacts(stored, now);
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
  const legacy = validQuarantined(rawQuarantine, now);
  const seenIds = new Set(facts.map(f => f.id));
  const seenTexts = new Set(facts.map(f => f.text));
  const fresh: MemoryFact[] = [];
  let duplicates = 0;
  for (const fact of legacy) {
    if (seenIds.has(fact.id) || seenTexts.has(fact.text)) {
      duplicates += 1;
      continue;
    }
    seenIds.add(fact.id);
    seenTexts.add(fact.text);
    fresh.push(fact);
  }
  const willImport = Math.min(Math.max(0, MEMORY_MAX_FACTS - facts.length), fresh.length);
  return {
    plan: {
      current: facts.length,
      cap: MEMORY_MAX_FACTS,
      quarantined: legacy.length,
      duplicates,
      importable: fresh.length,
      willImport,
      overflow: fresh.length - willImport,
    },
    toImport: fresh.slice(0, willImport),
    overflowFacts: fresh.slice(willImport),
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
  return withDataLock(async () => {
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

/** Erase one workspace's facts only (other accounts/local-only untouched). */
export async function eraseAllMemoryFacts(workspace: string = LOCAL_ONLY_WORKSPACE): Promise<void> {
  await withDataLock(async () => {
    await quarantineLegacyLocked();
    await chrome.storage.local.remove(memoryKeyForWorkspace(workspace));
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
    await chrome.storage.local.remove(memoryKeyForWorkspace(workspace));
    return snapshotLocked(workspace, []);
  });
}

/** Export is built in the worker from the current workspace's facts, never a page snapshot. */
export async function memoryExport(
  binding: MemoryViewBinding,
  workspace: string,
  buildId: string,
): Promise<{ markdown: string; count: number }> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    const facts = await readFacts(workspace, Date.now());
    return { markdown: exportMemoryFacts(facts, buildId), count: facts.length };
  });
}

/**
 * Explicit import of quarantined legacy facts into the current workspace
 * (.30): the only path by which unlabeled pre-.30 facts become visible.
 * Cap-preflighted (.30.1 P0-2): only as many facts as fit are imported,
 * no current fact is ever evicted, duplicates (same ID or text) are
 * skipped, and the overflow stays in quarantine — erase facts and
 * import again to move the rest. The workspace write lands before the
 * quarantine rewrite, so an interruption or quota failure between them
 * leaves quarantine intact and a retry dedupes instead of duplicating.
 */
export async function memoryImportLegacy(
  binding: MemoryViewBinding,
  workspace: string,
): Promise<
  MemorySnapshot & {
    imported: number;
    duplicatesSkipped: number;
    overflow: number;
    legacyImportBefore: LegacyImportPlan;
  }
> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    const stored = (await chrome.storage.local.get(MEMORY_QUARANTINE_KEY))[MEMORY_QUARANTINE_KEY];
    const facts = await readFacts(workspace, Date.now());
    const { plan, toImport, overflowFacts } = planLegacyImport(facts, stored, Date.now());
    const kept = [...facts, ...toImport.map(f => ({ ...f, version: f.version ?? 1 }))];
    if (toImport.length) await writeFacts(workspace, kept);
    if (overflowFacts.length)
      await chrome.storage.local.set({ [MEMORY_QUARANTINE_KEY]: overflowFacts.map(f => ({ ...f })) });
    else await chrome.storage.local.remove(MEMORY_QUARANTINE_KEY);
    return {
      ...(await snapshotLocked(workspace, kept)),
      imported: toImport.length,
      duplicatesSkipped: plan.duplicates,
      overflow: overflowFacts.length,
      legacyImportBefore: plan,
    };
  });
}

/** Explicit discard of quarantined legacy facts. Never called implicitly. */
export async function memoryDiscardLegacy(binding: MemoryViewBinding, workspace: string): Promise<MemorySnapshot> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    await chrome.storage.local.remove(MEMORY_QUARANTINE_KEY);
    return snapshotLocked(workspace, await readFacts(workspace, Date.now()));
  });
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
  let total = 0;
  const toClaim: MemoryFact[] = [];
  const remainders: { key: string; facts: MemoryFact[] }[] = [];
  for (const partition of partitions) {
    const remainder: MemoryFact[] = [];
    for (const fact of partition.facts) {
      total += 1;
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
      partitions: partitions.length,
      facts: total,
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

function assertClaimable(workspace: string): void {
  if (!isPrincipal(workspace))
    throw new StaleMemoryViewError(
      'This account has no confirmed identity yet, so quarantined facts cannot be claimed — nothing was moved. Finish signing in, then claim from Settings → Memory.',
    );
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
  binding: MemoryViewBinding,
  workspace: string,
): Promise<
  MemorySnapshot & { claimed: number; duplicatesSkipped: number; overflow: number; planBefore: LegacyPartitionPlan }
> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    assertClaimable(workspace);
    await quarantineLegacyLocked();
    const facts = await readFacts(workspace, Date.now());
    const found = await readLegacyPartitions(Date.now(), workspace);
    const { plan, toClaim, remainders } = planLegacyPartitions(facts, found.mine, found.held);
    if (binding.legacyFingerprint && binding.legacyFingerprint !== plan.fingerprint)
      throw new StaleMemoryViewError(
        'The held-aside facts changed since the preview — nothing was moved. Review the refreshed counts and claim again.',
      );
    const kept = [...facts, ...toClaim.map(f => ({ ...f, version: f.version ?? 1 }))];
    if (toClaim.length) await writeFacts(workspace, kept);
    for (const remainder of remainders) {
      if (remainder.facts.length)
        await chrome.storage.local.set({ [remainder.key]: remainder.facts.map(f => ({ ...f })) });
      else await chrome.storage.local.remove(remainder.key);
    }
    return {
      ...(await snapshotLocked(workspace, kept)),
      claimed: toClaim.length,
      duplicatesSkipped: plan.duplicates,
      overflow: plan.overflow,
      planBefore: plan,
    };
  });
}

/** Explicit discard of quarantined email-keyed fact partitions. Never implicit. */
export async function memoryDiscardLegacyPartitions(
  binding: MemoryViewBinding,
  workspace: string,
): Promise<MemorySnapshot & { discardedPartitions: number; discardedFacts: number }> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    const found = await readLegacyPartitions(Date.now(), workspace);
    const partitions = found.mine;
    if (binding.legacyFingerprint) {
      const plan = planLegacyPartitions(await readFacts(workspace, Date.now()), partitions, found.held).plan;
      if (binding.legacyFingerprint !== plan.fingerprint)
        throw new StaleMemoryViewError(
          'The held-aside facts changed since the preview — nothing was removed. Review the refreshed counts and discard again.',
        );
    }
    for (const partition of partitions) await chrome.storage.local.remove(partition.key);
    return {
      ...(await snapshotLocked(workspace, await readFacts(workspace, Date.now()))),
      discardedPartitions: partitions.length,
      discardedFacts: partitions.reduce((n, part) => n + part.facts.length, 0),
    };
  });
}

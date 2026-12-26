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
import { activeMemoryFacts, exportMemoryFacts, MEMORY_MAX_FACTS } from '@src/lumatrail/long-term-memory';
import type { MemoryFact } from '@src/lumatrail/long-term-memory';
import { currentIdentityEpoch, currentWipeEpoch, withDataLock } from './generation';

/** Pre-.30 unlabeled global list. Read only to quarantine it. */
export const LONG_TERM_MEMORY_KEY = 'lt.longTermMemory.v1';
export const MEMORY_QUARANTINE_KEY = 'lt.longTermMemory.quarantine.v1';
const WORKSPACE_PREFIX = 'lt.longTermMemory.v2.';
export const LOCAL_ONLY_WORKSPACE = 'local-only';

/** Storage key for one workspace's facts. Workspace is `local-only` or `sync:<server>|<email>`. */
export function memoryKeyForWorkspace(workspace: string): string {
  return `${WORKSPACE_PREFIX}${encodeURIComponent(workspace || LOCAL_ONLY_WORKSPACE)}`;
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

/** Count of quarantined legacy facts awaiting explicit import/discard. */
export async function quarantinedMemoryCount(now: number = Date.now()): Promise<number> {
  const legacy = (await chrome.storage.local.get(LONG_TERM_MEMORY_KEY))[LONG_TERM_MEMORY_KEY];
  if (legacy !== undefined) await withDataLock(quarantineLegacyLocked);
  const stored = (await chrome.storage.local.get(MEMORY_QUARANTINE_KEY))[MEMORY_QUARANTINE_KEY];
  return activeMemoryFacts(stored, now).length;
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
    const kept = [...facts.filter(f => f.text !== fact.text), { ...fact, version: fact.version ?? 1 }].slice(
      -MEMORY_MAX_FACTS,
    );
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
}

export async function memorySnapshot(workspace: string): Promise<MemorySnapshot> {
  const facts = await listMemoryFacts(workspace);
  return { generation: memoryGeneration(), workspace, facts, legacyCount: await quarantinedMemoryCount() };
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
    const kept = [...facts, { ...fact, version: 1 }].slice(-MEMORY_MAX_FACTS);
    await writeFacts(workspace, kept);
    return snapshotLocked(workspace, kept);
  });
}

async function snapshotLocked(workspace: string, facts: MemoryFact[]): Promise<MemorySnapshot> {
  const stored = (await chrome.storage.local.get(MEMORY_QUARANTINE_KEY))[MEMORY_QUARANTINE_KEY];
  return {
    generation: memoryGeneration(),
    workspace,
    facts,
    legacyCount: activeMemoryFacts(stored, Date.now()).length,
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
 * Duplicates (same ID or text) are skipped; quarantine is then cleared.
 */
export async function memoryImportLegacy(
  binding: MemoryViewBinding,
  workspace: string,
): Promise<MemorySnapshot & { imported: number }> {
  return withDataLock(async () => {
    assertBinding(binding, workspace);
    await quarantineLegacyLocked();
    const stored = (await chrome.storage.local.get(MEMORY_QUARANTINE_KEY))[MEMORY_QUARANTINE_KEY];
    const legacy = activeMemoryFacts(stored, Date.now());
    const facts = await readFacts(workspace, Date.now());
    const fresh = legacy.filter(f => !facts.some(g => g.id === f.id || g.text === f.text));
    const kept = [...facts, ...fresh.map(f => ({ ...f, version: f.version ?? 1 }))].slice(-MEMORY_MAX_FACTS);
    await writeFacts(workspace, kept);
    await chrome.storage.local.remove(MEMORY_QUARANTINE_KEY);
    return { ...(await snapshotLocked(workspace, kept)), imported: fresh.length };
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

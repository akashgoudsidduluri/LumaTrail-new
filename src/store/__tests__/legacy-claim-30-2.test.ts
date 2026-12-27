import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newMemoryFact } from '@src/lumatrail/long-term-memory';
import { newWatch, validateWatchInput, WATCH_MAX_COUNT } from '@src/lumatrail/watch';
import {
  legacyMemoryWorkspaceKeys,
  listMemoryFacts,
  memoryAdd,
  memoryClaimLegacyPartitions,
  memoryDiscardLegacyPartitions,
  memoryKeyForWorkspace,
  memorySnapshot,
} from '../long-term-memory';
import { setSyncConfig } from '../sync';
import {
  claimLegacyWatches,
  discardLegacyWatches,
  legacyWatchPreview,
  listWatchNotices,
  listWatches,
  upsertWatch,
  watchKeyForWorkspace,
  watchNoticesKeyForWorkspace,
} from '../watches';

// .30.2 leftover: email-keyed fact/watch partitions are quarantined with
// an explicit claim/discard path — counts previewed, bound to the current
// principal, cap-preflighted, never silently assigned.

const store = new Map<string, unknown>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string | string[] | null) => {
          if (key === null) return Object.fromEntries([...store].map(([k, v]) => [k, structuredClone(v)]));
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.map(k => [k, structuredClone(store.get(k))]));
        },
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
        },
        clear: async () => store.clear(),
      },
    },
  });
});

const SERVER = 'https://sync.example';
const A = `sync:${SERVER}|acct:acct-a-12345678`;
const B = `sync:${SERVER}|acct:acct-b-12345678`;
const LEGACY_A = `sync:${SERVER}|a@example.test`;
const LEGACY_B = `sync:${SERVER}|b@example.test`;
const signIn = (email: string, principalId: string) =>
  setSyncConfig({
    serverUrl: SERVER,
    email,
    token: 'token-0123456789abcdef',
    tokenServerUrl: SERVER,
    tokenEmail: email,
    principalId,
    tokenPrincipalId: principalId,
  });
const fact = (text: string, id: string) =>
  newMemoryFact({ text, source: 'user-entered', scope: 'global', ttlMs: 86_400_000 }, { id });
const watch = (id: string, name = id) => {
  const valid = validateWatchInput({
    name,
    url: 'https://example.test/widget',
    condition: { kind: 'price-below', threshold: 700, currency: 'INR' },
    intervalMinutes: 15,
    lifetimeDays: 2,
    maxRuns: 20,
  });
  if (!valid.ok) throw new Error(valid.error);
  return newWatch(valid.input, Date.now(), id);
};
const notice = (id: string, watchId: string) => ({
  id,
  watchId,
  watchName: watchId,
  kind: 'triggered',
  title: 'LumaTrail watch',
  detail: 'price dropped',
  at: Date.now(),
  read: false,
});

describe('email-keyed fact partitions (.30.2 leftover)', () => {
  it('quarantined: invisible to A, B and local; only own partition previewed (.30.2 eval)', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    store.set(memoryKeyForWorkspace(LEGACY_A), [fact('legacy A fact one', 'lf1'), fact('legacy A fact two', 'lf2')]);
    store.set(memoryKeyForWorkspace(LEGACY_B), [fact('legacy B fact', 'lf3')]);
    expect(await legacyMemoryWorkspaceKeys()).toHaveLength(2);
    const snapA = await memorySnapshot(A);
    expect(snapA.facts).toEqual([]);
    expect(snapA.legacyPartitions).toMatchObject({
      partitions: 1,
      facts: 2,
      duplicates: 0,
      willClaim: 2,
      overflow: 0,
      heldPartitions: 1,
    });
    for (const ws of [B, 'local-only']) {
      const snap = await memorySnapshot(ws);
      expect(snap.facts).toEqual([]);
      expect(snap.legacyPartitions).toMatchObject({ partitions: 0, facts: 0, willClaim: 0, heldPartitions: 2 });
    }
    // No silent assign: partitions untouched after listing/previewing.
    expect(await legacyMemoryWorkspaceKeys()).toHaveLength(2);
    expect(await listMemoryFacts(A)).toEqual([]);
  });

  it('explicit claim binds to current principal: only claimer sees facts, partitions gone', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    store.set(memoryKeyForWorkspace(LEGACY_A), [fact('legacy A fact', 'lf1')]);
    const viewA = await memorySnapshot(A);
    await memoryAdd(viewA, A, fact('current A fact', 'a1'));
    const view = await memorySnapshot(A);
    const claimed = await memoryClaimLegacyPartitions(view, A);
    expect(claimed.claimed).toBe(1);
    expect(claimed.legacyPartitions.partitions).toBe(0);
    expect((await listMemoryFacts(A)).map(f => f.id).sort()).toEqual(['a1', 'lf1']);
    expect(await listMemoryFacts(B)).toEqual([]);
    expect(await listMemoryFacts('local-only')).toEqual([]);
    expect(store.has(memoryKeyForWorkspace(LEGACY_A))).toBe(false);
  });

  it('duplicates skipped, cap overflow stays quarantined, no current fact evicted', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    const viewA = await memorySnapshot(A);
    for (let i = 0; i < 99; i++) await memoryAdd(await memorySnapshot(A), A, fact(`current fact ${i}`, `c${i}`));
    void viewA;
    store.set(memoryKeyForWorkspace(LEGACY_A), [
      fact('current fact 0', 'dup-text'),
      fact('legacy fresh one', 'lf1'),
      fact('legacy fresh two', 'lf2'),
    ]);
    const view = await memorySnapshot(A);
    expect(view.legacyPartitions).toMatchObject({
      partitions: 1,
      facts: 3,
      duplicates: 1,
      current: 99,
      cap: 100,
      willClaim: 1,
      overflow: 1,
    });
    const claimed = await memoryClaimLegacyPartitions(view, A);
    expect(claimed).toMatchObject({ claimed: 1, duplicatesSkipped: 1, overflow: 1 });
    const mine = await listMemoryFacts(A);
    expect(mine).toHaveLength(100);
    expect(mine.map(f => f.id)).toContain('c0');
    const remaining = store.get(memoryKeyForWorkspace(LEGACY_A)) as { id: string }[];
    expect(remaining.map(f => f.id)).toEqual(['lf2']);
  });

  it('stale view and pending-principal claims refuse and move nothing', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    store.set(memoryKeyForWorkspace(LEGACY_A), [fact('legacy A fact', 'lf1')]);
    const viewA = await memorySnapshot(A);
    await expect(memoryClaimLegacyPartitions(viewA, B)).rejects.toThrow(/different workspace/);
    const pending = `sync:${SERVER}|pending-principal`;
    const viewPending = await memorySnapshot(pending);
    await expect(memoryClaimLegacyPartitions(viewPending, pending)).rejects.toThrow(/no confirmed identity/);
    expect(store.has(memoryKeyForWorkspace(LEGACY_A))).toBe(true);
    expect(await listMemoryFacts(B)).toEqual([]);
  });

  it('crash after workspace write: retry dedupes, imports nothing twice', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    const legacy = [fact('legacy A fact', 'lf1')];
    store.set(memoryKeyForWorkspace(LEGACY_A), legacy);
    const claimed = await memoryClaimLegacyPartitions(await memorySnapshot(A), A);
    expect(claimed.claimed).toBe(1);
    // Simulate crash before partition rewrite: partition reappears.
    store.set(memoryKeyForWorkspace(LEGACY_A), structuredClone(legacy));
    const retry = await memoryClaimLegacyPartitions(await memorySnapshot(A), A);
    expect(retry).toMatchObject({ claimed: 0, duplicatesSkipped: 1, overflow: 0 });
    expect((await listMemoryFacts(A)).map(f => f.id)).toEqual(['lf1']);
    expect(store.has(memoryKeyForWorkspace(LEGACY_A))).toBe(false);
  });

  it('explicit discard removes only the quarantined partitions', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    store.set(memoryKeyForWorkspace(LEGACY_A), [fact('legacy A fact', 'lf1')]);
    await memoryAdd(await memorySnapshot(A), A, fact('current A fact', 'a1'));
    const discarded = await memoryDiscardLegacyPartitions(await memorySnapshot(A), A);
    expect(discarded).toMatchObject({ discardedPartitions: 1, discardedFacts: 1 });
    expect((await listMemoryFacts(A)).map(f => f.id)).toEqual(['a1']);
    expect(await legacyMemoryWorkspaceKeys()).toEqual([]);
  });
});

describe('email-keyed watch partitions (.30.2 leftover)', () => {
  it('quarantined: invisible/unrunnable for current principal; preview moves nothing', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    store.set(watchKeyForWorkspace(LEGACY_A), [watch('lw1')]);
    store.set(watchNoticesKeyForWorkspace(LEGACY_A), [notice('ln1', 'lw1')]);
    expect(await listWatches()).toEqual([]);
    expect(await listWatchNotices()).toEqual([]);
    expect(await legacyWatchPreview()).toMatchObject({
      partitions: 1,
      watches: 1,
      notices: 1,
      duplicates: 0,
      willClaim: 1,
      overflow: 0,
      noticesWillClaim: 1,
    });
    expect(store.has(watchKeyForWorkspace(LEGACY_A))).toBe(true);
  });

  it('explicit claim moves watches + their notices to current principal only', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    store.set(watchKeyForWorkspace(LEGACY_A), [watch('lw1'), watch('lw2')]);
    store.set(watchNoticesKeyForWorkspace(LEGACY_A), [notice('ln1', 'lw1'), notice('ln-orphan', 'gone')]);
    const claimed = await claimLegacyWatches();
    expect(claimed).toMatchObject({ claimed: 2, noticesClaimed: 1, duplicatesSkipped: 0, overflow: 0 });
    expect((await listWatches()).map(w => w.id).sort()).toEqual(['lw1', 'lw2']);
    expect((await listWatchNotices()).map(n => n.id)).toEqual(['ln1']);
    // Orphan notice stays quarantined; watch key removed.
    expect(store.has(watchKeyForWorkspace(LEGACY_A))).toBe(false);
    expect((store.get(watchNoticesKeyForWorkspace(LEGACY_A)) as { id: string }[]).map(n => n.id)).toEqual([
      'ln-orphan',
    ]);
    // B sees none of it.
    await signIn('b@example.test', 'acct-b-12345678');
    expect(await listWatches()).toEqual([]);
    expect(await listWatchNotices()).toEqual([]);
  });

  it('cap overflow + duplicate: current watches kept, overflow stays quarantined', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    for (let i = 0; i < WATCH_MAX_COUNT - 1; i++) await upsertWatch(watch(`cur${i}`));
    store.set(watchKeyForWorkspace(LEGACY_A), [watch('cur0'), watch('lw1'), watch('lw2')]);
    store.set(watchNoticesKeyForWorkspace(LEGACY_A), [notice('ln1', 'lw1'), notice('ln2', 'lw2')]);
    expect(await legacyWatchPreview()).toMatchObject({
      watches: 3,
      duplicates: 1,
      current: WATCH_MAX_COUNT - 1,
      cap: WATCH_MAX_COUNT,
      willClaim: 1,
      overflow: 1,
      noticesWillClaim: 1,
    });
    const claimed = await claimLegacyWatches();
    expect(claimed).toMatchObject({ claimed: 1, noticesClaimed: 1, duplicatesSkipped: 1, overflow: 1 });
    const mine = await listWatches();
    expect(mine).toHaveLength(WATCH_MAX_COUNT);
    expect(mine.map(w => w.id)).toContain('cur0');
    expect((store.get(watchKeyForWorkspace(LEGACY_A)) as { id: string }[]).map(w => w.id)).toEqual(['lw2']);
    expect((store.get(watchNoticesKeyForWorkspace(LEGACY_A)) as { id: string }[]).map(n => n.id)).toEqual(['ln2']);
  });

  it('claim for a non-current principal and pending-principal claim refuse, nothing moves', async () => {
    await signIn('b@example.test', 'acct-b-12345678');
    store.set(watchKeyForWorkspace(LEGACY_A), [watch('lw1')]);
    await expect(claimLegacyWatches(A)).rejects.toThrow(/only be claimed for the current/);
    expect(store.has(watchKeyForWorkspace(LEGACY_A))).toBe(true);
    expect(await listWatches()).toEqual([]);
    // Pre-.30.2 token without principal id: pending partition cannot claim.
    await setSyncConfig({
      serverUrl: SERVER,
      email: 'a@example.test',
      token: 'token-0123456789abcdef',
      tokenServerUrl: SERVER,
      tokenEmail: 'a@example.test',
      principalId: '',
      tokenPrincipalId: '',
    });
    await expect(claimLegacyWatches()).rejects.toThrow(/no confirmed identity/);
    expect(store.has(watchKeyForWorkspace(LEGACY_A))).toBe(true);
  });

  it('explicit discard removes only quarantined watch partitions', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    await upsertWatch(watch('cur1'));
    store.set(watchKeyForWorkspace(LEGACY_A), [watch('lw1')]);
    store.set(watchNoticesKeyForWorkspace(LEGACY_A), [notice('ln1', 'lw1')]);
    const discarded = await discardLegacyWatches();
    expect(discarded).toMatchObject({ discardedPartitions: 1, discardedWatches: 1, discardedNotices: 1 });
    expect((await listWatches()).map(w => w.id)).toEqual(['cur1']);
    expect(await legacyWatchPreview()).toMatchObject({ partitions: 0, watches: 0, notices: 0 });
  });
});

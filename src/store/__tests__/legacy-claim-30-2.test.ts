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

// .30.3 P0-01/P0-02: email-keyed fact/watch partitions are SEALED.
// Email is never an ownership key: claim/discard/import are disabled
// for everyone (same-email re-registration included), previews expose
// counts only with zero claimable, nothing moves or is deleted.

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

describe('email-keyed fact partitions sealed (.30.3)', () => {
  it('invisible to A, B, local and same-email recreate; preview zero claimable, no content', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    store.set(memoryKeyForWorkspace(LEGACY_A), [fact('legacy A fact one', 'lf1'), fact('legacy A fact two', 'lf2')]);
    store.set(memoryKeyForWorkspace(LEGACY_B), [fact('legacy B fact', 'lf3')]);
    expect(await legacyMemoryWorkspaceKeys()).toHaveLength(2);
    for (const ws of [A, B, 'local-only', `sync:${SERVER}|acct:acct-a2-12345678`]) {
      const snap = await memorySnapshot(ws);
      expect(snap.facts).toEqual([]);
      expect(snap.legacyPartitions.willClaim).toBe(0);
      expect(snap.legacyPartitions.facts).toBe(0);
      expect(JSON.stringify(snap.legacyPartitions)).not.toContain('legacy A fact');
    }
    expect(await legacyMemoryWorkspaceKeys()).toHaveLength(2);
    expect(await listMemoryFacts(A)).toEqual([]);
  });

  it('claim and discard refuse for A, B, local, stale and pending views; nothing moves', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    store.set(memoryKeyForWorkspace(LEGACY_A), [fact('legacy A fact', 'lf1')]);
    await memoryAdd(await memorySnapshot(A), A, fact('current A fact', 'a1'));
    for (const ws of [A, B, 'local-only']) {
      await expect(memoryClaimLegacyPartitions(await memorySnapshot(ws), ws)).rejects.toThrow(/sealed/);
      await expect(memoryDiscardLegacyPartitions(await memorySnapshot(ws), ws)).rejects.toThrow(/sealed/);
    }
    expect((await listMemoryFacts(A)).map(f => f.id)).toEqual(['a1']);
    expect(await listMemoryFacts(B)).toEqual([]);
    expect(store.has(memoryKeyForWorkspace(LEGACY_A))).toBe(true);
  });

  it('cap pressure changes nothing: sealed facts never import, current facts never evicted', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    for (let i = 0; i < 99; i++) await memoryAdd(await memorySnapshot(A), A, fact(`current fact ${i}`, `c${i}`));
    store.set(memoryKeyForWorkspace(LEGACY_A), [fact('legacy fresh one', 'lf1'), fact('legacy fresh two', 'lf2')]);
    const view = await memorySnapshot(A);
    expect(view.legacyPartitions).toMatchObject({ willClaim: 0, facts: 0 });
    await expect(memoryClaimLegacyPartitions(view, A)).rejects.toThrow(/sealed/);
    expect(await listMemoryFacts(A)).toHaveLength(99);
    expect((store.get(memoryKeyForWorkspace(LEGACY_A)) as { id: string }[]).map(f => f.id)).toEqual(['lf1', 'lf2']);
  });
});

describe('email-keyed watch partitions sealed (.30.3)', () => {
  it('invisible/unrunnable for everyone; preview counts only, zero claimable', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    store.set(watchKeyForWorkspace(LEGACY_A), [watch('lw1')]);
    store.set(watchNoticesKeyForWorkspace(LEGACY_A), [notice('ln1', 'lw1')]);
    expect(await listWatches()).toEqual([]);
    expect(await listWatchNotices()).toEqual([]);
    expect(await legacyWatchPreview()).toMatchObject({ watches: 0, notices: 0, willClaim: 0, noticesWillClaim: 0 });
    expect(store.has(watchKeyForWorkspace(LEGACY_A))).toBe(true);
    // Same-email recreate inherits zero.
    await signIn('a@example.test', 'acct-a2-12345678');
    expect(await listWatches()).toEqual([]);
    expect(await listWatchNotices()).toEqual([]);
  });

  it('claim and discard refuse for current, non-current and pending principals; nothing moves', async () => {
    await signIn('b@example.test', 'acct-b-12345678');
    await upsertWatch(watch('cur1'));
    store.set(watchKeyForWorkspace(LEGACY_A), [watch('lw1')]);
    store.set(watchNoticesKeyForWorkspace(LEGACY_A), [notice('ln1', 'lw1')]);
    await expect(claimLegacyWatches()).rejects.toThrow(/sealed/);
    await expect(claimLegacyWatches(A)).rejects.toThrow(/sealed/);
    await expect(discardLegacyWatches()).rejects.toThrow(/sealed/);
    expect((await listWatches()).map(w => w.id)).toEqual(['cur1']);
    expect(store.has(watchKeyForWorkspace(LEGACY_A))).toBe(true);
    expect(store.has(watchNoticesKeyForWorkspace(LEGACY_A))).toBe(true);
    void WATCH_MAX_COUNT;
  });
});

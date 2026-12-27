import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newMemoryFact } from '@src/lumatrail/long-term-memory';
import {
  LONG_TERM_MEMORY_KEY,
  MEMORY_QUARANTINE_KEY,
  eraseAllMemoryFacts,
  listMemoryFacts,
  memoryAdd,
  memoryDiscardLegacy,
  memoryExport,
  memoryGeneration,
  memoryImportLegacy,
  memoryKeyForWorkspace,
  memorySnapshot,
  pruneMemoryFacts,
  addMemoryFact,
} from '../long-term-memory';
import { bumpIdentityEpoch } from '../generation';
import { collectCategory, applyCategory, memoryWorkspaceForOwner, setSyncConfig } from '../sync';
// .30 P0-1 (Codex .28): account B must never list/export account A's facts.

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

const A = 'sync:https://sync.example|acct:acct-a-12345678';
const B = 'sync:https://sync.example|acct:acct-b-12345678';
const fact = (text: string, id: string) =>
  newMemoryFact({ text, source: 'user-entered', scope: 'global', ttlMs: 86400000 }, { id });

describe('memory workspace isolation (.30 P0-1)', () => {
  it('B lists and exports zero A facts; A round-trips; local-only separate', async () => {
    const viewA = await memorySnapshot(A);
    await memoryAdd(viewA, A, fact('I prefer green text for account A', 'a1'));
    const viewB = await memorySnapshot(B);
    expect(viewB.facts).toEqual([]);
    const exportedB = await memoryExport(viewB, B, 'test');
    expect(exportedB.count).toBe(0);
    expect(exportedB.markdown).not.toContain('green text');
    const backA = await memorySnapshot(A);
    expect(backA.facts.map(f => f.text)).toEqual(['I prefer green text for account A']);
    const local = await memorySnapshot('local-only');
    expect(local.facts).toEqual([]);
  });
});

describe('legacy quarantine + lifecycle (.30 P0-1)', () => {
  it('unlabeled legacy facts are quarantined: invisible to A, B and local until explicit import', async () => {
    store.set(LONG_TERM_MEMORY_KEY, [fact('legacy unlabeled fact', 'old1')]);
    for (const ws of [A, B, 'local-only']) {
      const snap = await memorySnapshot(ws);
      expect(snap.facts).toEqual([]);
      expect(snap.legacyCount).toBe(1);
    }
    expect(store.has(LONG_TERM_MEMORY_KEY)).toBe(false);
    expect(store.has(MEMORY_QUARANTINE_KEY)).toBe(true);
    // B explicitly imports: only B sees it; A still zero.
    const viewB = await memorySnapshot(B);
    const imported = await memoryImportLegacy(viewB, B);
    expect(imported.imported).toBe(1);
    expect(imported.legacyCount).toBe(0);
    expect((await memorySnapshot(A)).facts).toEqual([]);
    expect((await memorySnapshot(B)).facts.map(f => f.text)).toEqual(['legacy unlabeled fact']);
  });

  it('explicit discard removes quarantine and nothing else', async () => {
    store.set(LONG_TERM_MEMORY_KEY, [fact('to discard', 'old2')]);
    const view = await memorySnapshot('local-only');
    expect(view.legacyCount).toBe(1);
    const after = await memoryDiscardLegacy(view, 'local-only');
    expect(after.legacyCount).toBe(0);
    expect(store.has(MEMORY_QUARANTINE_KEY)).toBe(false);
  });

  it('list is pure (expired record not physically pruned); prune is epoch-checked', async () => {
    const expired = { ...fact('expired fact', 'x1'), expiresAt: Date.now() - 1000 };
    store.set(memoryKeyForWorkspace(A), [expired, fact('live fact', 'x2')]);
    expect((await listMemoryFacts(A)).map(f => f.text)).toEqual(['live fact']);
    // Pure: storage still holds both records after list.
    expect((store.get(memoryKeyForWorkspace(A)) as unknown[]).length).toBe(2);
    // Stale generation: prune refuses, storage untouched.
    expect(await pruneMemoryFacts(A, 'stale-generation')).toBe(false);
    expect((store.get(memoryKeyForWorkspace(A)) as unknown[]).length).toBe(2);
    expect(await pruneMemoryFacts(A, memoryGeneration())).toBe(true);
    expect((store.get(memoryKeyForWorkspace(A)) as unknown[]).length).toBe(1);
  });

  it('sign-out to B, return to A, deletion of A only; stale generation rejected', async () => {
    await memoryAdd(await memorySnapshot(A), A, fact('A only', 'a9'));
    await memoryAdd(await memorySnapshot(B), B, fact('B only', 'b9'));
    bumpIdentityEpoch(); // account switch invalidates old views
    const staleView = { generation: 'old', workspace: A };
    await expect(memoryExport(staleView, A, 't')).rejects.toThrow(/out of date/);
    expect((await memorySnapshot(B)).facts.map(f => f.text)).toEqual(['B only']);
    expect((await memorySnapshot(A)).facts.map(f => f.text)).toEqual(['A only']);
    await eraseAllMemoryFacts(A);
    expect((await memorySnapshot(A)).facts).toEqual([]);
    expect((await memorySnapshot(B)).facts.map(f => f.text)).toEqual(['B only']);
  });

  it('sync collect/apply bind to the owner workspace', async () => {
    const wsA = memoryWorkspaceForOwner('https://sync.example', 'a@example.test', 'acct-a-12345678');
    const wsB = memoryWorkspaceForOwner('https://sync.example', 'b@example.test', 'acct-b-12345678');
    expect(wsA).toBe(A);
    await memoryAdd(await memorySnapshot(wsA), wsA, fact('sync A fact', 's1'));
    const signIn = (email: string) =>
      setSyncConfig({
        serverUrl: 'https://sync.example',
        email,
        token: 'token-0123456789abcdef',
        tokenServerUrl: 'https://sync.example',
        tokenEmail: email,
        principalId: email.startsWith('a@') ? 'acct-a-12345678' : 'acct-b-12345678',
        tokenPrincipalId: email.startsWith('a@') ? 'acct-a-12345678' : 'acct-b-12345678',
      });
    await signIn('b@example.test');
    const collectedB = await collectCategory('memory', wsB);
    expect(collectedB?.plaintext).not.toContain('sync A fact');
    // Stale workspace (captured under A, now B) fails closed (.30.1).
    await expect(collectCategory('memory', wsA)).rejects.toThrow(/changed since/);
    await expect(applyCategory('memory', JSON.stringify([fact('stale A fact', 's3')]), wsA)).rejects.toThrow(
      /changed since/,
    );
    await signIn('a@example.test');
    const collectedA = await collectCategory('memory', wsA);
    expect(collectedA?.plaintext).toContain('sync A fact');
    // Restore into B writes only B's store.
    await signIn('b@example.test');
    await applyCategory('memory', JSON.stringify([fact('restored for B', 's2')]), wsB);
    expect((await memorySnapshot(wsB)).facts.map(f => f.text)).toEqual(['restored for B']);
    expect((await memorySnapshot(wsA)).facts.map(f => f.text)).toEqual(['sync A fact']);
  });
});

describe('approval binding (.30 interim)', () => {
  it('card opened under A, switch to B, Remember rejects: lands in neither', async () => {
    const binding = { generation: memoryGeneration(), workspace: A };
    bumpIdentityEpoch(); // account switch while card open
    await expect(addMemoryFact(fact('approval fact', 'ap1'), A, binding)).rejects.toThrow(/out of date/);
    expect((await memorySnapshot(A)).facts).toEqual([]);
    expect((await memorySnapshot(B)).facts).toEqual([]);
    // Same-account approval still works with a fresh binding.
    await addMemoryFact(fact('approval fact', 'ap1'), B, { generation: memoryGeneration(), workspace: B });
    expect((await memorySnapshot(B)).facts.map(f => f.text)).toEqual(['approval fact']);
  });
});

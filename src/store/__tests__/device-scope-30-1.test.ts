import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newMemoryFact } from '@src/lumatrail/long-term-memory';
import { newWatch, validateWatchInput } from '@src/lumatrail/watch';
import type { WatchNotice, WatchRecipe } from '@src/lumatrail/watch';
import {
  MEMORY_QUARANTINE_KEY,
  addMemoryFact,
  memoryAdd,
  memoryImportLegacy,
  memoryKeyForWorkspace,
  memorySnapshot,
} from '../long-term-memory';
import { applyCategory, collectCategory, memoryWorkspaceForOwner, setSyncConfig } from '../sync';
import {
  addWatchNotices,
  clearWatchNotices,
  listWatchNotices,
  listWatches,
  resolveWatchWorkspace,
  upsertWatch,
  WATCHES_KEY,
  writeWatches,
} from '../watches';

// .30.1 part B (Codex .30 P0-2 + P1-3): legacy import cap preflight and
// device-scope partitioning for watches + history.

const store = new Map<string, unknown>();
let failSetForKey: string | null = null;
beforeEach(() => {
  store.clear();
  failSetForKey = null;
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string | string[] | null) => {
          if (key === null) return Object.fromEntries([...store].map(([k, v]) => [k, structuredClone(v)]));
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.map(k => [k, structuredClone(store.get(k))]));
        },
        set: async (obj: Record<string, unknown>) => {
          if (failSetForKey && failSetForKey in obj) throw new Error('QUOTA_BYTES quota exceeded');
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
const principalOf = (email: string) => (email.startsWith('a@') ? 'acct-a-12345678' : 'acct-b-12345678');
const wsA = memoryWorkspaceForOwner(SERVER, 'a@example.test', principalOf('a@example.test'));
const wsB = memoryWorkspaceForOwner(SERVER, 'b@example.test', principalOf('b@example.test'));
const signIn = (email: string) =>
  setSyncConfig({
    serverUrl: SERVER,
    email,
    token: 'token-0123456789abcdef',
    tokenServerUrl: SERVER,
    tokenEmail: email,
    principalId: principalOf(email),
    tokenPrincipalId: principalOf(email),
  });
const signOut = () =>
  setSyncConfig({ token: '', tokenServerUrl: '', tokenEmail: '', principalId: '', tokenPrincipalId: '' });

const fact = (text: string, id: string) =>
  newMemoryFact({ text, source: 'user-entered', scope: 'global', ttlMs: 86400000 }, { id });
const facts = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => fact(`${prefix} fact ${i}`, `${prefix}${i}`));

async function seedImport(current: number, legacy: number) {
  store.set(memoryKeyForWorkspace(wsA), facts('cur', current));
  store.set(MEMORY_QUARANTINE_KEY, facts('old', legacy));
  return memorySnapshot(wsA);
}

describe('legacy import cap preflight (.30.1 P0-2)', () => {
  it('100 current + 1 legacy: imports 0, evicts nothing, overflow stays quarantined', async () => {
    const view = await seedImport(100, 1);
    expect(view.legacyImport).toMatchObject({ current: 100, cap: 100, quarantined: 1, willImport: 0, overflow: 1 });
    const result = await memoryImportLegacy(view, wsA);
    expect(result.imported).toBe(0);
    expect(result.overflow).toBe(1);
    expect(result.facts.map(f => f.id)).toEqual(facts('cur', 100).map(f => f.id));
    expect(result.legacyCount).toBe(1);
  });

  it('1 current + 100 legacy (Codex .30 repro): original kept, 99 imported, 1 stays quarantined', async () => {
    const view = await seedImport(1, 100);
    expect(view.legacyImport).toMatchObject({ current: 1, quarantined: 100, willImport: 99, overflow: 1 });
    const result = await memoryImportLegacy(view, wsA);
    expect(result.imported).toBe(99);
    expect(result.facts).toHaveLength(100);
    expect(result.facts[0].id).toBe('cur0');
    expect(result.legacyCount).toBe(1);
    const quarantined = store.get(MEMORY_QUARANTINE_KEY) as Array<{ id: string }>;
    expect(quarantined.map(f => f.id)).toEqual(['old99']);
  });

  it('99 current + 2 legacy: imports 1, overflow 1; then erase + re-import moves the rest', async () => {
    const view = await seedImport(99, 2);
    expect(view.legacyImport).toMatchObject({ willImport: 1, overflow: 1 });
    const result = await memoryImportLegacy(view, wsA);
    expect(result.imported).toBe(1);
    expect(result.facts).toHaveLength(100);
    expect(result.legacyCount).toBe(1);
  });

  it('2 current + 99 legacy: imports 98, overflow 1, no eviction', async () => {
    const view = await seedImport(2, 99);
    expect(view.legacyImport).toMatchObject({ willImport: 98, overflow: 1 });
    const result = await memoryImportLegacy(view, wsA);
    expect(result.imported).toBe(98);
    expect(result.facts.slice(0, 2).map(f => f.id)).toEqual(['cur0', 'cur1']);
    expect(result.legacyCount).toBe(1);
  });

  it('duplicates by ID and by text are skipped and counted, quarantine cleared', async () => {
    store.set(memoryKeyForWorkspace(wsA), [fact('kept fact', 'k1')]);
    store.set(MEMORY_QUARANTINE_KEY, [
      fact('different text same id', 'k1'),
      fact('kept fact', 'other-id'),
      fact('fresh legacy fact', 'f1'),
      fact('fresh legacy fact', 'f2'),
    ]);
    const view = await memorySnapshot(wsA);
    expect(view.legacyImport).toMatchObject({
      quarantined: 4,
      duplicates: 3,
      importable: 1,
      willImport: 1,
      overflow: 0,
    });
    const result = await memoryImportLegacy(view, wsA);
    expect(result).toMatchObject({ imported: 1, duplicatesSkipped: 3, overflow: 0, legacyCount: 0 });
    expect(result.facts.map(f => f.id)).toEqual(['k1', 'f1']);
    expect(store.has(MEMORY_QUARANTINE_KEY)).toBe(false);
  });

  it('restart between workspace write and quarantine rewrite: retry dedupes, imports nothing twice', async () => {
    const view = await seedImport(98, 5);
    const originalQuarantine = structuredClone(store.get(MEMORY_QUARANTINE_KEY));
    const first = await memoryImportLegacy(view, wsA);
    expect(first).toMatchObject({ imported: 2, overflow: 3 });
    // Simulate crash after the workspace write, before quarantine rewrite.
    store.set(MEMORY_QUARANTINE_KEY, originalQuarantine);
    const retry = await memoryImportLegacy(await memorySnapshot(wsA), wsA);
    expect(retry).toMatchObject({ imported: 0, duplicatesSkipped: 2, overflow: 3, legacyCount: 3 });
    expect(retry.facts).toHaveLength(100);
    expect(new Set(retry.facts.map(f => f.id)).size).toBe(100);
  });

  it('quota failure on the workspace write leaves quarantine and current facts untouched; retry works', async () => {
    const view = await seedImport(1, 3);
    failSetForKey = memoryKeyForWorkspace(wsA);
    await expect(memoryImportLegacy(view, wsA)).rejects.toThrow(/QUOTA/);
    expect((store.get(MEMORY_QUARANTINE_KEY) as unknown[]).length).toBe(3);
    expect((store.get(memoryKeyForWorkspace(wsA)) as unknown[]).length).toBe(1);
    failSetForKey = null;
    const retry = await memoryImportLegacy(await memorySnapshot(wsA), wsA);
    expect(retry).toMatchObject({ imported: 3, overflow: 0, legacyCount: 0 });
    expect(retry.facts).toHaveLength(4);
  });

  it('add at the cap refuses instead of evicting the oldest fact', async () => {
    const view = await seedImport(100, 0);
    await expect(memoryAdd(view, wsA, fact('one too many', 'x1'))).rejects.toThrow(/full/);
    await expect(addMemoryFact(fact('one too many', 'x1'), wsA)).rejects.toThrow(/full/);
    expect((await memorySnapshot(wsA)).facts.map(f => f.id)).toEqual(facts('cur', 100).map(f => f.id));
  });
});

const makeWatch = (id: string): WatchRecipe => {
  const valid = validateWatchInput({
    name: id,
    url: 'https://example.com/product',
    condition: { kind: 'price-below', threshold: 700, currency: 'INR' },
    intervalMinutes: 15,
    lifetimeDays: 2,
    maxRuns: 20,
  });
  if (!valid.ok) throw new Error(valid.error);
  return newWatch(valid.input, Date.now(), id);
};
const notice = (watchId: string): WatchNotice => ({
  id: `notice-${watchId}-1-triggered`,
  watchId,
  watchName: watchId,
  kind: 'triggered',
  title: `watch ${watchId}`,
  detail: 'triggered',
  at: Date.now(),
  read: false,
});

describe('watch workspace partitioning (.30.1 P1-3)', () => {
  it('A-B-A: B sees none of A watches/notices; A partition intact on return', async () => {
    await signIn('a@example.test');
    await upsertWatch(makeWatch('watch-a'));
    await addWatchNotices([notice('watch-a')]);
    expect((await listWatches()).map(w => w.id)).toEqual(['watch-a']);
    expect(await listWatchNotices()).toHaveLength(1);

    await signIn('b@example.test');
    expect(await listWatches()).toEqual([]);
    expect(await listWatchNotices()).toEqual([]);
    await upsertWatch(makeWatch('watch-b'));
    expect((await listWatches()).map(w => w.id)).toEqual(['watch-b']);
    // Clearing B notices must not touch A notices.
    await clearWatchNotices();

    await signIn('a@example.test');
    expect((await listWatches()).map(w => w.id)).toEqual(['watch-a']);
    expect((await listWatchNotices()).map(n => n.watchId)).toEqual(['watch-a']);

    await signOut();
    expect(await listWatches()).toEqual([]);
    expect(await listWatchNotices()).toEqual([]);
  });

  it('legacy profile-wide watches are local-only: never shown to A or B, never claimed', async () => {
    store.set(WATCHES_KEY, [makeWatch('legacy-watch')]);
    await signIn('a@example.test');
    expect(await listWatches()).toEqual([]);
    await signIn('b@example.test');
    expect(await listWatches()).toEqual([]);
    await signOut();
    expect((await listWatches()).map(w => w.id)).toEqual(['legacy-watch']);
  });

  it('stale whole-array write and foreign notices fail closed after a switch', async () => {
    await signIn('a@example.test');
    await upsertWatch(makeWatch('watch-a'));
    const aWatches = await listWatches();
    await signIn('b@example.test');
    // Write captured under A, executed under B: refused both by epoch
    // (no B list yet) and, after a B list, by foreign watch IDs.
    await expect(writeWatches(aWatches)).rejects.toThrow(/account changed|different account/);
    expect(await listWatches()).toEqual([]);
    await expect(writeWatches(aWatches)).rejects.toThrow(/different account/);
    expect(await listWatches()).toEqual([]);
    // A notice for A's watch arriving under B is dropped.
    await addWatchNotices([notice('watch-a')]);
    expect(await listWatchNotices()).toEqual([]);
    // Upserting A's watch ID under B is refused.
    await expect(upsertWatch(makeWatch('watch-a'))).rejects.toThrow(/different account/);
    expect(await listWatches()).toEqual([]);
  });

  it('resolveWatchWorkspace fails closed on unbound/mismatched tokens', () => {
    expect(resolveWatchWorkspace(null)).toBe('local-only');
    expect(resolveWatchWorkspace({ token: 't', serverUrl: SERVER, email: 'a@example.test' })).toBe('local-only');
    expect(
      resolveWatchWorkspace({
        token: 't',
        serverUrl: SERVER,
        email: 'b@example.test',
        tokenServerUrl: SERVER,
        tokenEmail: 'a@example.test',
      }),
    ).toBe('local-only');
    expect(
      resolveWatchWorkspace({
        token: 't',
        serverUrl: SERVER,
        email: 'A@Example.Test',
        tokenServerUrl: SERVER,
        tokenEmail: 'a@example.test',
        principalId: principalOf('a@example.test'),
        tokenPrincipalId: principalOf('a@example.test'),
      }),
    ).toBe(wsA);
    // Same email, different principal lifetime (recreated account): a
    // different partition that inherits nothing (.30.2).
    expect(memoryWorkspaceForOwner(SERVER, 'a@example.test', 'acct-a2-12345678')).not.toBe(wsA);
  });
});

describe('history workspace selection (.30.1 P1-3)', () => {
  it('legacy quarantined until explicit claim; B holds back, A again includes; B apply held back; stale refused', async () => {
    const { db } = await import('../db');
    const database = await db();
    const at = new Date().toISOString();
    await database.put('conversations', {
      id: 'c-scope-1',
      title: 'A private chat',
      createdAt: at,
      updatedAt: at,
      leafId: 'e-scope-1',
      mode: 'ask',
      tabs: [],
      status: 'done',
    });
    await database.put('entries', {
      id: 'e-scope-1',
      parentId: null,
      conversationId: 'c-scope-1',
      at,
      type: 'message',
      message: { role: 'user', parts: [{ type: 'text', text: 'secret A history' }] },
    } as never);

    await signIn('a@example.test');
    // .30.2: unowned legacy is quarantined, never claimed by the first
    // collector; only the explicit claim assigns it.
    const quarantined = (await collectCategory('history', wsA))!;
    expect(quarantined.summary).toMatch(/0 conversation\(s\)/);
    expect(quarantined.summary).toMatch(/1 legacy conversation\(s\) quarantined/);
    expect(quarantined.plaintext).not.toContain('secret A history');
    const { claimQuarantinedConversations } = await import('../conversations');
    expect(await claimQuarantinedConversations(wsA)).toBe(1);
    const collectedA = (await collectCategory('history', wsA))!;
    expect(collectedA.summary).toMatch(/1 conversation\(s\)/);
    expect(collectedA.plaintext).toContain('secret A history');

    await signIn('b@example.test');
    const collectedB = (await collectCategory('history', wsB))!;
    expect(collectedB.summary).toMatch(/0 conversation\(s\)/);
    expect(collectedB.summary).toMatch(/1 conversation\(s\) held back/);
    expect(collectedB.plaintext).not.toContain('secret A history');
    expect(collectedB.plaintext).not.toContain('A private chat');
    // Applying A's history under B: held back, local row untouched.
    const appliedB = await applyCategory('history', collectedA.plaintext, wsB);
    expect(appliedB).toMatch(/held back/);
    expect((await database.get('conversations', 'c-scope-1'))?.title).toBe('A private chat');
    // Stale workspace collect/apply under B fail closed.
    await expect(collectCategory('history', wsA)).rejects.toThrow(/changed since/);
    await expect(applyCategory('history', collectedA.plaintext, wsA)).rejects.toThrow(/changed since/);

    await signIn('a@example.test');
    const recollectedA = (await collectCategory('history', wsA))!;
    expect(recollectedA.summary).toMatch(/1 conversation\(s\)/);
    expect(recollectedA.summary).not.toMatch(/quarantined|held back/);
    expect(recollectedA.plaintext).toContain('secret A history');
  });
});

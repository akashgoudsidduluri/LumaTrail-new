// .28 A1: cross-tab memory resurrection (Codex .27 P0 B) regression tests.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { newMemoryFact } from '@src/lumatrail/long-term-memory';
import {
  memoryAdd,
  memoryEdit,
  memoryErase,
  memoryExport,
  memoryKeyForWorkspace,
  memorySnapshot,
} from '../long-term-memory';
import { bumpWipeEpoch } from '../generation';

const store = new Map<string, unknown>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => ({ [key]: structuredClone(store.get(key)) }),
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
        },
        remove: async (key: string) => void store.delete(key),
        clear: async () => store.clear(),
      },
    },
  });
});

const fact = (text: string, id: string) =>
  newMemoryFact({ text, source: 'user-entered', scope: 'global', ttlMs: 86400000 }, { id });
const storedTexts = () =>
  ((store.get(memoryKeyForWorkspace('local-only')) as Array<{ text: string }> | undefined) ?? []).map(f => f.text);

describe('memory worker commands (.28 A1)', () => {
  it('stale edit after wipe restores nothing, including the untouched fact', async () => {
    const view = await memorySnapshot('local-only');
    await memoryAdd(view, 'local-only', fact('I prefer short answers', 'a'));
    const view2 = await memorySnapshot('local-only');
    await memoryAdd(view2, 'local-only', fact('I study marine ecology', 'b'));
    const stale = await memorySnapshot('local-only');
    // Delete everything in another tab: epoch bump + storage clear.
    bumpWipeEpoch();
    store.clear();
    await expect(memoryEdit(stale, 'local-only', 'a', 1, 'I prefer concise answers')).rejects.toThrow(/out of date/);
    expect(storedTexts()).toEqual([]);
    await expect(memoryErase(stale, 'local-only', 'b', 1)).rejects.toThrow(/out of date/);
    await expect(memoryExport(stale, 'local-only', 'test')).rejects.toThrow(/out of date/);
    await expect(memoryAdd(stale, 'local-only', fact('stale add', 'c'))).rejects.toThrow(/out of date/);
    expect(storedTexts()).toEqual([]);
    // Fresh view can add successfully.
    const fresh = await memorySnapshot('local-only');
    const after = await memoryAdd(fresh, 'local-only', fact('fresh fact', 'd'));
    expect(after.facts.map(f => f.text)).toEqual(['fresh fact']);
  });

  it('rejects wrong workspace, missing ID (no upsert) and version conflicts', async () => {
    const view = await memorySnapshot('local-only');
    await memoryAdd(view, 'local-only', fact('one', 'a'));
    const v = await memorySnapshot('local-only');
    await expect(memoryEdit(v, 'sync:other@example.test', 'a', 1, 'x')).rejects.toThrow(/different workspace/);
    await expect(
      memoryEdit({ generation: v.generation, workspace: 'sync:x' }, 'local-only', 'a', 1, 'x'),
    ).rejects.toThrow(/different workspace/);
    await expect(memoryEdit(v, 'local-only', 'missing', 1, 'x')).rejects.toThrow(/no longer exists/);
    await expect(memoryEdit(v, 'local-only', '', 1, 'x')).rejects.toThrow(/Missing fact ID/);
    await expect(memoryEdit(v, 'local-only', 'a', 99, 'x')).rejects.toThrow(/changed since/);
    expect(storedTexts()).toEqual(['one']);
    const edited = await memoryEdit(v, 'local-only', 'a', 1, 'one edited');
    expect(edited.facts[0]).toMatchObject({ text: 'one edited', version: 2 });
    // Unrelated deleted row stays deleted after editing another.
    const v2 = await memorySnapshot('local-only');
    await memoryAdd(v2, 'local-only', fact('two', 'b'));
    const v3 = await memorySnapshot('local-only');
    await memoryErase(v3, 'local-only', 'b', 1);
    const v4 = await memorySnapshot('local-only');
    await memoryEdit(v4, 'local-only', 'a', 2, 'one again');
    expect(storedTexts()).toEqual(['one again']);
    const exported = await memoryExport(await memorySnapshot('local-only'), 'local-only', 'test');
    expect(exported.markdown).toContain('one again');
    expect(exported.markdown).not.toContain('two');
  });
});

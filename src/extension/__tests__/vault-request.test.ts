import 'fake-indexeddb/auto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Regression (.25 Phase 1A, packaged two-tab wipe): Tab A opens the vault
// editor, Tab B deletes everything, Tab A saves — the old vault must not
// return. The worker is sole writer; editors echo their generation and
// stale generations are rejected for put/remove/erase/unlock/login ops.
const data: Record<string, unknown> = {};
const sessionData: Record<string, unknown> = {};
const area = (bag: Record<string, unknown>) => ({
  get: vi.fn(async (keys: string | string[] | null) => {
    if (keys === null) return { ...bag };
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter(k => k in bag).map(k => [k, structuredClone(bag[k])]));
  }),
  set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(bag, structuredClone(items))),
  remove: vi.fn(async (keys: string | string[]) => {
    for (const k of Array.isArray(keys) ? keys : [keys]) delete bag[k];
  }),
  clear: vi.fn(async () => {
    for (const k of Object.keys(bag)) delete bag[k];
  }),
  onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
});

import type * as HandlerModule from '../vault-request';
import type * as EraseModule from '../erase-all';
type Handler = typeof HandlerModule;
type Erase = typeof EraseModule;
let handle: Handler['handleVaultRequest'];
let eraseAllLocalData: Erase['eraseAllLocalData'];
const PASS = 'synthetic-passphrase';

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    storage: { local: area(data), session: area(sessionData) },
    alarms: { getAll: vi.fn(async () => []), clear: vi.fn(async () => true) },
    notifications: { getAll: vi.fn(async () => ({})), clear: vi.fn(async () => true) },
    runtime: { getURL: (p: string) => p, id: 'test-extension' },
  });
  ({ handleVaultRequest: handle } = await import('../vault-request'));
  ({ eraseAllLocalData } = await import('../erase-all'));
});
beforeEach(async () => {
  await handle({ op: 'lock' }).catch(() => undefined);
  for (const k of Object.keys(data)) delete data[k];
  for (const k of Object.keys(sessionData)) delete sessionData[k];
});

describe('worker sole vault writer (.25 A)', () => {
  it('two-tab wipe: stale editor cannot resurrect; fresh vault holds only new entries', async () => {
    const created = await handle({ op: 'create', passphrase: PASS });
    const staleGeneration = created.generation as string;
    expect(staleGeneration).toBeTruthy();
    await handle({ op: 'put', name: 'before-wipe', value: 'synthetic-old', generation: staleGeneration });
    expect((data['lt.vault.v1'] as { entryNames: string[] }).entryNames).toEqual(['before-wipe']);

    // Tab B: delete everything.
    await eraseAllLocalData();
    expect(data['lt.vault.v1']).toBeUndefined();
    const afterWipe = await handle({ op: 'status' });
    expect(afterWipe).toMatchObject({ exists: false, unlocked: false, generation: null });

    // Tab A (stale editor) saves: rejected, nothing returns.
    await expect(
      handle({ op: 'put', name: 'after-wipe', value: 'synthetic-new', generation: staleGeneration }),
    ).rejects.toThrow(/stale|erased|generation|locked/i);
    expect(data['lt.vault.v1']).toBeUndefined();

    // Fresh creation contains only newly added entries.
    const fresh = await handle({ op: 'create', passphrase: PASS });
    const freshGeneration = fresh.generation as string;
    expect(freshGeneration).not.toBe(staleGeneration);
    await expect(
      handle({ op: 'put', name: 'before-wipe', value: 'synthetic-old', generation: staleGeneration }),
    ).rejects.toThrow(/stale|generation/i);
    await expect(handle({ op: 'erase', generation: staleGeneration })).rejects.toThrow(/stale|generation/i);
    await handle({ op: 'put', name: 'after-wipe', value: 'synthetic-new', generation: freshGeneration });
    expect((data['lt.vault.v1'] as { entryNames: string[] }).entryNames).toEqual(['after-wipe']);

    // After a worker restart the session is locked; stale unlock rejected,
    // fresh unlock with the current generation works.
    await handle({ op: 'lock' });
    await expect(handle({ op: 'unlock', passphrase: PASS, generation: staleGeneration })).rejects.toThrow(
      /stale|generation/i,
    );
    const unlocked = await handle({ op: 'unlock', passphrase: PASS, generation: freshGeneration });
    expect(unlocked).toMatchObject({ exists: true, unlocked: true, names: ['after-wipe'] });
  });

  it('mutations without a generation are refused', async () => {
    await handle({ op: 'create', passphrase: PASS });
    await expect(handle({ op: 'put', name: 'x', value: 'y' })).rejects.toThrow(/generation/i);
    await expect(handle({ op: 'erase' })).rejects.toThrow(/generation/i);
    expect(data['lt.vault.v1']).toBeDefined();
  });
});

describe('redacted export scrub (.31 P1-05)', () => {
  it('no vault: returns the redacted string member, secrets removed', async () => {
    const reply = await handle({ op: 'scrub', text: 'note password: hunter2secret and key sk-1234567890abcdefghij' });
    expect(reply.ok).toBe(true);
    expect(typeof reply.text).toBe('string');
    expect(reply.text as string).not.toContain('hunter2secret');
    expect(reply.text as string).not.toContain('sk-1234567890abcdefghij');
  });
  it('locked vault: distinct vault-locked code, no text', async () => {
    const created = await handle({ op: 'create', passphrase: PASS });
    await handle({ op: 'put', name: 'k', value: 'synthetic-vault-value', generation: created.generation as string });
    await handle({ op: 'lock' });
    const reply = await handle({ op: 'scrub', text: 'synthetic-vault-value' });
    expect(reply).toMatchObject({ ok: false, code: 'vault-locked' });
    expect(reply.text).toBeUndefined();
  });
  it('unlocked vault: vault values scrubbed from string reply', async () => {
    const created = await handle({ op: 'create', passphrase: PASS });
    await handle({ op: 'put', name: 'k', value: 'synthetic-vault-value', generation: created.generation as string });
    const reply = await handle({ op: 'scrub', text: 'x synthetic-vault-value y' });
    expect(typeof reply.text).toBe('string');
    expect(reply.text as string).not.toContain('synthetic-vault-value');
  });
});

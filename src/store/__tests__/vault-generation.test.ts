import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { decryptVault, encryptVault } from '@src/lumatrail/vault';

// Regression (.25 Phase 1A): a stale unlocked session (second Settings tab)
// must never rewrite the vault after a wipe, nor overwrite a fresh vault
// created after the wipe. The worker session is generation-bound to the
// stored record; a missing or different-generation record rejects the
// mutation and locks the stale session.
const data: Record<string, unknown> = {};
const area = {
  get: vi.fn(async (keys: string | string[] | null) => {
    if (keys === null) return { ...data };
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter(k => k in data).map(k => [k, data[k]]));
  }),
  set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(data, items)),
  remove: vi.fn(async (keys: string | string[]) => {
    for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
  }),
  clear: vi.fn(async () => {
    for (const k of Object.keys(data)) delete data[k];
  }),
  onChanged: { addListener: vi.fn() },
};

import type * as VaultStoreModule from '../vault';
type VaultStore = typeof VaultStoreModule;
let store: VaultStore;
const FAST = 1_000;
const PASS = 'synthetic-passphrase';

beforeAll(async () => {
  vi.stubGlobal('chrome', { storage: { local: area, session: area } });
  store = await import('../vault');
});
beforeEach(async () => {
  for (const k of Object.keys(data)) delete data[k];
  store.lockVault();
});

async function seedUnlocked(entries: Record<string, string>) {
  const record = await encryptVault(PASS, entries, { iterations: FAST });
  data[store.VAULT_STORAGE_KEY] = record;
  await store.unlockVault(PASS);
  return record;
}

describe('vault generation binding (.25 A)', () => {
  it('stale session cannot resurrect the vault after the record is wiped', async () => {
    await seedUnlocked({ 'before-wipe': 'synthetic-old' });
    // Delete everything in another tab: record gone, this session still unlocked.
    delete data[store.VAULT_STORAGE_KEY];
    await expect(store.vaultPut('after-wipe', 'synthetic-new')).rejects.toThrow(/erased|stale|generation/i);
    expect(data[store.VAULT_STORAGE_KEY]).toBeUndefined();
    expect(store.vaultSession.unlocked).toBe(false);
  });

  it('stale session cannot overwrite a fresh vault created after the wipe', async () => {
    await seedUnlocked({ 'before-wipe': 'synthetic-old' });
    const fresh = await encryptVault('fresh-passphrase', { 'fresh-only': 'synthetic-fresh' }, { iterations: FAST });
    data[store.VAULT_STORAGE_KEY] = fresh;
    await expect(store.vaultPut('after-wipe', 'synthetic-new')).rejects.toThrow(/erased|stale|generation/i);
    expect(data[store.VAULT_STORAGE_KEY]).toBe(fresh);
    expect(store.vaultSession.unlocked).toBe(false);
    await expect(store.vaultRemove('fresh-only')).rejects.toThrow();
    expect(data[store.VAULT_STORAGE_KEY]).toBe(fresh);
  });

  it('fresh creation after wipe contains only newly added entries', async () => {
    await seedUnlocked({ 'before-wipe': 'synthetic-old' });
    await store.eraseVault();
    expect(data[store.VAULT_STORAGE_KEY]).toBeUndefined();
    await store.createVault(PASS);
    await store.vaultPut('after-wipe', 'synthetic-new');
    const record = await store.readVaultRecord();
    expect(record?.entryNames).toEqual(['after-wipe']);
    await expect(decryptVault(record!, PASS)).resolves.toEqual({ 'after-wipe': 'synthetic-new' });
  });

  it('generation is stable across put/remove and stamped for legacy records', async () => {
    const seeded = await seedUnlocked({ a: '1' });
    expect(typeof seeded.generation).toBe('string');
    await store.vaultPut('b', '2');
    const afterPut = await store.readVaultRecord();
    expect(afterPut?.generation).toBe(seeded.generation);
    await store.vaultRemove('a');
    expect((await store.readVaultRecord())?.generation).toBe(seeded.generation);

    // Legacy record without a generation: first mutation stamps one, then stable.
    store.lockVault();
    const legacy = { ...(await encryptVault(PASS, { x: '1' }, { iterations: FAST })) } as Record<string, unknown>;
    delete legacy.generation;
    data[store.VAULT_STORAGE_KEY] = legacy;
    await store.unlockVault(PASS);
    await store.vaultPut('y', '2');
    const stamped = (await store.readVaultRecord())?.generation;
    expect(typeof stamped).toBe('string');
    await store.vaultPut('z', '3');
    expect((await store.readVaultRecord())?.generation).toBe(stamped);
  });

  it('create refuses to overwrite a vault that appeared meanwhile', async () => {
    const fresh = await encryptVault(PASS, { only: 'synthetic' }, { iterations: FAST });
    data[store.VAULT_STORAGE_KEY] = fresh;
    await expect(store.createVault(PASS)).rejects.toThrow(/already exists/i);
    expect(data[store.VAULT_STORAGE_KEY]).toBe(fresh);
  });
});

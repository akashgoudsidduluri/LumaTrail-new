// .30.11 principal/export binding: reads never mint or persist the
// local principal (a refresh after Delete everything must not
// recreate lt.localPrincipal.v1 or fail the wipe verify), creation
// ensures an exact local partition, minting is suppressed during
// the wipe window, and an export owner is current only while that
// principal is still signed in.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOCAL_PRINCIPAL_KEY,
  currentPrincipal,
  ensurePrincipal,
  forgetLocalPrincipalCache,
  principalStillCurrent,
  suppressLocalPrincipalMint,
} from '../principal';

const store = new Map<string, unknown>();
const syncConfig = (accountId: string, email: string) => ({
  token: 'tok',
  serverUrl: 'https://sync.example.com',
  email,
  tokenServerUrl: 'https://sync.example.com',
  tokenEmail: email,
  tokenPrincipalId: accountId,
  principalId: accountId,
});
const A = 'sync:https://sync.example.com|acct:acct-a-12345678';
const B = 'sync:https://sync.example.com|acct:acct-b-12345678';

beforeEach(() => {
  store.clear();
  forgetLocalPrincipalCache();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string | string[] | null) => {
          if (key === null) return Object.fromEntries(store);
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.filter(k => store.has(k)).map(k => [k, store.get(k)]));
        },
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) store.set(k, v);
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
        },
        clear: async () => store.clear(),
        onChanged: { addListener: vi.fn() },
      },
    },
  });
});

describe('no-mint reads (.30.11)', () => {
  it('currentPrincipal after a wipe mints nothing and persists nothing', async () => {
    expect(await currentPrincipal()).toBe('local-only');
    expect(store.has(LOCAL_PRINCIPAL_KEY)).toBe(false);
    expect(await currentPrincipal()).toBe('local-only');
    expect(store.has(LOCAL_PRINCIPAL_KEY)).toBe(false);
  });

  it('ensurePrincipal mints once, persists, and reads then return it', async () => {
    const ensured = await ensurePrincipal();
    expect(ensured).toMatch(/^local:[A-Za-z0-9-]{8,}$/);
    expect(store.get(LOCAL_PRINCIPAL_KEY)).toBe(ensured.slice('local:'.length));
    expect(await currentPrincipal()).toBe(ensured);
    expect(await ensurePrincipal()).toBe(ensured);
  });

  it('export owner is current only while that principal is signed in', async () => {
    store.set('lt.sync.v1', syncConfig('acct-a-12345678', 'a@example.com'));
    expect(await currentPrincipal()).toBe(A);
    expect(await principalStillCurrent(A)).toBe(true);
    // Late export reply lands after the switch to B: not current.
    store.set('lt.sync.v1', syncConfig('acct-b-12345678', 'b@example.com'));
    expect(await principalStillCurrent(A)).toBe(false);
    expect(await principalStillCurrent(B)).toBe(true);
    expect(await principalStillCurrent('')).toBe(false);
  });

  it('legacy local-only export stays downloadable by the exact local principal', async () => {
    const ensured = await ensurePrincipal();
    expect(await principalStillCurrent('local-only')).toBe(true);
    expect(await principalStillCurrent(ensured)).toBe(true);
    expect(await principalStillCurrent('local:99999999-8888-4777-8666-555555555555')).toBe(false);
  });

  it('minting is suppressed during the wipe window (delete stays complete)', async () => {
    suppressLocalPrincipalMint(60);
    expect(await ensurePrincipal()).toBe('local-only');
    expect(store.has(LOCAL_PRINCIPAL_KEY)).toBe(false);
    expect(await currentPrincipal()).toBe('local-only');
    expect(store.has(LOCAL_PRINCIPAL_KEY)).toBe(false);
    await new Promise(r => setTimeout(r, 80));
    const ensured = await ensurePrincipal();
    expect(ensured).toMatch(/^local:/);
    expect(store.has(LOCAL_PRINCIPAL_KEY)).toBe(true);
  });
});

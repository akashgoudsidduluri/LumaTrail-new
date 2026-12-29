import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// .31 P2-02: new keys default to session scope; profile-wide only on
// explicit choice; saving in one scope removes the other plain copy.
const local: Record<string, unknown> = {};
const session: Record<string, unknown> = {};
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

import type * as SettingsModule from '../settings';
let settings: typeof SettingsModule;

beforeAll(async () => {
  vi.stubGlobal('chrome', { storage: { local: area(local), session: area(session) } });
  settings = await import('../settings');
});
beforeEach(() => {
  for (const k of Object.keys(local)) delete local[k];
  for (const k of Object.keys(session)) delete session[k];
});

describe('provider key scope (.31 P2-02)', () => {
  it('default save is session-only, nothing profile-wide', async () => {
    expect(settings.DEFAULT_KEY_SCOPE).toBe('session');
    await settings.saveProviderKey('p1', 'synthetic-session-key');
    expect(session['nb.keys.session']).toEqual({ p1: 'synthetic-session-key' });
    expect(local['nb.keys']).toEqual({});
    expect(await settings.providerKeys()).toEqual({ p1: 'synthetic-session-key' });
    expect(await settings.keyScopeOf('p1')).toBe('session');
  });
  it('explicit profile choice persists profile-wide and clears session copy', async () => {
    await settings.saveProviderKey('p1', 'synthetic-session-key');
    await settings.saveProviderKey('p1', 'synthetic-profile-key', 'profile');
    expect(local['nb.keys']).toEqual({ p1: 'synthetic-profile-key' });
    expect(session['nb.keys.session']).toEqual({});
    expect(await settings.keyScopeOf('p1')).toBe('profile');
    // Re-saving with the default moves it back out of profile storage.
    await settings.saveProviderKey('p1', 'synthetic-session-2');
    expect(local['nb.keys']).toEqual({});
    expect(await settings.keyScopeOf('p1')).toBe('session');
  });
  it('remove clears both scopes; legacy profile keys still resolve', async () => {
    local['nb.keys'] = { legacy: 'synthetic-legacy' };
    expect((await settings.providerKeys()).legacy).toBe('synthetic-legacy');
    await settings.saveProviderKey('p2', 'synthetic-x');
    await settings.removeProviderKey('p2');
    await settings.removeProviderKey('legacy');
    expect(await settings.providerKeys()).toEqual({});
    expect(await settings.keyScopeOf('p2')).toBeNull();
  });
});

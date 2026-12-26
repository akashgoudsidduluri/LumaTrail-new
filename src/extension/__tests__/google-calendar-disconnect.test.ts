import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  clientId: 'client-1',
  tokens: null as null | { accessToken: string; refreshToken?: string; expiresAt: number },
  unlocked: true,
}));
vi.mock('@src/store/google-calendar', () => ({
  calendarConnected: async () => !!store.tokens,
  clearCalendarTokens: async () => {
    if (!store.unlocked) return false;
    store.tokens = null;
    return true;
  },
  getCalendarClientId: async () => store.clientId,
  readCalendarTokens: () => store.tokens,
  setCalendarClientId: async (id: string) => {
    store.clientId = id.trim();
  },
  writeCalendarTokens: async (t: typeof store.tokens) => {
    store.tokens = t;
  },
}));
vi.mock('@src/store/vault', () => ({
  vaultSession: {
    get unlocked() {
      return store.unlocked;
    },
  },
}));

import { disconnectGoogleCalendar } from '../google-calendar';
import type { CalendarDeps } from '../google-calendar';

const deps = (fetchFn: typeof fetch): CalendarDeps => ({
  fetchFn,
  launchAuth: async () => '',
  redirectUri: () => 'https://example.chromiumapp.org/',
});

beforeEach(() => {
  store.clientId = 'client-1';
  store.tokens = { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 };
  store.unlocked = true;
});

describe('calendar disconnect honesty (.24)', () => {
  it('locked vault: not disconnected, tokens remain, config cleared, no revoke call', async () => {
    store.unlocked = false;
    const fetchFn = vi.fn(async () => new Response('{}', { status: 200 }));
    const res = await disconnectGoogleCalendar(deps(fetchFn as never));
    expect(res.disconnected).toBe(false);
    expect(res.revokedRemote).toBe(false);
    expect(res.note).toContain('Not disconnected');
    expect(store.tokens).not.toBeNull();
    expect(store.clientId).toBe('');
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('unlocked: revokes, removes tokens, clears config', async () => {
    const fetchFn = vi.fn(async () => new Response('{}', { status: 200 }));
    const res = await disconnectGoogleCalendar(deps(fetchFn as never));
    expect(res).toMatchObject({ disconnected: true, revokedRemote: true });
    expect(store.tokens).toBeNull();
    expect(store.clientId).toBe('');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
  it('unlocked but revoke unconfirmed: local disconnect, honest note', async () => {
    const res = await disconnectGoogleCalendar(deps((async () => new Response('{}', { status: 500 })) as never));
    expect(res).toMatchObject({ disconnected: true, revokedRemote: false });
    expect(res.note).toContain('not confirmed');
    expect(store.tokens).toBeNull();
  });
});

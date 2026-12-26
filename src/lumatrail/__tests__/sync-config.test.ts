import { describe, expect, it } from 'vitest';
import {
  accountView,
  DEFAULT_GOOGLE_CLIENT_ID,
  DEFAULT_SYNC_SERVER_URL,
  googleSignInGate,
  isPrivateOrReservedHost,
  tokenBindingMatches,
  validateSyncServerUrl,
} from '../sync-config';

describe('sync server URL validation (.21)', () => {
  it('ships the hosted staging default; Google client ID not created yet (.26)', () => {
    expect(DEFAULT_SYNC_SERVER_URL).toBe('https://lumatrail-sync.onrender.com');
    expect(validateSyncServerUrl(DEFAULT_SYNC_SERVER_URL)).toMatchObject({ ok: true, local: false });
    expect(DEFAULT_GOOGLE_CLIENT_ID).toBe('');
  });
  it('accepts https remote and trims trailing slash', () => {
    expect(validateSyncServerUrl(' https://sync.example.com/ ')).toEqual({
      ok: true,
      url: 'https://sync.example.com',
      host: 'sync.example.com',
      local: false,
    });
  });
  it('accepts http localhost / 127.0.0.1 for dev', () => {
    expect(validateSyncServerUrl('http://localhost:8793').ok).toBe(true);
    expect(validateSyncServerUrl('http://127.0.0.1:8793').ok).toBe(true);
  });
  it('rejects remote http (plaintext passwords)', () => {
    const r = validateSyncServerUrl('http://sync.example.com');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/HTTPS/);
  });
  it('rejects empty, garbage, credentials, query', () => {
    expect(validateSyncServerUrl('')).toMatchObject({ ok: false, empty: true });
    expect(validateSyncServerUrl('not a url').ok).toBe(false);
    expect(validateSyncServerUrl('https://user:pass@sync.example.com').ok).toBe(false);
    expect(validateSyncServerUrl('https://sync.example.com/?x=1').ok).toBe(false);
    expect(validateSyncServerUrl('ftp://sync.example.com').ok).toBe(false);
  });
});

describe('google sign-in gate (.21)', () => {
  const methods = (configured: boolean) => ({ google: { configured }, magicLink: { configured: false } });
  it('enabled only with valid URL + client ID + server configured', () => {
    expect(
      googleSignInGate({ serverUrl: 'https://s.example.com', clientId: 'abc', methods: methods(true) }).enabled,
    ).toBe(true);
  });
  it('disabled with reason in every other state', () => {
    expect(googleSignInGate({ serverUrl: '', clientId: 'abc', methods: methods(true) }).enabled).toBe(false);
    expect(
      googleSignInGate({ serverUrl: 'http://s.example.com', clientId: 'abc', methods: methods(true) }).enabled,
    ).toBe(false);
    expect(
      googleSignInGate({ serverUrl: 'https://s.example.com', clientId: ' ', methods: methods(true) }).reason,
    ).toMatch(/client ID/);
    expect(
      googleSignInGate({ serverUrl: 'https://s.example.com', clientId: 'abc', methods: null, checking: true }).enabled,
    ).toBe(false);
    expect(
      googleSignInGate({
        serverUrl: 'https://s.example.com',
        clientId: 'abc',
        methods: null,
        methodsError: 'fetch failed',
      }).reason,
    ).toMatch(/fetch failed/);
    expect(
      googleSignInGate({ serverUrl: 'https://s.example.com', clientId: 'abc', methods: methods(false) }).reason,
    ).toMatch(/not configured on this server/);
  });
});

describe('account view selection (.21)', () => {
  it('connected + forceOpen shows connected view, never the login form', () => {
    expect(accountView({ connected: true, forceOpen: true, dismissed: true })).toBe('connected');
  });
  it('connected without forceOpen hides the card', () => {
    expect(accountView({ connected: true, forceOpen: false, dismissed: false })).toBe('hidden');
  });
  it('disconnected: forceOpen or undismissed first run shows sign-in', () => {
    expect(accountView({ connected: false, forceOpen: true, dismissed: true })).toBe('signin');
    expect(accountView({ connected: false, forceOpen: false, dismissed: false })).toBe('signin');
    expect(accountView({ connected: false, forceOpen: false, dismissed: true })).toBe('hidden');
    expect(accountView({ connected: false, forceOpen: false, dismissed: null })).toBe('hidden');
  });
});

describe('private/reserved sync hosts blocked (SSRF)', () => {
  it('blocks private, link-local, metadata, CGNAT, reserved literals', () => {
    for (const url of [
      'https://192.168.1.10',
      'https://10.0.0.5',
      'https://172.16.0.1',
      'https://169.254.169.254',
      'https://100.64.0.1',
      'https://0.0.0.0',
      'https://127.0.0.2',
      'https://[::1]/x',
      'https://[fe80::1]',
      'https://[fd00::1]',
      'https://[::ffff:7f00:1]',
      'https://foo.localhost',
      'https://nas.local',
      'https://db.internal',
    ])
      expect(validateSyncServerUrl(url).ok, url).toBe(url === 'https://[::1]/x');
  });
  it('allows public https and localhost dev, canonicalizes', () => {
    expect(validateSyncServerUrl('HTTPS://Sync.Example.COM:443/base/')).toMatchObject({
      ok: true,
      url: 'https://sync.example.com/base',
    });
    expect(validateSyncServerUrl('http://localhost:8793').ok).toBe(true);
    expect(validateSyncServerUrl('https://8.8.8.8').ok).toBe(true);
    // Exotic loopback spellings normalize to the allowed dev loopback.
    expect(validateSyncServerUrl('https://2130706433')).toMatchObject({ ok: true, url: 'https://127.0.0.1' });
    expect(isPrivateOrReservedHost('sync.example.com')).toBe(false);
  });
});

describe('token origin/account binding', () => {
  const binding = { serverUrl: 'https://sync.example.com', email: 'a@example.com' };
  it('matches only the exact server base + account', () => {
    expect(tokenBindingMatches(binding, 'https://sync.example.com/', 'A@example.com')).toBe(true);
    expect(tokenBindingMatches(binding, 'https://evil.example.com', 'a@example.com')).toBe(false);
    expect(tokenBindingMatches(binding, 'https://sync.example.com/other', 'a@example.com')).toBe(false);
    expect(tokenBindingMatches(binding, 'https://sync.example.com', 'b@example.com')).toBe(false);
    expect(tokenBindingMatches(null, 'https://sync.example.com')).toBe(false);
    expect(tokenBindingMatches({ serverUrl: '', email: '' }, 'https://sync.example.com')).toBe(false);
  });
});

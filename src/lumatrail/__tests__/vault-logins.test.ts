import { describe, expect, it } from 'vitest';
import {
  loginsForOrigin,
  maskUsername,
  maskedLogin,
  normalizeLoginOrigin,
  parseLogins,
  serializeLogins,
  validateLoginInput,
} from '../vault-logins';
import type { VaultLogin } from '../vault-logins';

const login: VaultLogin = {
  id: 'l1',
  origin: 'https://amazon.in',
  username: 'synthetic@example.test',
  password: 'synthetic-canary',
  permission: 'ask',
  createdAt: '2026-12-25T00:00:00Z',
  updatedAt: '2026-12-25T00:00:00Z',
};

describe('vault logins', () => {
  it('normalizes origins, HTTPS only except loopback', () => {
    expect(normalizeLoginOrigin('amazon.in')).toBe('https://amazon.in');
    expect(normalizeLoginOrigin('https://amazon.in/login?x=1')).toBe('https://amazon.in');
    expect(normalizeLoginOrigin('http://amazon.in')).toBeNull();
    expect(normalizeLoginOrigin('http://localhost:8787/page')).toBe('http://localhost:8787');
    expect(normalizeLoginOrigin('javascript:alert(1)')).toBeNull();
  });
  it('exact origin match only, no subdomain inheritance', () => {
    expect(loginsForOrigin([login], 'https://amazon.in/login')).toHaveLength(1);
    expect(loginsForOrigin([login], 'https://www.amazon.in/login')).toHaveLength(0);
    expect(loginsForOrigin([login], 'https://evil-amazon.in/')).toHaveLength(0);
    expect(loginsForOrigin([login], 'http://amazon.in/')).toHaveLength(0);
  });
  it('masks usernames and never exposes password in masked view', () => {
    expect(maskUsername('synthetic@example.test')).toBe('s***@example.test');
    expect(maskUsername('9705493428')).toBe('***28');
    expect(maskUsername('akash')).toBe('a***');
    expect(JSON.stringify(maskedLogin(login))).not.toContain('synthetic-canary');
  });
  it('validates input, permission defaults to ask', () => {
    expect(validateLoginInput({ origin: 'amazon.in', username: 'u', password: 'p' })).toMatchObject({
      ok: true,
      permission: 'ask',
    });
    expect(validateLoginInput({ origin: 'amazon.in', username: 'u', password: 'p', permission: 'auto' })).toMatchObject(
      {
        permission: 'auto',
      },
    );
    expect(validateLoginInput({ origin: 'http://x.com', username: 'u', password: 'p' }).ok).toBe(false);
    expect(validateLoginInput({ origin: 'amazon.in', username: '', password: 'p' }).ok).toBe(false);
  });
  it('round-trips and rejects malformed stored values', () => {
    expect(parseLogins(serializeLogins([login]))).toEqual([login]);
    expect(parseLogins(undefined)).toEqual([]);
    expect(parseLogins('not json')).toEqual([]);
    expect(parseLogins('[{"id":1}]')).toEqual([]);
  });
});

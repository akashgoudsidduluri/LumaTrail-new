import { describe, expect, it } from 'vitest';
import {
  buildGoogleSignInUrl,
  generateRecoveryKey,
  normalizeRecoveryKey,
  unwrapSyncPassphrase,
  validateRecoveryWrap,
  wrapSyncPassphrase,
} from '../auth';

describe('account auth helpers (synthetic)', () => {
  it('Google sign-in URL: openid scope + PKCE, bad client ID refused', () => {
    const url = new URL(
      buildGoogleSignInUrl({
        clientId: '123-abc.apps.googleusercontent.com',
        redirectUri: 'https://ext.chromiumapp.org/',
        state: 'st',
        codeChallenge: 'ch',
      }),
    );
    expect(url.searchParams.get('scope')).toBe('openid email profile');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(() => buildGoogleSignInUrl({ clientId: 'nope', redirectUri: 'x', state: 's', codeChallenge: 'c' })).toThrow(
      /client ID/,
    );
  });

  it('recovery key wraps/unwraps the sync passphrase; wrap hides it', async () => {
    const key = generateRecoveryKey();
    expect(key).toMatch(/^LT-[A-Z2-7]{4}(-[A-Z2-7]{1,4})+$/);
    const wrap = await wrapSyncPassphrase('synthetic-sync-passphrase', key);
    expect(JSON.stringify(wrap)).not.toContain('synthetic-sync-passphrase');
    expect(await unwrapSyncPassphrase(wrap, key)).toBe('synthetic-sync-passphrase');
    // Copying with different case/spacing still works.
    expect(await unwrapSyncPassphrase(wrap, key.toLowerCase().replaceAll('-', ' '))).toBe('synthetic-sync-passphrase');
  });

  it('wrong recovery key fails; short passphrase refused', async () => {
    const wrap = await wrapSyncPassphrase('synthetic-sync-passphrase', generateRecoveryKey());
    await expect(unwrapSyncPassphrase(wrap, generateRecoveryKey())).rejects.toThrow(/wrong recovery key/);
    await expect(wrapSyncPassphrase('short', generateRecoveryKey())).rejects.toThrow(/10/);
    expect(normalizeRecoveryKey('lt-abcd-2345')).toBe('ABCD2345');
  });
  it('recovery wrap schema: bad salt/iv/ciphertext refused before unwrap', async () => {
    const key = generateRecoveryKey();
    const wrap = await wrapSyncPassphrase('synthetic-sync-passphrase', key);
    expect(validateRecoveryWrap(wrap)).toEqual(wrap);
    expect(() => validateRecoveryWrap({ ...wrap, salt: 'c2FsdA==' })).toThrow(/recovery wrap/);
    expect(() => validateRecoveryWrap({ ...wrap, iv: 'aXY=' })).toThrow(/recovery wrap/);
    expect(() => validateRecoveryWrap({ ...wrap, ciphertext: '!!!' })).toThrow(/recovery wrap/);
    await expect(unwrapSyncPassphrase({ ...wrap, createdAt: 0 }, key)).rejects.toThrow(/recovery wrap/);
  });
});

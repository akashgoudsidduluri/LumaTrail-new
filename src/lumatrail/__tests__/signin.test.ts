import { describe, expect, it } from 'vitest';
import { maskAccount, ObservationSuspendedError, SignInTakeover, trustedOrigin } from '../signin';
import {
  LONG_TERM_MEMORY_ENABLED,
  MockProtectedStorage,
  PROTECTED_STORAGE_ENABLED,
  ProtectedStorageDisabledError,
} from '../protected-storage';

describe('trustedOrigin (P3)', () => {
  it('an HTTPS origin is verified, with credentials/path/query stripped', () => {
    expect(trustedOrigin('https://user:pass@Bank.Example:8443/login?next=/x#y')).toEqual({
      origin: 'https://bank.example:8443',
      scheme: 'https',
      host: 'bank.example:8443',
      verified: true,
      loopback: false,
    });
  });

  it('HTTP is never verified, including a localhost fixture (a simulation)', () => {
    expect(trustedOrigin('http://localhost:8787/lumatrail-signin.html')).toMatchObject({
      origin: 'http://localhost:8787',
      verified: false,
      loopback: true,
    });
    expect(trustedOrigin('http://bank.example/login')?.verified).toBe(false);
  });

  it('non-web or unparseable addresses show no origin at all', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'about:blank', 'not a url', '']) {
      expect(trustedOrigin(bad)).toBeNull();
    }
  });
});

describe('maskAccount (P3)', () => {
  it('masks the local part and keeps only the domain', () => {
    expect(maskAccount('akash.goud@example.com')).toBe('a***@example.com');
    expect(maskAccount('  Synthetic.User@Example.ORG ')).toBe('S***@example.org');
  });

  it('fully masks anything that is not a recognisable account', () => {
    for (const bad of ['hunter2', '@example.com', 'a@', 'a@localhost', '']) {
      expect(maskAccount(bad)).toBe('***');
    }
  });
});

describe('SignInTakeover observation suspension (P3, simulated)', () => {
  it('suspends observation from begin until Done, then resumes', () => {
    const takeover = new SignInTakeover('https://bank.example/login', { account: 'akash@example.com' });
    takeover.assertObservationAllowed();
    takeover.begin();
    expect(takeover.observationSuspended).toBe(true);
    expect(() => takeover.assertObservationAllowed()).toThrow(ObservationSuspendedError);
    takeover.resume();
    expect(takeover.state).toBe('resumed');
    takeover.assertObservationAllowed();
  });

  it('cancel ends the takeover without resuming the step', () => {
    const takeover = new SignInTakeover('http://localhost:8787/signin');
    takeover.begin();
    takeover.cancel();
    expect(takeover.state).toBe('cancelled');
    expect(() => takeover.resume()).toThrow();
    expect(() => takeover.begin()).toThrow();
  });

  it('card facts carry no secret and no unmasked account', () => {
    const takeover = new SignInTakeover('https://bank.example/login', { account: 'akash.goud@example.com' });
    const facts = takeover.cardFacts();
    expect(facts).toEqual({
      origin: 'https://bank.example',
      verified: true,
      loopback: false,
      maskedAccount: 'a***@example.com',
    });
    expect(JSON.stringify(facts)).not.toContain('akash.goud');
  });

  it('refuses to build a card for an address with no origin', () => {
    expect(() => new SignInTakeover('about:blank')).toThrow();
  });
});

describe('protected storage / memory gates (P2, simulated, disabled)', () => {
  it('both flags are false and every use is refused', () => {
    expect(PROTECTED_STORAGE_ENABLED).toBe(false);
    expect(LONG_TERM_MEMORY_ENABLED).toBe(false);
    const storage = new MockProtectedStorage();
    expect(storage.enabled).toBe(false);
    expect(() => storage.put('k', 'v')).toThrow(ProtectedStorageDisabledError);
    expect(() => storage.get('k')).toThrow(ProtectedStorageDisabledError);
    expect(() => storage.deleteWorkspace('w')).toThrow(ProtectedStorageDisabledError);
  });

  it('even a test-enabled instance stores nothing', () => {
    const storage = new MockProtectedStorage({ enabled: true });
    expect(() => storage.put('k', 'v')).toThrow(ProtectedStorageDisabledError);
    expect(storage.get('k')).toBeNull();
  });
});

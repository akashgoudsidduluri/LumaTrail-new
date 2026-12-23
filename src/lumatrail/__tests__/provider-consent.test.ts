import { describe, expect, it } from 'vitest';
import {
  ConsentRequiredError,
  SilentFallbackError,
  assertConsentCovers,
  assertNoSilentFallback,
  consentChangeReasons,
  createProviderGrant,
  needsNewConsent,
  recipientOrigin,
} from '../provider-consent';
import type { ProviderRequest } from '../provider-consent';

const grant = createProviderGrant({
  providerId: 'provider-a',
  baseUrl: 'https://api.example.com/v1',
  dataClasses: ['goal', 'messages', 'observations'],
  expiresAt: 10_000,
});

const request: ProviderRequest = {
  providerId: 'provider-a',
  baseUrl: 'https://api.example.com/v1/chat/completions',
  dataClasses: ['goal', 'messages'],
};

describe('recipientOrigin (§4: origin without credentials, path or query)', () => {
  it('strips credentials, path, query and fragment', () => {
    expect(recipientOrigin('https://user:secret@api.example.com:8443/v1/chat?key=abc#frag')).toBe(
      'https://api.example.com:8443',
    );
    expect(recipientOrigin('http://localhost:11434/api')).toBe('http://localhost:11434');
  });

  it('throws on invalid URLs and non-http(s) schemes', () => {
    expect(() => recipientOrigin('not a url')).toThrow(TypeError);
    expect(() => recipientOrigin('file:///etc/passwd')).toThrow(TypeError);
    expect(() => recipientOrigin('javascript:alert(1)')).toThrow(TypeError);
  });
});

describe('provider consent change detection (P1)', () => {
  it('screenshots are off by default in a new grant', () => {
    expect(grant.screenshotsAllowed).toBe(false);
    expect(grant.origin).toBe('https://api.example.com');
  });

  it('a covered request needs no new consent (path change on same origin is fine)', () => {
    expect(needsNewConsent(grant, request, 5_000)).toBe(false);
    expect(consentChangeReasons(grant, request, 5_000)).toEqual([]);
    expect(() => assertConsentCovers(grant, request, 5_000)).not.toThrow();
  });

  it('no grant at all needs consent', () => {
    expect(needsNewConsent(null, request, 5_000)).toBe(true);
    expect(consentChangeReasons(undefined, request, 5_000)).toEqual(['no-grant']);
  });

  it('changed provider or origin needs new consent', () => {
    expect(consentChangeReasons(grant, { ...request, providerId: 'provider-b' }, 5_000)).toContain('provider-changed');
    expect(consentChangeReasons(grant, { ...request, baseUrl: 'https://other.example.com/v1' }, 5_000)).toContain(
      'origin-changed',
    );
    expect(consentChangeReasons(grant, { ...request, baseUrl: 'http://api.example.com/v1' }, 5_000)).toContain(
      'origin-changed',
    );
  });

  it('widened data scope needs new consent', () => {
    expect(consentChangeReasons(grant, { ...request, dataClasses: ['goal', 'attachments'] }, 5_000)).toContain(
      'data-scope-widened',
    );
  });

  it('requesting screenshots needs new consent unless granted', () => {
    expect(consentChangeReasons(grant, { ...request, screenshots: true }, 5_000)).toContain('screenshots-not-granted');
    expect(consentChangeReasons(grant, { ...request, dataClasses: ['goal', 'screenshots'] }, 5_000)).toContain(
      'screenshots-not-granted',
    );
    const withShots = createProviderGrant({
      providerId: 'provider-a',
      baseUrl: 'https://api.example.com',
      dataClasses: ['goal'],
      screenshotsAllowed: true,
      expiresAt: 10_000,
    });
    expect(needsNewConsent(withShots, { ...request, dataClasses: ['goal'], screenshots: true }, 5_000)).toBe(false);
  });

  it('an expired grant needs new consent', () => {
    expect(consentChangeReasons(grant, request, 10_000)).toContain('grant-expired');
    expect(() => assertConsentCovers(grant, request, 10_000)).toThrow(ConsentRequiredError);
  });
});

describe('no silent fallback (B3)', () => {
  it('passes when the actual provider is the chosen one', () => {
    expect(() => assertNoSilentFallback('provider-a', 'provider-a')).not.toThrow();
  });

  it('throws on silent substitution', () => {
    expect(() => assertNoSilentFallback('provider-a', 'provider-b')).toThrow(SilentFallbackError);
  });
});

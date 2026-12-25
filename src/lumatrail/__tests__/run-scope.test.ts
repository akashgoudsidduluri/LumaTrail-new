import { describe, expect, it } from 'vitest';
import { assertModelCallInScope, createRunScope, OriginScope } from '../run-scope';
import { ConsentRequiredError, SilentFallbackError } from '../provider-consent';

// Two scripted endpoints (B3): only the chosen one may receive calls.
const ENDPOINT_A = { providerId: 'prov-a', model: 'model-a', baseUrl: 'https://a.example.com/v1' };
const ENDPOINT_B = { providerId: 'prov-b', model: 'model-b', baseUrl: 'https://b.example.com/v1' };

function scopeFor(overrides: Partial<Parameters<typeof createRunScope>[0]> = {}) {
  return createRunScope({
    runId: 'r1',
    task: 'test task',
    providerId: ENDPOINT_A.providerId,
    model: ENDPOINT_A.model,
    baseUrl: ENDPOINT_A.baseUrl,
    local: false,
    screenshotsAllowed: false,
    initialOrigins: ['https://shop.example.com'],
    now: 1_000,
    ttlMs: 60_000,
    ...overrides,
  });
}

const call = (current: typeof ENDPOINT_A | null, extra: object = {}) => ({
  current,
  screenshots: false,
  screenshotsCurrentlyAllowed: false,
  now: 2_000,
  ...extra,
});

describe('run scope + consent enforcement (P1/B3)', () => {
  it('records task, provider/model, recipient origin, budget, expiry and initial origins', () => {
    const { scope, grant } = scopeFor();
    expect(scope.origin).toBe('https://a.example.com');
    expect(scope.budget).toEqual({ turnCap: 30, maxToolCalls: 80, maxWallClockMs: 420_000 });
    expect(scope.expiresAt).toBe(61_000);
    expect([...scope.origins]).toEqual(['https://shop.example.com']);
    expect(grant.screenshotsAllowed).toBe(false);
    // Least privilege: no attachments, prior history or memory by default.
    expect(grant.dataClasses).toEqual(['goal', 'messages', 'observations', 'tool-errors']);
  });

  it('B3: only the chosen endpoint passes; the other scripted endpoint is refused', () => {
    const { scope, grant } = scopeFor();
    expect(() => assertModelCallInScope(scope, grant, call(ENDPOINT_A))).not.toThrow();
    // Same model name on the other provider, and the other provider outright: both refused, nothing sent.
    expect(() => assertModelCallInScope(scope, grant, call(ENDPOINT_B))).toThrow(SilentFallbackError);
    expect(() => assertModelCallInScope(scope, grant, call({ ...ENDPOINT_B, model: ENDPOINT_A.model }))).toThrow(
      SilentFallbackError,
    );
  });

  it('endpoint change on the same provider refuses (origin-changed)', () => {
    const { scope, grant } = scopeFor();
    const moved = { ...ENDPOINT_A, baseUrl: 'https://a2.example.com/v1' };
    try {
      assertModelCallInScope(scope, grant, call(moved));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConsentRequiredError);
      expect((error as ConsentRequiredError).reasons).toContain('origin-changed');
    }
    // A path change on the same origin is a different endpoint configuration: refused.
    expect(() =>
      assertModelCallInScope(scope, grant, call({ ...ENDPOINT_A, baseUrl: 'https://a.example.com/other' })),
    ).toThrow(ConsentRequiredError);
  });

  it('provider/model removed mid-run refuses instead of falling back', () => {
    const { scope, grant } = scopeFor();
    expect(() => assertModelCallInScope(scope, grant, call(null))).toThrow(ConsentRequiredError);
    expect(() => assertModelCallInScope(scope, grant, call({ ...ENDPOINT_A, model: 'model-z' }))).toThrow(
      ConsentRequiredError,
    );
  });

  it('screenshot scope: remote screenshots refused unless granted; mid-run scope change refused either way', () => {
    const { scope, grant } = scopeFor();
    expect(() =>
      assertModelCallInScope(scope, grant, call(ENDPOINT_A, { screenshots: true, screenshotsCurrentlyAllowed: true })),
    ).toThrow(ConsentRequiredError);
    const granted = scopeFor({ screenshotsAllowed: true });
    expect(() =>
      assertModelCallInScope(
        granted.scope,
        granted.grant,
        call(ENDPOINT_A, { screenshots: true, screenshotsCurrentlyAllowed: true }),
      ),
    ).not.toThrow();
    // Setting turned off mid-run while a screenshot is in the request: refused, not silently stripped/sent.
    expect(() =>
      assertModelCallInScope(
        granted.scope,
        granted.grant,
        call(ENDPOINT_A, { screenshots: true, screenshotsCurrentlyAllowed: false }),
      ),
    ).toThrow(ConsentRequiredError);
  });

  it('widened data classes and expired scope refuse', () => {
    const { scope, grant } = scopeFor({ dataClasses: ['goal', 'messages'] });
    expect(() =>
      assertModelCallInScope(scope, grant, call(ENDPOINT_A, { dataClasses: ['goal', 'observations'] })),
    ).toThrow(ConsentRequiredError);
    expect(() => assertModelCallInScope(scope, grant, call(ENDPOINT_A, { now: 61_000 }))).toThrow(ConsentRequiredError);
  });

  it('localhost scope keeps its origin and local flag', () => {
    const { scope, grant } = scopeFor({
      providerId: 'ollama',
      model: 'llama',
      baseUrl: 'http://localhost:11434/v1',
      local: true,
      screenshotsAllowed: true,
    });
    expect(scope.local).toBe(true);
    expect(scope.origin).toBe('http://localhost:11434');
    expect(() =>
      assertModelCallInScope(
        scope,
        grant,
        call(
          { providerId: 'ollama', model: 'llama', baseUrl: 'http://localhost:11434/v1' },
          { screenshots: true, screenshotsCurrentlyAllowed: true },
        ),
      ),
    ).not.toThrow();
  });
});

describe('OriginScope (run-scope write prompting)', () => {
  it('initial origins are known; new origins surface until a write is approved there', () => {
    const origins = new OriginScope(['https://shop.example.com']);
    expect(origins.status('https://shop.example.com')).toBe('known');
    expect(origins.status('https://other.example.com')).toBe('new');
    origins.markApproved('https://other.example.com');
    expect(origins.status('https://other.example.com')).toBe('known');
    expect(origins.known()).toHaveLength(2);
  });
});

import { describe, expect, it } from 'vitest';
import {
  applyWatchRun,
  evaluateWatch,
  extractFirstPrice,
  isWatchDue,
  newWatch,
  sanitizeWatches,
  validateWatchInput,
  watchConsentScope,
  watchStateAt,
} from '../watch';
import type { WatchInput } from '../watch';

const base: WatchInput = {
  name: 'Earbuds',
  url: 'https://example.com/product',
  condition: { kind: 'price-below', threshold: 700 },
  intervalMinutes: 60,
  lifetimeDays: 7,
  maxRuns: 100,
};

describe('watch validation bounds', () => {
  it('accepts a bounded recipe and shows consent scope', () => {
    const valid = validateWatchInput(base);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(watchConsentScope(valid.input)).toContain('no model is called');
      expect(watchConsentScope(valid.input)).toContain('never write, submit, purchase');
    }
  });
  it('refuses unbounded or unsafe recipes', () => {
    expect(validateWatchInput({ ...base, intervalMinutes: 1 }).ok).toBe(false);
    expect(validateWatchInput({ ...base, lifetimeDays: 90 }).ok).toBe(false);
    expect(validateWatchInput({ ...base, maxRuns: 9999 }).ok).toBe(false);
    expect(validateWatchInput({ ...base, url: 'file:///etc/passwd' }).ok).toBe(false);
    expect(validateWatchInput({ ...base, url: 'https://user:pass@example.com/' }).ok).toBe(false);
    expect(validateWatchInput({ ...base, condition: { kind: 'price-below', threshold: 0 } }).ok).toBe(false);
  });
});

describe('watch evaluation', () => {
  const watch = newWatch(base, 1_000, 'w1');
  it('extracts first currency price and triggers below threshold', () => {
    expect(extractFirstPrice('MRP ₹1,299 now ₹649 only')).toBe(1299);
    const result = evaluateWatch(watch, '<html><body>Price ₹649</body></html>');
    expect(result.triggered).toBe(true);
    expect(result.value).toBe('649');
  });
  it('does not trigger at/above threshold or without a price', () => {
    expect(evaluateWatch(watch, 'Price ₹949').triggered).toBe(false);
    expect(evaluateWatch(watch, 'Price coming soon').status).toBe('uncertain');
  });
  it('blocked pages never trigger', () => {
    const result = evaluateWatch(watch, 'Please verify you are human. Price ₹1');
    expect(result.status).toBe('blocked');
    expect(result.triggered).toBe(false);
  });
  it('text-contains and text-changes baseline semantics', () => {
    const contains = newWatch({ ...base, condition: { kind: 'text-contains', text: 'In stock' } }, 0, 'w2');
    expect(evaluateWatch(contains, 'Now IN STOCK today').triggered).toBe(true);
    const changes = newWatch({ ...base, condition: { kind: 'text-changes' } }, 0, 'w3');
    const first = evaluateWatch(changes, 'hello world');
    expect(first.triggered).toBe(false);
    const withBaseline = { ...changes, baselineHash: first.baselineHash };
    expect(evaluateWatch(withBaseline, 'hello world').triggered).toBe(false);
    expect(evaluateWatch(withBaseline, 'hello changed').triggered).toBe(true);
  });
});

describe('watch bounds and states', () => {
  it('trigger pauses itself; expiry and max-runs are terminal', () => {
    const watch = newWatch(base, 0, 'w1');
    const triggered = applyWatchRun(watch, evaluateWatch(watch, '₹649'), 1_000);
    expect(triggered.state).toBe('triggered');
    expect(isWatchDue(triggered, 10_000_000)).toBe(false);
    const expiring = { ...newWatch(base, 0, 'w2'), expiresAt: 500 };
    expect(watchStateAt(expiring, 600)).toBe('expired');
    const exhausted = applyWatchRun(
      { ...newWatch({ ...base, maxRuns: 1 }, 0, 'w3') },
      evaluateWatch(watch, '₹949'),
      1_000,
    );
    expect(exhausted.state).toBe('exhausted');
  });
  it('due only after interval; sanitize drops malformed', () => {
    const watch = { ...newWatch(base, 0, 'w1'), lastCheckedAt: 0 };
    expect(isWatchDue(watch, 30 * 60_000)).toBe(false);
    expect(isWatchDue(watch, 61 * 60_000)).toBe(true);
    expect(sanitizeWatches([watch, { id: 3 }, null, 'x'])).toHaveLength(1);
    expect(sanitizeWatches('nope')).toEqual([]);
  });
});

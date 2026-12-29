import { describe, expect, it } from 'vitest';
import {
  applyWatchRun,
  evaluateWatch,
  findIdenticalWatch,
  newWatch,
  validateWatchInput,
  watchUpdateSchedule,
  describeProductMismatch,
  watchConsentScope,
  watchNextCheckLabel,
} from '../watch';

// .30.3 P1-02/P1-03: dual schedules, retry identity, blank-after-baseline.
const input = (intervalMinutes: number, lifetimeDays = 7) => {
  const valid = validateWatchInput({
    name: 'Aster Phone X42 red',
    url: 'https://example.test/phone',
    condition: { kind: 'price-below', threshold: 700, currency: 'INR' },
    intervalMinutes,
    lifetimeDays,
    maxRuns: 100,
  });
  if (!valid.ok) throw new Error(valid.error);
  return valid.input;
};

describe('dual watch schedules (.30.3 P1-02)', () => {
  it('60 + 120 are two independent watches; identical retry reuses one ID', () => {
    const now = 1_000_000;
    const hourly = newWatch(input(60), now, 'w60');
    // Second create at 120 is not identical to the 60 schedule.
    expect(findIdenticalWatch([hourly], input(120), now)).toBeUndefined();
    const twoHourly = newWatch(input(120), now, 'w120');
    const both = [hourly, twoHourly];
    expect(both.filter(w => w.state === 'active').map(w => w.intervalMinutes)).toEqual([60, 120]);
    // Identical retry returns the same recipe, no duplicate.
    expect(findIdenticalWatch(both, input(60), now)?.id).toBe('w60');
    expect(findIdenticalWatch(both, input(120), now)?.id).toBe('w120');
    // Different lifetime is a different schedule, not a retry.
    expect(findIdenticalWatch(both, input(60, 2), now)).toBeUndefined();
  });
});

describe('blank identity after baseline (.30.3 P1-03)', () => {
  const named = (price: number) =>
    `<html><head><title>Aster Phone X42 red</title><script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      name: 'Aster Phone X42 red',
      offers: { '@type': 'Offer', price, priceCurrency: 'INR' },
    })}</script></head><body><h1>Aster Phone X42 red</h1><p>INR ${price}</p></body></html>`;
  const anonymous = (price: number) =>
    `<html><body><p>INR ${price}</p><script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      offers: { '@type': 'Offer', price, priceCurrency: 'INR' },
    })}</script></body></html>`;

  it('anonymous price after a named baseline suppresses and preserves baseline', () => {
    const watch = newWatch(input(60), 1_000);
    const baselined = applyWatchRun(watch, evaluateWatch(watch, named(950), { now: 2_000 }), 2_000);
    expect(baselined.variantFingerprint).toContain('x42');
    const blank = evaluateWatch(baselined, anonymous(499), { now: 3_000 });
    expect(blank.triggered).toBe(false);
    expect(blank.productChanged).toBe(true);
    const applied = applyWatchRun(baselined, blank, 3_000);
    expect(applied.state).toBe('paused');
    expect(applied.variantFingerprint).toBe(baselined.variantFingerprint);
    // Named control still triggers.
    expect(evaluateWatch(baselined, named(499), { now: 4_000 }).triggered).toBe(true);
  });
});

describe('watch update schedule (.30.4 P1-04)', () => {
  const now = 1_000_000;
  it('schedule-only edit preserves budget and never checks now', () => {
    const watch = { runs: 2, state: 'active' as const, nextRunAt: now + 30 * 60_000 };
    const out = watchUpdateSchedule(watch, { intervalMinutes: 180, maxRuns: 3, expiresAt: now + 2 * 86_400_000 }, now);
    expect(out.state).toBe('active');
    expect(out.remaining).toBe(1);
    // Existing future slot kept (capped by the new interval), never now.
    expect(out.nextRunAt).toBe(now + 30 * 60_000);
  });

  it('past/absent slot schedules one interval out, not immediately', () => {
    const out = watchUpdateSchedule(
      { runs: 1, state: 'active', nextRunAt: now - 5_000 },
      { intervalMinutes: 120, maxRuns: 3, expiresAt: now + 86_400_000 },
      now,
    );
    expect(out.nextRunAt).toBe(now + 120 * 60_000);
  });

  it('spent budget is exhausted with no next run; expiry wins; paused stays paused', () => {
    expect(
      watchUpdateSchedule(
        { runs: 3, state: 'active', nextRunAt: now + 60_000 },
        { intervalMinutes: 180, maxRuns: 3, expiresAt: now + 86_400_000 },
        now,
      ),
    ).toEqual({ state: 'exhausted', nextRunAt: undefined, remaining: 0 });
    expect(
      watchUpdateSchedule(
        { runs: 0, state: 'active', nextRunAt: now + 60_000 },
        { intervalMinutes: 60, maxRuns: 3, expiresAt: now - 1 },
        now,
      ).state,
    ).toBe('expired');
    expect(
      watchUpdateSchedule(
        { runs: 0, state: 'paused', nextRunAt: undefined },
        { intervalMinutes: 60, maxRuns: 3, expiresAt: now + 86_400_000 },
        now,
      ),
    ).toEqual({ state: 'paused', nextRunAt: undefined, remaining: 3 });
  });
});

describe('mismatch explanation + exact next check (.30.5 P2-05)', () => {
  it('names the differing field, not just both near-identical names', () => {
    const d = describeProductMismatch('Aster Phone X42 256GB red', 'Aster Phone X43 128GB blue');
    expect(d).toContain('capacity/size');
    expect(d).toContain('256gb');
    expect(d).toContain('128gb');
    expect(d).toContain('colour');
    expect(d).toContain('model');
  });
  it('same visible name: structured variant tokens are named', () => {
    const d = describeProductMismatch('Aster Phone', 'Aster Phone', 'aster phone x42', 'aster phone x43');
    expect(d).toContain('structured variant/SKU');
    expect(d).toContain('x42');
    expect(d).toContain('x43');
  });
  it('consent scope and label give exact next-check times', () => {
    const now = new Date('2026-12-28T02:00:00').getTime();
    expect(watchConsentScope(input(60), now)).toContain('next check');
    expect(watchNextCheckLabel(now + 3_600_000, now)).toMatch(/^next check /);
    expect(watchNextCheckLabel(undefined, now)).toContain('no next check');
  });
});

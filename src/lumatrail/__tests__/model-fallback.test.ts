import { describe, expect, it } from 'vitest';
import {
  estimateCost,
  fallbackOrder,
  isFallbackEligible,
  recordUsage,
  runFallbackChain,
  summarizeUsage,
  validateFallbackConfig,
  validateUsageLedger,
} from '../model-fallback';
import type { FallbackEntry } from '../model-fallback';

const entry = (providerId: string, model: string, extra: Partial<FallbackEntry> = {}): FallbackEntry => ({
  providerId,
  model,
  ...extra,
});

describe('fallback config', () => {
  it('sanitizes, dedupes, caps chain and clamps timeout', () => {
    const cfg = validateFallbackConfig({
      enabled: true,
      timeoutMs: 10,
      chain: [
        entry('a', 'm1'),
        entry('a', 'm1'),
        { providerId: '', model: 'x' },
        entry('b', 'm2', { priceInPer1M: -1, currency: 'inr' }),
        ...Array.from({ length: 10 }, (_, i) => entry(`p${i}`, 'm')),
      ],
    });
    expect(cfg.chain.length).toBe(8);
    expect(cfg.chain[0]).toEqual(entry('a', 'm1'));
    expect(cfg.chain[1].priceInPer1M).toBeUndefined();
    expect(cfg.chain[1].currency).toBe('INR');
    expect(cfg.timeoutMs).toBe(5000);
    expect(validateFallbackConfig(null).enabled).toBe(false);
    expect(validateFallbackConfig({ enabled: true, chain: [] }).enabled).toBe(false);
  });
  it('order excludes primary and respects user order; disabled = empty', () => {
    const cfg = validateFallbackConfig({
      enabled: true,
      chain: [entry('a', 'm1'), entry('b', 'm2'), entry('c', 'm3')],
    });
    expect(fallbackOrder(cfg, { providerId: 'a', model: 'm1' }).map(e => e.model)).toEqual(['m2', 'm3']);
    expect(fallbackOrder({ ...cfg, enabled: false }, { providerId: 'x', model: 'y' })).toEqual([]);
  });
});

describe('fallback eligibility', () => {
  it('402/408/429/5xx/network/timeout yes; auth/bad-request/overflow no', () => {
    for (const status of [402, 408, 429, 500, 502, 503]) expect(isFallbackEligible({ status })).toBe(true);
    for (const status of [400, 401, 403, 404, 413, 422]) expect(isFallbackEligible({ status })).toBe(false);
    expect(isFallbackEligible({ network: true })).toBe(true);
    expect(isFallbackEligible({ timedOut: true })).toBe(true);
    expect(isFallbackEligible({ message: 'fetch failed' })).toBe(true);
    expect(isFallbackEligible({ message: 'invalid api key' })).toBe(false);
  });
});

describe('runFallbackChain', () => {
  it('tries in order on 429 then 402, succeeds on third', async () => {
    const tried: string[] = [];
    const statuses = [429, 402];
    const result = await runFallbackChain(
      [entry('a', 'm1'), entry('b', 'm2'), entry('c', 'm3')],
      async () => true,
      async e => {
        tried.push(e.model);
        const status = statuses.shift();
        return status ? { ok: false as const, status } : { ok: true as const, value: 'done' };
      },
    );
    expect(tried).toEqual(['m1', 'm2', 'm3']);
    expect(result.kind).toBe('ok');
    if (result.kind === 'ok') expect(result.entry.model).toBe('m3');
    expect(result.attempts.map(a => a.outcome)).toEqual(['failed', 'failed', 'ok']);
  });
  it('consent refusal stops the chain; later entries never attempted', async () => {
    const tried: string[] = [];
    const result = await runFallbackChain(
      [entry('a', 'm1'), entry('b', 'm2'), entry('c', 'm3')],
      async e => e.model !== 'm2',
      async e => {
        tried.push(e.model);
        return { ok: false as const, status: 503 };
      },
    );
    expect(tried).toEqual(['m1']);
    expect(result.kind).toBe('consent-stopped');
  });
  it('attempt is never invoked before consent, and consent errors stop', async () => {
    let attempts = 0;
    const result = await runFallbackChain(
      [entry('a', 'm1')],
      async () => {
        throw new Error('card withdrawn');
      },
      async () => {
        attempts++;
        return { ok: true as const, value: 1 };
      },
    );
    expect(attempts).toBe(0);
    expect(result.kind).toBe('consent-stopped');
  });
  it('non-eligible failure stops; exhausted when all eligible-fail', async () => {
    const auth = await runFallbackChain(
      [entry('a', 'm1'), entry('b', 'm2')],
      async () => true,
      async () => ({ ok: false as const, status: 401 }),
    );
    expect(auth.kind).toBe('not-eligible');
    const exhausted = await runFallbackChain(
      [entry('a', 'm1'), entry('b', 'm2')],
      async () => true,
      async () => ({ ok: false as const, status: 500 }),
    );
    expect(exhausted.kind).toBe('exhausted');
    expect(exhausted.attempts).toHaveLength(2);
  });
});

describe('usage ledger', () => {
  it('aggregates per provider/model/day with user-price estimate', () => {
    const at = new Date(2026, 11, 26, 10, 0).getTime();
    let rows = recordUsage([], {
      providerId: 'a',
      model: 'm1',
      ok: true,
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      at,
      price: { priceInPer1M: 2, priceOutPer1M: 8, currency: 'USD' },
    });
    rows = recordUsage(rows, {
      providerId: 'a',
      model: 'm1',
      ok: false,
      at,
      price: { priceInPer1M: 2, currency: 'USD' },
    });
    rows = recordUsage(rows, { providerId: 'b', model: 'm2', ok: true, inputTokens: 100, at });
    expect(rows).toHaveLength(2);
    const a = rows.find(r => r.providerId === 'a')!;
    expect(a).toMatchObject({ day: '2026-12-26', requests: 2, errors: 1, estCost: 6, currency: 'USD' });
    const summary = summarizeUsage(rows);
    expect(summary.requests).toBe(3);
    expect(summary.estCostByCurrency).toEqual({ USD: 6 });
  });
  it('no price = no cost invented; malformed ledger rows dropped', () => {
    expect(estimateCost(1000, 1000, undefined)).toBeUndefined();
    expect(estimateCost(1000, 1000, {})).toBeUndefined();
    const rows = validateUsageLedger([
      { day: '2026-12-26', providerId: 'a', model: 'm', requests: 1, errors: 0, inputTokens: 5, outputTokens: 6 },
      { day: 'nope', providerId: 'a', model: 'm', requests: 1, errors: 0, inputTokens: 5, outputTokens: 6 },
      'junk',
      { day: '2026-12-26', providerId: 'a', model: 'm', requests: -1, errors: 0, inputTokens: 5, outputTokens: 6 },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].estCost).toBeUndefined();
  });
});

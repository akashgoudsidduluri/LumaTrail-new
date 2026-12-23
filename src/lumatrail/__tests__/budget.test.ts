import { describe, expect, it } from 'vitest';
import { RunBudget } from '../budget';

describe('RunBudget defaults (spec §3 starting budgets)', () => {
  it('defaults to 30 turns, 80 tool calls, 5 minutes, 2 safe-read retries', () => {
    const budget = new RunBudget();
    expect(budget.maxTurns).toBe(30);
    expect(budget.maxToolCalls).toBe(80);
    expect(budget.maxWallClockMs).toBe(5 * 60 * 1000);
    expect(budget.maxRetriesPerSafeRead).toBe(2);
    expect(budget.costCeilingUsd).toBeUndefined();
    expect(budget.check()).toEqual({ ok: true });
  });
});

describe('RunBudget exceeded dimensions', () => {
  it('stops at maxTurns without consuming past it', () => {
    const budget = new RunBudget({ maxTurns: 2 });
    expect(budget.consumeTurn()).toEqual({ ok: true });
    expect(budget.consumeTurn()).toEqual({ ok: true });
    expect(budget.consumeTurn()).toEqual({ ok: false, reason: 'max-turns', limit: 2, used: 2 });
    expect(budget.turnsUsed).toBe(2);
    expect(budget.check()).toMatchObject({ ok: false, reason: 'max-turns' });
  });

  it('stops at maxToolCalls', () => {
    const budget = new RunBudget({ maxToolCalls: 1 });
    expect(budget.consumeToolCall().ok).toBe(true);
    expect(budget.consumeToolCall()).toEqual({ ok: false, reason: 'max-tool-calls', limit: 1, used: 1 });
    expect(budget.toolCallsUsed).toBe(1);
  });

  it('stops when the wall clock runs out (injectable clock)', () => {
    let now = 1_000;
    const budget = new RunBudget({ maxWallClockMs: 5_000, now: () => now });
    now = 5_999;
    expect(budget.check().ok).toBe(true);
    now = 6_000;
    expect(budget.check()).toEqual({ ok: false, reason: 'max-wall-clock', limit: 5_000, used: 5_000 });
    expect(budget.consumeTurn().ok).toBe(false);
  });

  it('limits retries per safe read, counted independently per key', () => {
    const budget = new RunBudget({ maxRetriesPerSafeRead: 2 });
    expect(budget.consumeRetry('read-a').ok).toBe(true);
    expect(budget.consumeRetry('read-a').ok).toBe(true);
    expect(budget.consumeRetry('read-a')).toEqual({
      ok: false,
      reason: 'max-retries-per-safe-read',
      limit: 2,
      used: 2,
    });
    expect(budget.consumeRetry('read-b').ok).toBe(true);
    expect(budget.retriesUsed('read-a')).toBe(2);
  });

  it('stops at the user cost ceiling', () => {
    const budget = new RunBudget({ costCeilingUsd: 0.5 });
    expect(budget.recordCost(0.2).ok).toBe(true);
    expect(budget.recordCost(0.3)).toEqual({ ok: false, reason: 'cost-ceiling', limit: 0.5, used: 0.5 });
    expect(budget.check()).toMatchObject({ ok: false, reason: 'cost-ceiling' });
    expect(budget.consumeToolCall().ok).toBe(false);
  });

  it('has no cost limit when no ceiling is set', () => {
    const budget = new RunBudget();
    expect(budget.recordCost(100).ok).toBe(true);
    expect(budget.check().ok).toBe(true);
  });

  it('rejects negative cost and invalid limits', () => {
    expect(() => new RunBudget({ maxTurns: 0 })).toThrow(RangeError);
    expect(() => new RunBudget().recordCost(-1)).toThrow(RangeError);
  });
});

describe('RunBudget repeated identical state', () => {
  it('stops after consecutive identical observations and resets on change', () => {
    const budget = new RunBudget({ maxRepeatedIdenticalStates: 3 });
    expect(budget.observeState('a').ok).toBe(true);
    expect(budget.observeState('a').ok).toBe(true);
    expect(budget.observeState('b').ok).toBe(true); // change resets
    expect(budget.observeState('b').ok).toBe(true);
    expect(budget.observeState('b')).toEqual({
      ok: false,
      reason: 'repeated-identical-state',
      limit: 3,
      used: 3,
    });
    expect(budget.check()).toMatchObject({ ok: false, reason: 'repeated-identical-state' });
  });
});

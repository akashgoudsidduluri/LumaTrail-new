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

describe('RunBudget synthesis reserve', () => {
  it('is due when only the reserved synthesis turn is left', () => {
    const budget = new RunBudget({ maxTurns: 3 });
    expect(budget.synthesisDue()).toEqual({ due: false });
    budget.consumeTurn();
    expect(budget.synthesisDue()).toEqual({ due: false });
    budget.consumeTurn();
    const due = budget.synthesisDue();
    expect(due).toMatchObject({ due: true, reason: 'synthesis-reserve', exhausted: false });
    if (due.due) expect(due.detail).toContain('turn limit');
    expect(budget.remaining().turns).toBe(1);
  });

  it('is due when the remaining wall clock is down to the reserve, before the hard limit', () => {
    let now = 0;
    const budget = new RunBudget({ maxWallClockMs: 240_000, synthesisReserveMs: 30_000, now: () => now });
    now = 209_999;
    expect(budget.synthesisDue()).toEqual({ due: false });
    now = 210_000;
    expect(budget.synthesisDue()).toMatchObject({ due: true, reason: 'synthesis-reserve', exhausted: false });
    expect(budget.check()).toEqual({ ok: true }); // hard limit not yet hit: synthesis call may run
  });

  it('reports exhausted once the wall clock itself is spent, so no synthesis call is attempted', () => {
    let now = 0;
    const budget = new RunBudget({ maxWallClockMs: 240_000, now: () => now });
    now = 240_000;
    const due = budget.synthesisDue();
    expect(due).toMatchObject({ due: true, reason: 'max-wall-clock', exhausted: true });
    if (due.due) expect(due.detail).toContain('time budget');
  });

  it('is due at the tool-call limit, with the synthesis turn still available', () => {
    const budget = new RunBudget({ maxToolCalls: 2 });
    budget.consumeToolCall();
    expect(budget.synthesisDue()).toEqual({ due: false });
    budget.consumeToolCall();
    expect(budget.synthesisDue()).toMatchObject({ due: true, reason: 'max-tool-calls', exhausted: false });
    expect(budget.remaining()).toMatchObject({ toolCalls: 0 });
  });

  it('caps the time reserve at a quarter of a small budget so it is not born due', () => {
    const budget = new RunBudget({ maxWallClockMs: 4_000 });
    expect(budget.synthesisReserveMs).toBe(1_000);
    expect(budget.synthesisDue()).toEqual({ due: false });
  });

  it('pausing for a user wait holds the wall clock, nestably', () => {
    let now = 0;
    const budget = new RunBudget({ maxWallClockMs: 10_000, now: () => now });
    now = 2_000;
    budget.pause();
    budget.pause();
    now = 60_000;
    expect(budget.elapsedMs).toBe(2_000);
    budget.resume();
    expect(budget.elapsedMs).toBe(2_000);
    budget.resume();
    now = 63_000;
    expect(budget.elapsedMs).toBe(5_000);
    budget.resume(); // unbalanced resume is a no-op
    expect(budget.elapsedMs).toBe(5_000);
  });

  it('rejects invalid reserve options', () => {
    expect(() => new RunBudget({ synthesisReserveTurns: -1 })).toThrow(RangeError);
    expect(() => new RunBudget({ synthesisReserveMs: -1 })).toThrow(RangeError);
  });
});

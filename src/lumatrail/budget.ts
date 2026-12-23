/**
 * Run budgets for one agent run (Specification §3, "Example starting budgets").
 *
 * Pure and clock-injectable: no chrome.* APIs, no timers. The controller asks
 * before each model turn / tool call and stops on the first exceeded dimension.
 * Defaults are the spec's starting budgets: 30 model turns, 80 tool calls,
 * five minutes of active work, two retries for a safe read, plus an optional
 * user-defined cost ceiling and a repeated-identical-state stop.
 */

export type BudgetExceededReason =
  | 'max-turns'
  | 'max-tool-calls'
  | 'max-wall-clock'
  | 'max-retries-per-safe-read'
  | 'cost-ceiling'
  | 'repeated-identical-state';

export type BudgetCheck = { ok: true } | { ok: false; reason: BudgetExceededReason; limit: number; used: number };

export interface RunBudgetOptions {
  maxTurns?: number;
  maxToolCalls?: number;
  maxWallClockMs?: number;
  maxRetriesPerSafeRead?: number;
  /** Optional user-defined ceiling; undefined means no cost limit. */
  costCeilingUsd?: number;
  /** Consecutive identical observations that trip the no-progress stop. */
  maxRepeatedIdenticalStates?: number;
  /** Injectable clock (milliseconds). Defaults to Date.now. */
  now?: () => number;
}

export interface RunBudgetSnapshot {
  turnsUsed: number;
  toolCallsUsed: number;
  elapsedMs: number;
  costUsd: number;
  repeatedIdenticalStates: number;
}

const OK: BudgetCheck = { ok: true };

function exceeded(reason: BudgetExceededReason, limit: number, used: number): BudgetCheck {
  return { ok: false, reason, limit, used };
}

function positive(name: string, value: number): number {
  if (!Number.isFinite(value) || value <= 0) throw new RangeError(`${name} must be a positive finite number`);
  return value;
}

export class RunBudget {
  readonly maxTurns: number;
  readonly maxToolCalls: number;
  readonly maxWallClockMs: number;
  readonly maxRetriesPerSafeRead: number;
  readonly costCeilingUsd: number | undefined;
  readonly maxRepeatedIdenticalStates: number;

  private readonly now: () => number;
  private readonly startedAt: number;
  private turns = 0;
  private toolCalls = 0;
  private cost = 0;
  private readonly retriesByRead = new Map<string, number>();
  private lastStateFingerprint: string | undefined;
  private repeatedStates = 0;

  constructor(options: RunBudgetOptions = {}) {
    this.maxTurns = positive('maxTurns', options.maxTurns ?? 30);
    this.maxToolCalls = positive('maxToolCalls', options.maxToolCalls ?? 80);
    this.maxWallClockMs = positive('maxWallClockMs', options.maxWallClockMs ?? 5 * 60 * 1000);
    this.maxRetriesPerSafeRead = positive('maxRetriesPerSafeRead', options.maxRetriesPerSafeRead ?? 2);
    if (options.costCeilingUsd !== undefined) {
      if (!Number.isFinite(options.costCeilingUsd) || options.costCeilingUsd < 0) {
        throw new RangeError('costCeilingUsd must be a non-negative finite number');
      }
      this.costCeilingUsd = options.costCeilingUsd;
    }
    this.maxRepeatedIdenticalStates = positive('maxRepeatedIdenticalStates', options.maxRepeatedIdenticalStates ?? 3);
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  get turnsUsed(): number {
    return this.turns;
  }

  get toolCallsUsed(): number {
    return this.toolCalls;
  }

  get costUsd(): number {
    return this.cost;
  }

  get elapsedMs(): number {
    return Math.max(0, this.now() - this.startedAt);
  }

  /** Whether the run may continue at all (any dimension already exhausted). */
  check(): BudgetCheck {
    if (this.turns >= this.maxTurns) return exceeded('max-turns', this.maxTurns, this.turns);
    if (this.toolCalls >= this.maxToolCalls) return exceeded('max-tool-calls', this.maxToolCalls, this.toolCalls);
    const elapsed = this.elapsedMs;
    if (elapsed >= this.maxWallClockMs) return exceeded('max-wall-clock', this.maxWallClockMs, elapsed);
    if (this.costCeilingUsd !== undefined && this.cost >= this.costCeilingUsd) {
      return exceeded('cost-ceiling', this.costCeilingUsd, this.cost);
    }
    if (this.repeatedStates >= this.maxRepeatedIdenticalStates) {
      return exceeded('repeated-identical-state', this.maxRepeatedIdenticalStates, this.repeatedStates);
    }
    return OK;
  }

  /** Reserve one model turn. Fails without consuming when a limit is hit. */
  consumeTurn(): BudgetCheck {
    const gate = this.check();
    if (!gate.ok) return gate;
    this.turns += 1;
    return OK;
  }

  /** Reserve one tool call. Fails without consuming when a limit is hit. */
  consumeToolCall(): BudgetCheck {
    const gate = this.check();
    if (!gate.ok) return gate;
    this.toolCalls += 1;
    return OK;
  }

  /**
   * Reserve one retry of a safe (read-only) operation, counted per read key so
   * one flaky read cannot spend another read's retries. Retries of writes are
   * never budgeted here: a possibly-delivered write is reconciled, not retried
   * (see outcome.ts).
   */
  consumeRetry(safeReadKey = 'default'): BudgetCheck {
    const gate = this.check();
    if (!gate.ok) return gate;
    const used = this.retriesByRead.get(safeReadKey) ?? 0;
    if (used >= this.maxRetriesPerSafeRead) {
      return exceeded('max-retries-per-safe-read', this.maxRetriesPerSafeRead, used);
    }
    this.retriesByRead.set(safeReadKey, used + 1);
    return OK;
  }

  retriesUsed(safeReadKey = 'default'): number {
    return this.retriesByRead.get(safeReadKey) ?? 0;
  }

  /** Record spend against the optional ceiling; returns the post-record check. */
  recordCost(usd: number): BudgetCheck {
    if (!Number.isFinite(usd) || usd < 0) throw new RangeError('cost must be a non-negative finite number');
    this.cost += usd;
    if (this.costCeilingUsd !== undefined && this.cost >= this.costCeilingUsd) {
      return exceeded('cost-ceiling', this.costCeilingUsd, this.cost);
    }
    return OK;
  }

  /**
   * Feed a fingerprint of the latest observation (e.g. a hash of the visible
   * state). Consecutive identical fingerprints count toward the no-progress
   * stop; any change resets the count.
   */
  observeState(fingerprint: string): BudgetCheck {
    if (fingerprint === this.lastStateFingerprint) {
      this.repeatedStates += 1;
    } else {
      this.lastStateFingerprint = fingerprint;
      this.repeatedStates = 1;
    }
    if (this.repeatedStates >= this.maxRepeatedIdenticalStates) {
      return exceeded('repeated-identical-state', this.maxRepeatedIdenticalStates, this.repeatedStates);
    }
    return OK;
  }

  snapshot(): RunBudgetSnapshot {
    return {
      turnsUsed: this.turns,
      toolCallsUsed: this.toolCalls,
      elapsedMs: this.elapsedMs,
      costUsd: this.cost,
      repeatedIdenticalStates: this.repeatedStates,
    };
  }
}

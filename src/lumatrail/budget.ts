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
  /**
   * Model turns including the reserved final-synthesis turn: working turns are
   * `maxTurns - synthesisReserveTurns`, so the run always has a turn left to
   * answer from what it already observed instead of dying mid-task.
   */
  maxTurns?: number;
  maxToolCalls?: number;
  maxWallClockMs?: number;
  maxRetriesPerSafeRead?: number;
  /** Optional user-defined ceiling; undefined means no cost limit. */
  costCeilingUsd?: number;
  /** Consecutive identical observations that trip the no-progress stop. */
  maxRepeatedIdenticalStates?: number;
  /** Turns held back for the final synthesis. Defaults to 1. */
  synthesisReserveTurns?: number;
  /**
   * Wall-clock held back for the final synthesis call. Defaults to 30s,
   * capped at a quarter of `maxWallClockMs` so a small budget is not born due.
   */
  synthesisReserveMs?: number;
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

export interface RunBudgetRemaining {
  turns: number;
  toolCalls: number;
  wallClockMs: number;
}

/**
 * Whether the run must stop working and produce its final (partial) answer
 * now: a hard limit is hit, or what is left is only the synthesis reserve.
 * `exhausted` means even the synthesis model call would overrun the wall
 * clock, so the caller must fall back to a deterministic summary.
 */
export type SynthesisDue =
  | { due: false }
  | { due: true; reason: BudgetExceededReason | 'synthesis-reserve'; exhausted: boolean; detail: string };

const OK: BudgetCheck = { ok: true };

function exceeded(reason: BudgetExceededReason, limit: number, used: number): BudgetCheck {
  return { ok: false, reason, limit, used };
}

/** A limit hit, in words a final answer can carry. */
export function describeExceeded(check: Extract<BudgetCheck, { ok: false }>): string {
  switch (check.reason) {
    case 'max-turns':
      return `the run reached its turn limit (${check.used} turns used)`;
    case 'max-tool-calls':
      return `the run reached its tool-call limit (${check.used} calls used)`;
    case 'max-wall-clock':
      return `the run ran out of its time budget (${Math.round(check.used / 1000)}s of ${Math.round(check.limit / 1000)}s used)`;
    case 'max-retries-per-safe-read':
      return 'the run reached its retry limit for a read';
    case 'cost-ceiling':
      return 'the run reached its cost ceiling';
    case 'repeated-identical-state':
      return 'the page stopped changing between observations';
  }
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
  readonly synthesisReserveTurns: number;
  readonly synthesisReserveMs: number;

  private readonly now: () => number;
  private readonly startedAt: number;
  private turns = 0;
  private toolCalls = 0;
  private cost = 0;
  /** Time spent waiting on the user does not burn the active-work budget. */
  private pausedTotalMs = 0;
  private pausedAt: number | undefined;
  private pauseDepth = 0;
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
    const reserveTurns = options.synthesisReserveTurns ?? 1;
    if (!Number.isInteger(reserveTurns) || reserveTurns < 0) {
      throw new RangeError('synthesisReserveTurns must be a non-negative integer');
    }
    this.synthesisReserveTurns = reserveTurns;
    const reserveMs = options.synthesisReserveMs ?? 30_000;
    if (!Number.isFinite(reserveMs) || reserveMs < 0) {
      throw new RangeError('synthesisReserveMs must be a non-negative finite number');
    }
    // A reserve larger than a quarter of the budget would make the run due
    // for synthesis before it starts; cap it instead of rejecting the budget.
    this.synthesisReserveMs = Math.min(reserveMs, this.maxWallClockMs / 4);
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
    const paused = this.pausedTotalMs + (this.pausedAt === undefined ? 0 : Math.max(0, this.now() - this.pausedAt));
    return Math.max(0, this.now() - this.startedAt - paused);
  }

  /** Hold the wall clock while the run waits on the user (a hand-over card). Nestable. */
  pause(): void {
    if (this.pauseDepth === 0) this.pausedAt = this.now();
    this.pauseDepth += 1;
  }

  resume(): void {
    if (this.pauseDepth === 0) return;
    this.pauseDepth -= 1;
    if (this.pauseDepth === 0 && this.pausedAt !== undefined) {
      this.pausedTotalMs += Math.max(0, this.now() - this.pausedAt);
      this.pausedAt = undefined;
    }
  }

  remaining(): RunBudgetRemaining {
    return {
      turns: Math.max(0, this.maxTurns - this.turns),
      toolCalls: Math.max(0, this.maxToolCalls - this.toolCalls),
      wallClockMs: Math.max(0, this.maxWallClockMs - this.elapsedMs),
    };
  }

  /**
   * The budget-end trigger. Due when a hard limit is hit, when only the
   * reserved synthesis turn is left, or when the remaining wall clock is
   * down to the synthesis reserve — starting another working turn then risks
   * being cut off with no final answer at all. Tool calls reserve nothing:
   * synthesis needs no tools, so exhaustion itself is the trigger.
   */
  synthesisDue(): SynthesisDue {
    const gate = this.check();
    if (!gate.ok) {
      return {
        due: true,
        reason: gate.reason,
        // Only the wall clock can make the synthesis call itself overrun;
        // turn/tool limits are exactly what the reserve turn is for.
        exhausted: gate.reason === 'max-wall-clock',
        detail: describeExceeded(gate),
      };
    }
    const left = this.remaining();
    if (left.turns <= this.synthesisReserveTurns) {
      return {
        due: true,
        reason: 'synthesis-reserve',
        exhausted: false,
        detail: `the run reached its turn limit (${this.turns} working turns used)`,
      };
    }
    if (left.wallClockMs <= this.synthesisReserveMs) {
      return {
        due: true,
        reason: 'synthesis-reserve',
        exhausted: false,
        detail: `the run is nearly out of its time budget (${Math.round(this.elapsedMs / 1000)}s of ${Math.round(this.maxWallClockMs / 1000)}s used)`,
      };
    }
    return { due: false };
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

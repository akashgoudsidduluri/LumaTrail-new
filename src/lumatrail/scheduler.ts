/**
 * Scheduler — MOCK / later phase, DISABLED BY DEFAULT (Specification §6,
 * Acceptance P5). Pure state machine used as simulated evidence only: it
 * produces effect descriptors, it never runs anything.
 *
 * Rules modelled: narrow recipes with expiry, a deduplication key, and a
 * visible cancellation. A missed or duplicate tick, an expired approval, or a
 * cancellation cause no extra effects, and a one-time approval is never
 * carried to the next run.
 */

export const SCHEDULER_ENABLED = false;

export interface ScheduledJob {
  id: string;
  /** One effect per dedupe key, ever, across duplicate ticks and re-queues. */
  dedupeKey: string;
  dueAt: number;
  /** After this instant the job is missed and must not fire late. */
  expiresAt: number;
  /** A one-time approval bound to this run only; expired => no effect. */
  approvalExpiresAt?: number;
}

export type JobState = 'pending' | 'fired' | 'missed' | 'cancelled' | 'blocked-approval-expired';

export type SkipReason = 'disabled' | 'not-due' | 'duplicate' | 'missed-expired' | 'approval-expired' | 'cancelled';

export interface SchedulerEffect {
  jobId: string;
  dedupeKey: string;
  firedAt: number;
}

export interface SchedulerSkip {
  jobId: string;
  reason: SkipReason;
}

export interface TickResult {
  effects: SchedulerEffect[];
  skipped: SchedulerSkip[];
}

interface JobEntry {
  job: ScheduledJob;
  state: JobState;
}

export interface SchedulerSnapshot {
  jobs: Array<{ job: ScheduledJob; state: JobState }>;
  firedDedupeKeys: string[];
}

export class MockScheduler {
  readonly enabled: boolean;
  private readonly jobs = new Map<string, JobEntry>();
  private readonly firedDedupeKeys = new Set<string>();

  /** Disabled unless explicitly constructed enabled (tests/simulation only). */
  constructor(options: { enabled?: boolean } = {}) {
    this.enabled = options.enabled ?? SCHEDULER_ENABLED;
  }

  schedule(job: ScheduledJob): void {
    if (job.expiresAt <= job.dueAt) throw new RangeError('expiresAt must be after dueAt');
    if (this.jobs.has(job.id)) throw new Error(`Duplicate job id: ${job.id}`);
    this.jobs.set(job.id, { job, state: 'pending' });
  }

  /** Visible pause/cancel: a cancelled job never produces an effect. */
  cancel(jobId: string): boolean {
    const entry = this.jobs.get(jobId);
    if (!entry || entry.state !== 'pending') return false;
    entry.state = 'cancelled';
    return true;
  }

  state(jobId: string): JobState | undefined {
    return this.jobs.get(jobId)?.state;
  }

  /**
   * One scheduler tick at `now`. Each pending job either fires exactly once
   * (effect descriptor) or is skipped with a reason; terminal states never
   * fire on later ticks, so duplicate/missed ticks add no effects.
   */
  tick(now: number): TickResult {
    const effects: SchedulerEffect[] = [];
    const skipped: SchedulerSkip[] = [];
    for (const entry of this.jobs.values()) {
      const { job } = entry;
      if (entry.state === 'cancelled') {
        skipped.push({ jobId: job.id, reason: 'cancelled' });
        continue;
      }
      if (entry.state !== 'pending') {
        skipped.push({ jobId: job.id, reason: entry.state === 'missed' ? 'missed-expired' : 'duplicate' });
        continue;
      }
      if (!this.enabled) {
        skipped.push({ jobId: job.id, reason: 'disabled' });
        continue;
      }
      if (now < job.dueAt) {
        skipped.push({ jobId: job.id, reason: 'not-due' });
        continue;
      }
      if (now > job.expiresAt) {
        entry.state = 'missed';
        skipped.push({ jobId: job.id, reason: 'missed-expired' });
        continue;
      }
      if (job.approvalExpiresAt !== undefined && now >= job.approvalExpiresAt) {
        entry.state = 'blocked-approval-expired';
        skipped.push({ jobId: job.id, reason: 'approval-expired' });
        continue;
      }
      if (this.firedDedupeKeys.has(job.dedupeKey)) {
        entry.state = 'fired';
        skipped.push({ jobId: job.id, reason: 'duplicate' });
        continue;
      }
      this.firedDedupeKeys.add(job.dedupeKey);
      entry.state = 'fired';
      effects.push({ jobId: job.id, dedupeKey: job.dedupeKey, firedAt: now });
    }
    return { effects, skipped };
  }
  /**
   * Plain state for persistence across a restart (simulated: no real
   * scheduler persists or fires anything). Restoring keeps fired dedupe
   * keys, cancellations and terminal states, so a job cannot fire twice
   * or fire after cancellation just because the worker restarted. A job
   * whose window passed while down is missed on the next tick, not fired late.
   */
  snapshot(): SchedulerSnapshot {
    return {
      jobs: [...this.jobs.values()].map(e => ({ job: { ...e.job }, state: e.state })),
      firedDedupeKeys: [...this.firedDedupeKeys],
    };
  }

  static restore(snapshot: SchedulerSnapshot, options: { enabled?: boolean } = {}): MockScheduler {
    const scheduler = new MockScheduler(options);
    for (const { job, state } of snapshot.jobs) scheduler.jobs.set(job.id, { job: { ...job }, state });
    for (const key of snapshot.firedDedupeKeys) scheduler.firedDedupeKeys.add(key);
    return scheduler;
  }
}

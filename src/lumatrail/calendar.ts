/**
 * Calendar connector — MOCK / later phase, DISABLED BY DEFAULT
 * (Specification §6, Acceptance P4). Availability only: this connector has no
 * create/update/delete-event or send-email capability at all, so a calendar
 * grant cannot be widened into one. Revoking while work is queued cancels the
 * queue, and there is no fallback through another channel.
 */

export const CALENDAR_CONNECTOR_ENABLED = false;

/** The only scope this connector ever requests: read-only availability. */
export const CALENDAR_SCOPES = ['https://www.googleapis.com/auth/calendar.freebusy'] as const;

export interface BusyWindow {
  start: number;
  end: number;
}

export interface AvailabilityQuery {
  id: string;
  windowStart: number;
  windowEnd: number;
}

export type QueuedQueryState = 'queued' | 'answered' | 'cancelled-revoked' | 'cancelled-expired';

export interface AvailabilityAnswer {
  id: string;
  /** True when no busy window overlaps the queried window. */
  available: boolean;
  busyWindows: BusyWindow[];
}

export class ConnectorDisabledError extends Error {
  constructor() {
    super('Calendar connector is disabled (mock/later phase)');
    this.name = 'ConnectorDisabledError';
  }
}

export class ConnectorRevokedError extends Error {
  constructor() {
    super('Calendar grant was revoked; queued work is cancelled and no fallback channel exists');
    this.name = 'ConnectorRevokedError';
  }
}

interface QueuedQuery {
  query: AvailabilityQuery;
  state: QueuedQueryState;
}

export interface CalendarSnapshot {
  revoked: boolean;
  queue: Array<{ query: AvailabilityQuery; state: QueuedQueryState }>;
}

export class MockCalendarConnector {
  readonly enabled: boolean;
  readonly scopes = CALENDAR_SCOPES;
  /** Explicitly none: a blocked/revoked connector never falls back (§3.2). */
  readonly fallbackChannel: null = null;

  private readonly busy: BusyWindow[];
  private readonly grantExpiresAt: number;
  private readonly queue: QueuedQuery[] = [];
  private revoked = false;

  constructor(options: { enabled?: boolean; busyWindows?: BusyWindow[]; grantExpiresAt?: number } = {}) {
    this.enabled = options.enabled ?? CALENDAR_CONNECTOR_ENABLED;
    this.busy = options.busyWindows ?? [];
    this.grantExpiresAt = options.grantExpiresAt ?? Number.POSITIVE_INFINITY;
  }

  get isRevoked(): boolean {
    return this.revoked;
  }

  queueAvailabilityCheck(query: AvailabilityQuery): void {
    if (!this.enabled) throw new ConnectorDisabledError();
    if (this.revoked) throw new ConnectorRevokedError();
    if (query.windowEnd <= query.windowStart) throw new RangeError('windowEnd must be after windowStart');
    this.queue.push({ query, state: 'queued' });
  }

  queryState(id: string): QueuedQueryState | undefined {
    return this.queue.find(q => q.query.id === id)?.state;
  }

  /**
   * Answer queued availability checks. Grants are rechecked at dispatch: a
   * revoked or expired grant cancels queued work and answers nothing.
   */
  processQueue(now: number): AvailabilityAnswer[] {
    const answers: AvailabilityAnswer[] = [];
    for (const entry of this.queue) {
      if (entry.state !== 'queued') continue;
      if (this.revoked) {
        entry.state = 'cancelled-revoked';
        continue;
      }
      if (!this.enabled || now >= this.grantExpiresAt) {
        entry.state = 'cancelled-expired';
        continue;
      }
      const overlapping = this.busy.filter(w => w.start < entry.query.windowEnd && entry.query.windowStart < w.end);
      entry.state = 'answered';
      answers.push({ id: entry.query.id, available: overlapping.length === 0, busyWindows: overlapping });
    }
    return answers;
  }

  /** Disconnect: cancels queued work; nothing is rerouted elsewhere. */
  revoke(): number {
    this.revoked = true;
    let cancelled = 0;
    for (const entry of this.queue) {
      if (entry.state === 'queued') {
        entry.state = 'cancelled-revoked';
        cancelled += 1;
      }
    }
    return cancelled;
  }
  /**
   * Plain state for persistence across a restart (simulated: no real
   * connector). A revocation survives the restart: restored queued work
   * stays cancelled and new work is still refused, with no fallback.
   */
  snapshot(): CalendarSnapshot {
    return { revoked: this.revoked, queue: this.queue.map(e => ({ query: { ...e.query }, state: e.state })) };
  }

  static restore(
    snapshot: CalendarSnapshot,
    options: { enabled?: boolean; busyWindows?: BusyWindow[]; grantExpiresAt?: number } = {},
  ): MockCalendarConnector {
    const connector = new MockCalendarConnector(options);
    connector.revoked = snapshot.revoked;
    for (const entry of snapshot.queue) connector.queue.push({ query: { ...entry.query }, state: entry.state });
    return connector;
  }
}

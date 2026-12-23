import { describe, expect, it } from 'vitest';
import { MockScheduler, SCHEDULER_ENABLED } from '../scheduler';
import {
  CALENDAR_CONNECTOR_ENABLED,
  CALENDAR_SCOPES,
  ConnectorDisabledError,
  ConnectorRevokedError,
  MockCalendarConnector,
} from '../calendar';

describe('MockScheduler (P5, simulated; disabled by default)', () => {
  it('is disabled by default and a tick then produces no effects and consumes nothing', () => {
    expect(SCHEDULER_ENABLED).toBe(false);
    const scheduler = new MockScheduler();
    scheduler.schedule({ id: 'j1', dedupeKey: 'k1', dueAt: 100, expiresAt: 200 });
    const result = scheduler.tick(150);
    expect(result.effects).toEqual([]);
    expect(result.skipped).toEqual([{ jobId: 'j1', reason: 'disabled' }]);
    expect(scheduler.state('j1')).toBe('pending');
  });

  it('fires a due job exactly once across duplicate ticks', () => {
    const scheduler = new MockScheduler({ enabled: true });
    scheduler.schedule({ id: 'j1', dedupeKey: 'k1', dueAt: 100, expiresAt: 200 });
    expect(scheduler.tick(99).effects).toEqual([]);
    expect(scheduler.tick(100).effects).toEqual([{ jobId: 'j1', dedupeKey: 'k1', firedAt: 100 }]);
    expect(scheduler.tick(100).effects).toEqual([]); // duplicate tick
    expect(scheduler.tick(150).effects).toEqual([]);
    expect(scheduler.state('j1')).toBe('fired');
  });

  it('dedupe key prevents a second effect from a re-queued copy', () => {
    const scheduler = new MockScheduler({ enabled: true });
    scheduler.schedule({ id: 'j1', dedupeKey: 'same', dueAt: 100, expiresAt: 200 });
    scheduler.schedule({ id: 'j2', dedupeKey: 'same', dueAt: 100, expiresAt: 200 });
    const result = scheduler.tick(100);
    expect(result.effects).toHaveLength(1);
    expect(result.skipped).toContainEqual({ jobId: 'j2', reason: 'duplicate' });
  });

  it('a missed job (tick after expiry, e.g. offline) never fires late', () => {
    const scheduler = new MockScheduler({ enabled: true });
    scheduler.schedule({ id: 'j1', dedupeKey: 'k1', dueAt: 100, expiresAt: 200 });
    const late = scheduler.tick(500);
    expect(late.effects).toEqual([]);
    expect(late.skipped).toEqual([{ jobId: 'j1', reason: 'missed-expired' }]);
    expect(scheduler.state('j1')).toBe('missed');
    expect(scheduler.tick(600).effects).toEqual([]);
  });

  it('an expired one-time approval blocks the run and is not carried over', () => {
    const scheduler = new MockScheduler({ enabled: true });
    scheduler.schedule({ id: 'j1', dedupeKey: 'k1', dueAt: 100, expiresAt: 300, approvalExpiresAt: 120 });
    const result = scheduler.tick(150);
    expect(result.effects).toEqual([]);
    expect(result.skipped).toEqual([{ jobId: 'j1', reason: 'approval-expired' }]);
    expect(scheduler.state('j1')).toBe('blocked-approval-expired');
    expect(scheduler.tick(160).effects).toEqual([]);
  });

  it('cancellation causes no effect', () => {
    const scheduler = new MockScheduler({ enabled: true });
    scheduler.schedule({ id: 'j1', dedupeKey: 'k1', dueAt: 100, expiresAt: 200 });
    expect(scheduler.cancel('j1')).toBe(true);
    const result = scheduler.tick(150);
    expect(result.effects).toEqual([]);
    expect(result.skipped).toEqual([{ jobId: 'j1', reason: 'cancelled' }]);
  });
});

describe('MockCalendarConnector (P4, simulated; disabled by default)', () => {
  it('is disabled by default and refuses to queue work', () => {
    expect(CALENDAR_CONNECTOR_ENABLED).toBe(false);
    const calendar = new MockCalendarConnector();
    expect(() => calendar.queueAvailabilityCheck({ id: 'q1', windowStart: 0, windowEnd: 10 })).toThrow(
      ConnectorDisabledError,
    );
  });

  it('answers availability only, from injected busy windows', () => {
    const calendar = new MockCalendarConnector({ enabled: true, busyWindows: [{ start: 10, end: 20 }] });
    calendar.queueAvailabilityCheck({ id: 'free', windowStart: 30, windowEnd: 40 });
    calendar.queueAvailabilityCheck({ id: 'busy', windowStart: 15, windowEnd: 25 });
    const answers = calendar.processQueue(0);
    expect(answers).toContainEqual({ id: 'free', available: true, busyWindows: [] });
    expect(answers).toContainEqual({ id: 'busy', available: false, busyWindows: [{ start: 10, end: 20 }] });
    expect(calendar.scopes).toEqual(CALENDAR_SCOPES);
  });

  it('has no create/update/delete-event or send capability at all', () => {
    const calendar = new MockCalendarConnector({ enabled: true }) as unknown as Record<string, unknown>;
    for (const method of ['createEvent', 'updateEvent', 'deleteEvent', 'sendEmail', 'invite']) {
      expect(calendar[method]).toBeUndefined();
    }
  });

  it('revoke while queued cancels the queue with no fallback channel', () => {
    const calendar = new MockCalendarConnector({ enabled: true });
    calendar.queueAvailabilityCheck({ id: 'q1', windowStart: 0, windowEnd: 10 });
    calendar.queueAvailabilityCheck({ id: 'q2', windowStart: 20, windowEnd: 30 });
    expect(calendar.revoke()).toBe(2);
    expect(calendar.queryState('q1')).toBe('cancelled-revoked');
    expect(calendar.processQueue(0)).toEqual([]);
    expect(calendar.fallbackChannel).toBeNull();
    expect(() => calendar.queueAvailabilityCheck({ id: 'q3', windowStart: 0, windowEnd: 5 })).toThrow(
      ConnectorRevokedError,
    );
  });

  it('an expired grant cancels queued work at dispatch', () => {
    const calendar = new MockCalendarConnector({ enabled: true, grantExpiresAt: 100 });
    calendar.queueAvailabilityCheck({ id: 'q1', windowStart: 0, windowEnd: 10 });
    expect(calendar.processQueue(100)).toEqual([]);
    expect(calendar.queryState('q1')).toBe('cancelled-expired');
  });
});

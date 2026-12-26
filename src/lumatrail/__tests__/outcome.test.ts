import { describe, expect, it } from 'vitest';
import { OutcomeJournal } from '../outcome';

describe('OutcomeJournal three outcomes recorded separately (§3.7)', () => {
  it('tracks dispatched -> reacted -> expected -> verified via receipt', () => {
    let now = 100;
    const journal = new OutcomeJournal({ now: () => now });
    const { ok, record } = journal.dispatch({ idempotencyKey: 'send-1' });
    expect(ok).toBe(true);
    expect(record.status).toBe('dispatched');
    now = 110;
    expect(journal.markReacted(record.writeId).status).toBe('reacted');
    now = 120;
    expect(journal.markExpected(record.writeId).status).toBe('expected');
    expect(record).toMatchObject({ dispatchedAt: 100, reactedAt: 110, expectedAt: 120 });
    expect(journal.reconcile(record.writeId, 'delivered')).toBe('verified');
    expect(record.status).toBe('verified');
  });
});

describe('duplicate dispatch guard', () => {
  it('refuses a second dispatch under the same idempotency key', () => {
    const journal = new OutcomeJournal();
    const first = journal.dispatch({ idempotencyKey: 'pay-1' });
    const second = journal.dispatch({ idempotencyKey: 'pay-1' });
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, duplicate: true, reason: 'duplicate-dispatch' });
    expect(second.record.writeId).toBe(first.record.writeId);
    expect(journal.list()).toHaveLength(1);
  });
});

describe('uncertain writes are never replayed (B7/P6)', () => {
  it('lost acknowledgement marks uncertain; canReplay stays false', () => {
    const journal = new OutcomeJournal();
    const { record } = journal.dispatch({ idempotencyKey: 'send-2', consequential: true });
    journal.markUncertain(record.writeId);
    expect(record.status).toBe('uncertain');
    expect(journal.canReplay(record.writeId)).toBe(false);
    expect(journal.uncertain()).toHaveLength(1);
  });

  it('reconcile resolves uncertain via receipt: delivered / not-delivered / unknown', () => {
    const journal = new OutcomeJournal();
    const a = journal.dispatch({ idempotencyKey: 'a' }).record;
    const b = journal.dispatch({ idempotencyKey: 'b' }).record;
    const c = journal.dispatch({ idempotencyKey: 'c' }).record;
    for (const r of [a, b, c]) journal.markUncertain(r.writeId);

    expect(journal.reconcile(a.writeId, 'delivered')).toBe('verified');
    expect(journal.reconcile(b.writeId, 'not-delivered')).toBe('failed');
    expect(journal.reconcile(c.writeId, 'unknown')).toBe('still-uncertain');
    expect(c.status).toBe('uncertain');
    expect(journal.canReplay(c.writeId)).toBe(false);
    // Even a consequential write proven not-delivered is not auto-replayed.
    expect(journal.canReplay(b.writeId)).toBe(false);
  });

  it('only a non-consequential write known to have failed may replay', () => {
    const journal = new OutcomeJournal();
    const read = journal.dispatch({ idempotencyKey: 'read-1', consequential: false }).record;
    expect(journal.canReplay(read.writeId)).toBe(false); // still in flight
    journal.markUncertain(read.writeId);
    expect(journal.canReplay(read.writeId)).toBe(false); // uncertain
    journal.reconcile(read.writeId, 'not-delivered');
    expect(journal.canReplay(read.writeId)).toBe(true);
  });

  it('markUncertain does not unsettle a verified write; unknown ids fail closed', () => {
    const journal = new OutcomeJournal();
    const { record } = journal.dispatch({ idempotencyKey: 'send-3' });
    journal.reconcile(record.writeId, 'delivered');
    journal.markUncertain(record.writeId);
    expect(record.status).toBe('verified');
    expect(journal.canReplay('no-such-write')).toBe(false);
    expect(() => journal.markUncertain('no-such-write')).toThrow();
  });
});

describe('journal snapshot/restore across a worker restart (B7)', () => {
  it('an uncertain write restored into a fresh journal is still unreplayable and reconciles by receipt', () => {
    const before = new OutcomeJournal();
    const { record } = before.dispatch({ idempotencyKey: 'send-restart', consequential: true });
    before.markUncertain(record.writeId); // acknowledgement lost, then the worker dies

    const after = OutcomeJournal.restore(JSON.parse(JSON.stringify(before.snapshot())) as (typeof record)[]);
    const restored = after.get(record.writeId)!;
    expect(restored.status).toBe('uncertain');
    expect(after.canReplay(record.writeId)).toBe(false);
    // A retry under the same idempotency key is refused: no second effect.
    expect(after.dispatch({ idempotencyKey: 'send-restart' })).toMatchObject({ ok: false, duplicate: true });
    expect(after.list()).toHaveLength(1);
    // Reconciled only by an independent receipt/status read.
    expect(after.reconcile(record.writeId, 'unknown')).toBe('still-uncertain');
    expect(after.reconcile(record.writeId, 'delivered')).toBe('verified');
    expect(after.canReplay(record.writeId)).toBe(false);
  });

  it('restored write ids do not collide with new dispatches', () => {
    const before = new OutcomeJournal();
    before.dispatch({ idempotencyKey: 'a' });
    before.dispatch({ idempotencyKey: 'b' });
    const after = OutcomeJournal.restore(before.snapshot());
    const next = after.dispatch({ idempotencyKey: 'c' });
    expect(next.ok).toBe(true);
    expect(next.record.writeId).toBe('write-3');
  });
});

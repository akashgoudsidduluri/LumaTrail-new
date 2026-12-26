import { describe, expect, it } from 'vitest';
import { ApprovalLedger, digestContent } from '../approvals';
import type { ApprovalBinding } from '../approvals';

const binding: ApprovalBinding = {
  action: 'send-email',
  targetRef: 'ref-42',
  contentDigest: 'digest-abc',
  recipient: 'person@example.com',
};

function ledgerAt(start = 1_000) {
  let now = start;
  let n = 0;
  const ledger = new ApprovalLedger({ now: () => now, nonce: () => `nonce-${++n}` });
  return { ledger, setNow: (t: number) => (now = t) };
}

describe('digestContent', () => {
  it('is a stable SHA-256 hex digest that changes with content', async () => {
    const a = await digestContent('hello');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await digestContent('hello')).toBe(a);
    expect(await digestContent('hello!')).not.toBe(a);
  });
});

describe('ApprovalLedger one-use consumption (B6/P6)', () => {
  it('consumes exactly once; reuse fails', () => {
    const { ledger } = ledgerAt();
    const token = ledger.issue({ ...binding, expiresAt: 2_000 });
    expect(ledger.consume(token, binding).ok).toBe(true);
    expect(ledger.consume(token, binding)).toEqual({ ok: false, reason: 'already-consumed' });
    expect(ledger.decisions()).toHaveLength(1);
    expect(ledger.decisions()[0]).toMatchObject({ decision: 'approved-consumed', effect: 'one-approved-action' });
  });

  it('deny records a zero-effect decision and blocks consumption', () => {
    const { ledger } = ledgerAt();
    const token = ledger.issue({ ...binding, expiresAt: 2_000 });
    const denied = ledger.deny(token);
    expect(denied.ok).toBe(true);
    if (denied.ok) expect(denied.decision).toMatchObject({ decision: 'denied', effect: 'none' });
    expect(ledger.consume(token, binding)).toEqual({ ok: false, reason: 'denied' });
  });

  it('changed target invalidates the approval and burns the token', () => {
    const { ledger } = ledgerAt();
    const token = ledger.issue({ ...binding, expiresAt: 2_000 });
    expect(ledger.consume(token, { ...binding, targetRef: 'ref-99' })).toEqual({
      ok: false,
      reason: 'binding-mismatch',
      field: 'targetRef',
    });
    // Even presenting the original binding afterwards fails: material change
    // expired the approval.
    expect(ledger.consume(token, binding).ok).toBe(false);
  });

  it('changed content digest or recipient fails', () => {
    const { ledger } = ledgerAt();
    const t1 = ledger.issue({ ...binding, expiresAt: 2_000 });
    expect(ledger.consume(t1, { ...binding, contentDigest: 'digest-other' })).toMatchObject({
      ok: false,
      reason: 'binding-mismatch',
      field: 'contentDigest',
    });
    const t2 = ledger.issue({ ...binding, expiresAt: 2_000 });
    expect(ledger.consume(t2, { ...binding, recipient: 'other@example.com' })).toMatchObject({
      ok: false,
      reason: 'binding-mismatch',
      field: 'recipient',
    });
    const t3 = ledger.issue({ ...binding, expiresAt: 2_000 });
    const withoutRecipient = { ...binding, recipient: undefined };
    expect(ledger.consume(t3, withoutRecipient)).toMatchObject({ ok: false, field: 'recipient' });
  });

  it('expired approval cannot be consumed', () => {
    const { ledger, setNow } = ledgerAt();
    const token = ledger.issue({ ...binding, expiresAt: 2_000 });
    setNow(2_000);
    expect(ledger.consume(token, binding)).toEqual({ ok: false, reason: 'expired' });
  });

  it('invalidateAll (Stop/steer) blocks every unused grant, not consumed ones', () => {
    const { ledger } = ledgerAt();
    const used = ledger.issue({ ...binding, expiresAt: 2_000 });
    const pendingA = ledger.issue({ ...binding, targetRef: 'ref-a', expiresAt: 2_000 });
    const pendingB = ledger.issue({ ...binding, targetRef: 'ref-b', expiresAt: 2_000 });
    expect(ledger.consume(used, binding).ok).toBe(true);
    expect(ledger.invalidateAll()).toBe(2);
    expect(ledger.consume(pendingA, { ...binding, targetRef: 'ref-a' })).toEqual({
      ok: false,
      reason: 'invalidated',
    });
    expect(ledger.consume(pendingB, { ...binding, targetRef: 'ref-b' }).ok).toBe(false);
    expect(ledger.invalidateAll()).toBe(0);
  });

  it('rejects a forged token with the right id but wrong nonce', () => {
    const { ledger } = ledgerAt();
    const token = ledger.issue({ ...binding, expiresAt: 2_000 });
    expect(ledger.consume({ ...token, nonce: 'forged' }, binding)).toEqual({
      ok: false,
      reason: 'unknown-token',
    });
    expect(ledger.consume(token, binding).ok).toBe(true);
  });

  it('refuses to issue an already-expired approval', () => {
    const { ledger } = ledgerAt();
    expect(() => ledger.issue({ ...binding, expiresAt: 1_000 })).toThrow(RangeError);
  });
});

describe('approval token uniqueness (.25 D)', () => {
  it('two ledgers (new session / worker restart) never reuse a token id', () => {
    const binding = { action: 'click', targetRef: 'r1', contentDigest: 'd', expiresAt: Date.now() + 60_000 };
    const a = new ApprovalLedger().issue(binding);
    const b = new ApprovalLedger().issue(binding);
    expect(a.id).not.toBe(b.id);
  });
});

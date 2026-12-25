import { describe, expect, it } from 'vitest';
import { createRunApprovals } from '../approvals';
import type { ApprovalBinding } from '@src/browser-control';

const binding: ApprovalBinding = {
  action: 'submit:click',
  targetRef: 'https://shop.example.com||button "Place order"',
  contentDigest: 'digest-1',
  recipient: 'https://shop.example.com',
};

describe('approval port adapter (P6 loop enforcement)', () => {
  it('issues and consumes exactly once; reuse fails', async () => {
    const { port, ledger } = createRunApprovals(['https://shop.example.com']);
    const digest = await port.digest('canonical content');
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const id = port.issue(binding, Date.now() + 60_000);
    expect(port.consume(id, binding)).toEqual({ ok: true });
    expect(port.consume(id, binding)).toEqual({ ok: false, reason: 'already-consumed' });
    expect(ledger.decisions().map(d => [d.decision, d.effect])).toEqual([['approved-consumed', 'one-approved-action']]);
  });

  it('changed target/content/recipient burns the token; original binding cannot be retried', () => {
    const { port, ledger } = createRunApprovals();
    const id = port.issue(binding, Date.now() + 60_000);
    expect(port.consume(id, { ...binding, contentDigest: 'digest-2' })).toEqual({
      ok: false,
      reason: 'binding-mismatch',
    });
    expect(port.consume(id, binding).ok).toBe(false);
    expect(ledger.decisions().at(-1)).toMatchObject({ decision: 'binding-mismatch', effect: 'none' });
  });

  it('deny and invalidate record zero effects and block consumption', () => {
    const { port, ledger } = createRunApprovals();
    const denied = port.issue(binding, Date.now() + 60_000);
    port.deny(denied);
    expect(port.consume(denied, binding)).toEqual({ ok: false, reason: 'denied' });
    const cancelled = port.issue(binding, Date.now() + 60_000);
    port.invalidate(cancelled);
    expect(port.consume(cancelled, binding)).toEqual({ ok: false, reason: 'invalidated' });
    expect(ledger.decisions().every(d => d.effect === 'none')).toBe(true);
  });

  it('expired token cannot be consumed', async () => {
    const { port } = createRunApprovals();
    const id = port.issue(binding, Date.now() + 5);
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(port.consume(id, binding)).toEqual({ ok: false, reason: 'expired' });
  });

  it('origin tracking: initial known, new until approved; untracked utility port has no origin status', () => {
    const { port } = createRunApprovals(['https://shop.example.com']);
    expect(port.originStatus?.('https://shop.example.com')).toBe('known');
    expect(port.originStatus?.('https://other.example.com')).toBe('new');
    port.markOriginApproved?.('https://other.example.com');
    expect(port.originStatus?.('https://other.example.com')).toBe('known');
    const utility = createRunApprovals([], { trackOrigins: false });
    expect(utility.port.originStatus).toBeUndefined();
  });
});

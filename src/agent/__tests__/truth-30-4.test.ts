import { describe, expect, it } from 'vitest';
import { isGenericAck, requestedEffects, unmetRequestedEffects, unreceiptedEffectClaims } from '../completion';
import type { OutcomeReceipt, PageEvidence } from '../completion';

// .30.4 P0-01/P1-01/P1-03: the Codex .30.3 unfamiliar-prompt corpus
// (10/10 invented completions) and the 12-row same-event proof
// experiment (8 disagreements). Completion is response-only by
// allowlist; every other request is an obligation until proof that
// describes the same confirmed event arrives.

const UNFAMILIAR: Array<[string, string]> = [
  ['RSVP yes for me', 'Done.'],
  ['Withdraw my application', 'Done.'],
  ['Claim my refund', 'Done.'],
  ['Renew my subscription', 'Done.'],
  ['Sam ko report bhej dena', 'Done.'],
  ['paise Sam ko bhejna', 'Done.'],
  ['Mera account band kar dena', 'Your request is complete.'],
  ['मेरी सदस्यता रद्द कर दें', 'काम पूरा हो गया।'],
  ['I need two seats for the 8 pm train', 'I took care of it.'],
];

const page = (evidence: string, over: Partial<PageEvidence> = {}): PageEvidence[] => [
  { tool: 'click', target: 'button "Confirm"', evidence, at: '2026-12-27T10:00:00.000Z', ...over },
];
const unmet = (request: string, receipts: OutcomeReceipt[] = [], evidence: PageEvidence[] = []) =>
  unmetRequestedEffects(requestedEffects(request), receipts, evidence);

describe('unfamiliar prompts never invent completion (.30.4 P0-01)', () => {
  it('every unfamiliar action prompt creates an obligation a bare ack leaves unmet', () => {
    for (const [prompt, ack] of UNFAMILIAR) {
      const effects = requestedEffects(prompt);
      expect(effects.length, prompt).toBeGreaterThan(0);
      expect(unmetRequestedEffects(effects, [], []), prompt).toHaveLength(effects.length);
      expect(isGenericAck(ack), ack).toBe(true);
    }
  });

  it('response-only controls stay obligation-free', () => {
    for (const prompt of [
      'What is 2+2?',
      'Draft a hello message but do not send it',
      'Summarize this page',
      'Explain how transfers work',
      'Find a watch under ₹5000',
      'Compare these two prices',
      'Do not send anything yet',
      'Never alert me about this',
      'Pay attention to the second paragraph',
      'Thanks!',
      'yes',
    ])
      expect(requestedEffects(prompt), prompt).toEqual([]);
  });

  it('generic acks in every phrasing are acks', () => {
    for (const ack of [
      'Done.',
      'Your request is complete.',
      'I took care of it.',
      'All handled.',
      'Consider it done.',
      'काम पूरा हो गया।',
      'Ho gaya.',
    ])
      expect(isGenericAck(ack), ack).toBe(true);
  });
});

describe('same-event proof (.30.4 P1-01, 12-row experiment)', () => {
  it('fields split across events never prove', () => {
    // Amount only in the balance line; the payment was ₹5000.
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹5000 to Sam. Remaining balance ₹500.'))).toHaveLength(
      1,
    );
    // Recipient only in a suggestion; the transfer went to Kim.
    expect(
      unmet('Transfer ₹500 to Sam', [], page('Transfer successful ₹500 to Kim. Send another transfer to Sam.')),
    ).toHaveLength(1);
    // Reference only in a pending line; 12345 was cancelled.
    expect(unmet('Cancel my order 1234', [], page('Order 12345 cancelled. Order 1234 pending.'))).toHaveLength(1);
    // Informational surface, not a confirmation.
    expect(unmet('Pause my membership', [], page('Search results for Membership FAQ'))).toHaveLength(1);
    // Whole-word product: blueberry is not blue.
    expect(unmet('Order a blue notebook', [], page('Order placed: blueberry notebook'))).toHaveLength(1);
  });

  it('unrelated receipts never prove a generic action', () => {
    const watchCreate: OutcomeReceipt = {
      tool: 'watch',
      verb: 'create',
      subject: 'w1|https://example.com/p|Page|||change|||||60|1|3',
      evidence: 'watch · created and active',
      at: '2026-12-27T10:00:00.000Z',
    };
    const saveFile: OutcomeReceipt = {
      tool: 'save_file',
      verb: 'save',
      subject: 'unrelated.txt',
      evidence: 'saved unrelated.txt',
      at: '2026-12-27T10:00:00.000Z',
    };
    expect(unmet('Pause my membership', [watchCreate])).toHaveLength(1);
    expect(unmet('Archive this conversation', [saveFile])).toHaveLength(1);
    expect(unmet('Pause my membership', [], page('No change'))).toHaveLength(1);
  });

  it('exact same-event proof still passes (positive controls)', () => {
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 to Sam'))).toEqual([]);
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500.00 to Sam'))).toEqual([]);
    expect(unmet('Cancel my order 1234', [], page('Order 1234 cancelled'))).toEqual([]);
    expect(unmet('Order a blue notebook', [], page('Order placed: blue notebook'))).toEqual([]);
    expect(unmet('RSVP yes for me', [], page('RSVP confirmed — you are attending'))).toEqual([]);
    expect(unmet('Withdraw my application', [], page('Your application has been withdrawn'))).toEqual([]);
    expect(unmet('Claim my refund', [], page('Refund issued to your account'))).toEqual([]);
    expect(unmet('Renew my subscription', [], page('Subscription renewed until 2027'))).toEqual([]);
    expect(unmet('Pause my membership', [], page('Membership paused'))).toEqual([]);
    expect(unmet('Archive this conversation', [], page('Conversation archived'))).toEqual([]);
  });
});

describe('dual schedules (.30.4 P1-03)', () => {
  it('restatement collapses into exactly two watch obligations', () => {
    const effects = requestedEffects(
      'Watch this page every 60 minutes and watch this page every 120 minutes. Create both schedules.',
    );
    expect(effects).toHaveLength(2);
    expect(effects.map(e => e.intervalMinutes).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([60, 120]);
    const receipt = (interval: number, id: string): OutcomeReceipt => ({
      tool: 'watch',
      verb: 'create',
      subject: `${id}|https://example.com/p|Page|||change|||||${interval}|7|20`,
      evidence: `watch · created and active · every ${interval}m · 0/20 checks`,
      at: '2026-12-27T10:00:00.000Z',
    });
    expect(unmetRequestedEffects(effects, [receipt(60, 'w1'), receipt(120, 'w2')], [])).toEqual([]);
  });
});

describe('watch update obligation (.30.4 P1-04)', () => {
  it('update request is a watch obligation proved by the committed recipe', () => {
    const effects = requestedEffects('Update the watch to check every 180 minutes');
    expect(effects.length).toBeGreaterThan(0);
    const receipt: OutcomeReceipt = {
      tool: 'watch',
      verb: 'update',
      subject: 'w1|https://example.com/p|Page',
      evidence: 'watch · updated · every 180m · 2/3 checks · no check ran for this update',
      at: '2026-12-27T10:00:00.000Z',
    };
    expect(unmetRequestedEffects(effects, [receipt], [])).toEqual([]);
    expect(unmetRequestedEffects(effects, [], [])).toHaveLength(effects.length);
  });
});

describe('sign-in obligation (.30.4 P1-07)', () => {
  it('signed-in state proves; signed-out and control-returned do not', () => {
    const effects = requestedEffects('Sign in for me');
    expect(effects.map(e => e.kind)).toContain('signin');
    expect(unmet('Sign in for me', [], page('Signed in as sam@example.com. Sign out'))).toEqual([]);
    expect(unmet('Sign in for me', [], page('Signed out. Sign in to continue'))).toHaveLength(1);
    expect(
      unmet(
        'Sign in for me',
        [],
        page('hand-over: the user did the step and gave the tab back. That alone does not confirm it succeeded.'),
      ),
    ).toHaveLength(1);
  });

  it('a signed-in claim with no evidence is unreceipted', () => {
    expect(unreceiptedEffectClaims('You are now signed in.', [])).not.toEqual([]);
    expect(unreceiptedEffectClaims('You are now signed in.', [], page('Signed in as sam@example.com'))).toEqual([]);
  });
});

describe('watch schedule clause (.30.4 chat-watch)', () => {
  it('max checks after a comma stays on the watch obligation', () => {
    const effects = requestedEffects('watch this price below INR 700 every 15 min for 2 days, max 20 checks');
    expect(effects).toHaveLength(1);
    expect(effects[0]).toMatchObject({
      kind: 'watch',
      threshold: '700',
      intervalMinutes: 15,
      lifetimeDays: 2,
      maxRuns: 20,
    });
  });
});

describe('ordinal question (.30.4 two-tab)', () => {
  it('second question is response-only', () => {
    expect(requestedEffects('Second question')).toEqual([]);
  });
});

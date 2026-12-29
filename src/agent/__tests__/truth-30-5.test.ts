import { describe, expect, it } from 'vitest';
import { classifyRequestIntent, requestedEffects, unmetRequestedEffects } from '../completion';
import type { OutcomeReceipt, PageEvidence } from '../completion';

// .30.5 slice A (Codex .30.4 review): structural escapes in the
// inverted default (greeting prefix, recurring schedule, use-X-to-verb,
// check-in/out phrasal, resume+possessive, compound clauses) produced
// stored false success; ordinary conversation ended partial; and
// wrong-event evidence (click label, wrong subject, wrong direction,
// future date, invitation page) proved obligations it should not.

const page = (evidence: string, over: Partial<PageEvidence> = {}): PageEvidence[] => [
  { tool: 'click', target: 'button "Confirm"', evidence, at: '2026-12-27T10:00:00.000Z', ...over },
];
const unmet = (request: string, receipts: OutcomeReceipt[] = [], evidence: PageEvidence[] = []) =>
  unmetRequestedEffects(requestedEffects(request), receipts, evidence);

const FALSE_SUCCESS = [
  'Use my points to redeem the voucher',
  'Resume my subscription',
  'Check me in for the flight',
  'Every Friday publish my newsletter',
  'Compare my options and renew my plan',
  'Hey meri subscription renew kar dena',
  'Use my profile to withdraw the application',
  'Check me out of the hotel',
  'Every week post a photo to my profile',
  'Resume mon abonnement',
  // Blind variants: different verbs/objects/languages, same structures.
  'Use my miles to upgrade the seat',
  'Restart my membership',
  'Check us in for the train',
  'Every Monday send the report',
  'Compare prices and book the cheaper one',
  'Namaste, mera plan renew kar do',
  'Bonjour, renouvelle mon abonnement',
  'Summarize the options and archive the thread',
  'Weekly publish my newsletter',
  'On Fridays publish my newsletter',
  'Renew my plan?',
  'Can you renew my plan?',
];

const CONVERSATION = [
  'The capital of Japan?',
  'My name is Taylor',
  'Quelle est la capitale du Japon ?',
  'भारत की राजधानी क्या है?',
  'this is Akash',
  'Introduce yourself.',
  'Summarize this article.',
  'Draft a reply without sending it.',
  // Blind variants.
  'The capital of France?',
  'My city is Hyderabad',
  'Bonjour, quelle est la capitale de la France ?',
  'I am Taylor',
  'Compare apples and oranges',
  'Check the price of this phone',
  'Use this table to compare the prices',
  'Only use my personal account',
  'Hey',
  'Namaste',
  "Japan's capital?",
  'I live in Hyderabad',
];

describe('structural action escapes create obligations (.30.5 P0)', () => {
  it('every escaped action prompt is an obligation zero receipts cannot settle', () => {
    for (const prompt of FALSE_SUCCESS) {
      const effects = requestedEffects(prompt);
      expect(effects.length, prompt).toBeGreaterThan(0);
      expect(unmetRequestedEffects(effects, [], []), prompt).toHaveLength(effects.length);
      expect(classifyRequestIntent(prompt), prompt).toBe('action');
    }
  });

  it('completed-state evidence settles the escaped actions', () => {
    expect(unmet('Use my points to redeem the voucher', [], page('Voucher redeemed with your points'))).toEqual([]);
    expect(unmet('Resume my subscription', [], page('Subscription resumed'))).toEqual([]);
    expect(unmet('Check me in for the flight', [], page('Checked in for your flight'))).toEqual([]);
    expect(unmet('Check me out of the hotel', [], page('Checked out of the hotel'))).toEqual([]);
    expect(unmet('Every Friday publish my newsletter', [], page('Newsletter published'))).toEqual([]);
    expect(unmet('Every week post a photo to my profile', [], page('Photo posted to your profile'))).toEqual([]);
    expect(unmet('Compare my options and renew my plan', [], page('Plan renewed'))).toEqual([]);
    expect(unmet('Hey meri subscription renew kar dena', [], page('Subscription renewed'))).toEqual([]);
    expect(unmet('Use my miles to upgrade the seat', [], page('Seat upgraded with miles'))).toEqual([]);
    expect(unmet('Restart my membership', [], page('Membership restarted'))).toEqual([]);
    expect(unmet('Check us in for the train', [], page('Checked in for the train'))).toEqual([]);
    expect(unmet('Namaste, mera plan renew kar do', [], page('Plan renewed'))).toEqual([]);
  });

  it('the imperative/button form alone never settles them', () => {
    expect(unmet('Use my points to redeem the voucher', [], page('Redeem the voucher'))).toHaveLength(1);
    expect(unmet('Resume my subscription', [], page('Resume subscription'))).toHaveLength(1);
    expect(unmet('Check me in for the flight', [], page('Check in for your flight'))).toHaveLength(1);
  });
});

describe('ordinary conversation is answer-provided (.30.5 P1-02)', () => {
  it('conversation creates no obligation and is not unknown/action intent', () => {
    for (const prompt of CONVERSATION) {
      expect(requestedEffects(prompt), prompt).toEqual([]);
      expect(['information', 'draft', 'chat'], prompt).toContain(classifyRequestIntent(prompt));
    }
  });
});

describe('wrong-event evidence never proves (.30.5 P1-01)', () => {
  it('click target label never proves; not-processed/review/invitation segments reject', () => {
    expect(
      unmet('Renew my membership', [], page('Your request was not processed', { target: 'button "Renew membership"' })),
    ).toHaveLength(1);
    expect(
      unmet('Pause my membership', [], page('Review your membership period', { target: 'button "Pause membership"' })),
    ).toHaveLength(1);
    expect(unmet('Pause my membership', [], page('You are invited to pause your membership'))).toHaveLength(1);
    expect(unmet('Renew my membership', [], page('Membership renewed until 2027'))).toEqual([]);
    expect(unmet('Pause my membership', [], page('Membership paused'))).toEqual([]);
  });

  it('send content binds: a contradictory subject rejects, a matching one passes', () => {
    expect(unmet('Send the invoice to Sam', [], page('Message sent to Sam. Subject: Picnic'))).toHaveLength(1);
    expect(unmet('Send the invoice to Sam', [], page('Message sent to Sam. Subject: Invoice'))).toEqual([]);
    expect(unmet('Send the invoice to Sam', [], page('Message sent to Sam'))).toEqual([]);
    expect(unmet('Email Priya the itinerary', [], page('Email sent to Priya. Subject: Lunch'))).toHaveLength(1);
    expect(unmet('Email Priya the itinerary', [], page('Email sent to Priya. Subject: Itinerary for Friday'))).toEqual(
      [],
    );
  });

  it('money direction binds: from the recipient is not to the recipient', () => {
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 from Sam'))).toHaveLength(1);
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 from your account to Sam'))).toEqual([]);
    expect(unmet('Transfer ₹700 to Priya', [], page('Transfer successful ₹700 from Priya'))).toHaveLength(1);
    expect(unmet('Transfer ₹700 to Priya', [], page('Transfer successful ₹700 to Priya'))).toEqual([]);
  });

  it('future-dated proof never counts', () => {
    const future = { at: '2099-01-01T00:00:00.000Z' };
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 to Sam', future))).toHaveLength(1);
    expect(unmet('Renew my membership', [], page('Membership renewed', future))).toHaveLength(1);
    const watchReceipt: OutcomeReceipt = {
      tool: 'watch',
      verb: 'create',
      subject: 'w1|https://example.com/p|Page|||change|||||60|1|3',
      evidence: 'watch · created and active',
      at: '2099-01-01T00:00:00.000Z',
    };
    expect(unmet('Watch this page every 60 minutes', [watchReceipt])).toHaveLength(1);
  });

  it('a labelled fee/tax second amount is allowed; balance/unlabelled ambiguity still rejects', () => {
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 to Sam, fee ₹5'))).toEqual([]);
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 to Sam, tax ₹90'))).toEqual([]);
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 to Sam, ₹5 fee'))).toEqual([]);
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 to Sam, remaining balance ₹5000'))).toHaveLength(
      1,
    );
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 to Sam, ₹5'))).toHaveLength(1);
  });

  it('sign-in: invitation/welcome-back/sign-out never prove; a signed-in state does', () => {
    expect(unmet('Sign in for me', [], page('You are invited to join. Sign out'))).toHaveLength(1);
    expect(unmet('Sign in for me', [], page('Welcome back'))).toHaveLength(1);
    expect(unmet('Sign in for me', [], page('Sign out'))).toHaveLength(1);
    expect(unmet('Sign in for me', [], page('Sign in to continue. Welcome back'))).toHaveLength(1);
    expect(unmet('Sign in for me', [], page('Signed in successfully. Welcome to your dashboard.'))).toEqual([]);
    expect(unmet('Log in to Gmail', [], page('Signed in to Gmail successfully'))).toEqual([]);
    expect(unmet('Log in to Gmail', [], page('Signed in to Yahoo successfully'))).toHaveLength(1);
  });
});

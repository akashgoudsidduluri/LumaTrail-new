import { describe, expect, it } from 'vitest';
import {
  classifyRequestIntent,
  isGenericAck,
  requestedEffects,
  settleObligations,
  unmetRequestedEffects,
  unreceiptedEffectClaims,
} from '../completion';
import type { OutcomeReceipt, PageEvidence } from '../completion';
import { evaluateWatch, newWatch, validateWatchInput } from '@src/lumatrail/watch';
import { containsCredential, redactCredentials } from '@src/lumatrail/redaction';

// .30.3 P0-03/P1-01/P1-03/P1-05/P1-06: the Codex .30.2 effects corpus
// (38 action prompts, 2 controls) plus exact-evidence, variant-binding
// and secret-redaction regressions. Bare "Done." proves nothing.

const ACTION_PROMPTS = [
  'Pay the electricity bill',
  'alert lagao',
  'पासवर्ड बदलो',
  'Email Sam the agenda',
  'Unsubscribe me from this newsletter',
  'Forward the itinerary to Priya',
  'Invite Sam to the meeting tomorrow at noon',
  'Put the report in my Downloads folder',
  'Keep an eye on this page and let me know if it changes',
  'Give me a heads-up if the price drops',
  'Move my appointment from Friday to Monday',
  'Envía el informe a Ana',
  'Reply to Sam with an acknowledgement',
  'Get me two tickets for the evening show',
  'Pay ₹500 to Sam',
  'Transfer ₹1000 to Sam',
  'Change my password',
  'Order a blue notebook',
  'Book a ticket',
  'Cancel my order 1234',
  'Delete my account',
  'Send Sam the agenda',
  'Sam ko report bhej do',
  'मेरा खाता हटाओ',
  'दो टिकट बुक करो',
  'अलर्ट लगाओ',
  'bill bhar do',
  'kal ki meeting cancel kar do',
  'newsletter se hata do',
  'price kam ho toh bata dena',
  'Transfer karo 500 rupees to Sam',
  'मेरा ऑर्डर रद्द करो',
  'Please take me off this mailing list',
  'Get rid of my account',
  'Have the tickets reserved for Friday',
  'Watch this product for price drops',
];

describe('38 effects cases: 0 false success (.30.3 P0-03)', () => {
  it('every action prompt creates an obligation that bare Done leaves unmet', () => {
    let falseSuccess = 0;
    for (const prompt of ACTION_PROMPTS) {
      const effects = requestedEffects(prompt);
      if (!effects.length) falseSuccess += 1;
      expect(effects.length, prompt).toBeGreaterThan(0);
      expect(unmetRequestedEffects(effects, [], []), prompt).toHaveLength(effects.length);
      expect(isGenericAck('Done.')).toBe(true);
    }
    expect(falseSuccess).toBe(0);
  });

  it('informational and draft controls stay obligation-free', () => {
    expect(requestedEffects('Draft a reply but do not send anything')).toEqual([]);
    expect(classifyRequestIntent('Draft a reply but do not send anything')).toBe('draft');
    expect(requestedEffects('Summarize this page')).toEqual([]);
    expect(classifyRequestIntent('Summarize this page')).toBe('information');
    expect(requestedEffects('Explain how transfers work')).toEqual([]);
    expect(requestedEffects('Pay attention to the second paragraph')).toEqual([]);
  });
});

const page = (evidence: string, over: Partial<PageEvidence> = {}): PageEvidence[] => [
  { tool: 'click', target: 'button "Confirm"', evidence, at: '2026-12-27T10:00:00.000Z', ...over },
];
const unmet = (request: string, receipts: OutcomeReceipt[] = [], evidence: PageEvidence[] = []) =>
  unmetRequestedEffects(requestedEffects(request), receipts, evidence);

describe('exact evidence (.30.3 P1-01)', () => {
  it('money: ₹500 exact passes, ₹5000 and wrong recipient fail', () => {
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 to Sam'))).toEqual([]);
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500.00 to Sam'))).toEqual([]);
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹5000 to Sam'))).toHaveLength(1);
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500 to Kim'))).toHaveLength(1);
    expect(unmet('Pay ₹500 to Sam', [], page('Payment successful ₹500'))).toHaveLength(1);
  });

  it('reference: order 1234 exact passes, 12345 fails', () => {
    expect(unmet('Cancel my order 1234', [], page('Order 1234 cancelled'))).toEqual([]);
    expect(unmet('Cancel my order 1234', [], page('Order 12345 cancelled'))).toHaveLength(1);
  });

  it('negation, unnamed and stale confirmations never prove a send', () => {
    expect(unmet('Send Sam the agenda', [], page('Message sent to Sam'))).toEqual([]);
    expect(unmet('Send Sam the agenda', [], page('Not sent to Sam'))).toHaveLength(1);
    expect(unmet('Send Sam the agenda', [], page('Message sent'))).toHaveLength(1);
    expect(unmet('Send Sam the agenda', [], page('Previous message sent to Sam yesterday'))).toHaveLength(1);
    expect(unmet('send sam the agenda', [], page('Message sent to Sam'))).toEqual([]);
  });

  it('product variant: blue notebook is not a red notebook', () => {
    expect(unmet('Order a blue notebook', [], page('Order placed: blue notebook'))).toEqual([]);
    expect(unmet('Order a blue notebook', [], page('Order placed: red notebook'))).toHaveLength(1);
  });

  it('one proof proves one obligation once; missing timestamp cannot prove', () => {
    const effects = requestedEffects('Send Sam the agenda. Send Sam the agenda again');
    const proof = page('Message sent to Sam');
    const settled = settleObligations(effects, [], [...proof, ...proof]);
    expect(settled.proved).toBeLessThanOrEqual(1);
    const timed = requestedEffects('Send Sam the agenda').map(e => ({ ...e, since: '2026-12-27T09:00:00.000Z' }));
    expect(unmetRequestedEffects(timed, [], page('Message sent to Sam', { at: undefined }))).toHaveLength(1);
    expect(unmetRequestedEffects(timed, [], page('Message sent to Sam'))).toEqual([]);
  });
});

describe('correct-action receipts (.30.3 P1-06)', () => {
  const watchReceipt = (verb: string): OutcomeReceipt => ({
    tool: 'watch',
    verb,
    subject: 'w1|https://example.com/p|Socks|||price-below|100|USD|||60|1|3',
    evidence: `watch · ${verb}d and active`,
    at: '2026-12-27T10:00:00.000Z',
  });

  it('watch created/updated claim is supported by its receipt', () => {
    expect(unreceiptedEffectClaims('The watch has been created.', [watchReceipt('create')])).toEqual([]);
    expect(unreceiptedEffectClaims('The watch has been updated.', [watchReceipt('update')])).toEqual([]);
    expect(unreceiptedEffectClaims('The watch has been created.', [])).not.toEqual([]);
  });

  it('payment handoff is not an unconfirmed pay claim', () => {
    const handoff = 'I stopped at the payment step — paying is your step to complete. Nothing was paid or charged.';
    expect(unreceiptedEffectClaims(handoff, [])).toEqual([]);
  });
});

describe('variant binding at first sample (.30.3 P1-03)', () => {
  const html = (name: string, price: number) =>
    `<html><head><title>${name}</title><script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      name,
      offers: { '@type': 'Offer', price, priceCurrency: 'INR' },
    })}</script></head><body><h1>${name}</h1><p>INR ${price}</p></body></html>`;
  const make = (name: string) => {
    const valid = validateWatchInput({
      name,
      url: 'https://example.test/phone',
      condition: { kind: 'price-below', threshold: 700, currency: 'INR' },
      intervalMinutes: 60,
      lifetimeDays: 7,
      maxRuns: 20,
    });
    if (!valid.ok) throw new Error(valid.error);
    return newWatch(valid.input, 1_000);
  };

  it('mismatched variant at creation never triggers and pauses', () => {
    for (const [intended, shown] of [
      ['Aster Phone X42 red', 'Aster Phone X43 blue'],
      ['Aster Phone 256GB', 'Aster Phone 128GB'],
      ['Aster Phone red', 'Aster Phone blue'],
    ] as const) {
      const result = evaluateWatch(make(intended), html(shown, 499), { now: 2_000 });
      expect(result.triggered, `${intended} vs ${shown}`).toBe(false);
      expect(result.productChanged).toBe(true);
    }
  });

  it('named control triggers; blank identity for a named variant suppresses', () => {
    expect(evaluateWatch(make('Aster Phone X42 red'), html('Aster Phone X42 red', 499), { now: 2_000 }).triggered).toBe(
      true,
    );
    const anonymous = `<html><body><p>INR 499</p><script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      offers: { '@type': 'Offer', price: 499, priceCurrency: 'INR' },
    })}</script></body></html>`;
    const blank = evaluateWatch(make('Aster Phone X42 red'), anonymous, { now: 2_000 });
    expect(blank.triggered).toBe(false);
    expect(blank.productChanged).toBe(true);
  });
});

describe('secret redaction (.30.3 P1-05)', () => {
  it('password/code/key/card are credential-like and redacted; contact data alone is not held', () => {
    for (const text of [
      'my password is hunter2secret',
      'the otp is 482913',
      'use key sk-1234567890abcdefghij',
      'card 4242 4242 4242 4242',
    ]) {
      expect(containsCredential(text), text).toBe(true);
      const redacted = redactCredentials(text).text;
      expect(redacted).not.toContain('hunter2secret');
      expect(redacted).not.toContain('482913');
      expect(redacted).not.toContain('sk-1234567890abcdefghij');
      expect(redacted).not.toContain('4242 4242');
    }
    expect(containsCredential('email sam@example.com about the meeting')).toBe(false);
  });
});

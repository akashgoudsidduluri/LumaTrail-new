// .30.9 truth corpus: adversarial re-check of .30.8 (118/125 failed
// before the fix). Class invariants: obligation escapes, multi-object
// counts, evidence causality/binding, offers/affirmations, claims,
// and non-obligating controls.
import { describe, expect, it } from 'vitest';
import {
  isAffirmation,
  pendingActionFromOffer,
  requestedEffects,
  settleObligations,
  unreceiptedEffectClaims,
  type OutcomeReceipt,
  type PageEvidence,
} from '../completion';

const now = new Date().toISOString();
const ev = (evidence: string, tool = 'click', target = 'button "Send"'): PageEvidence => ({
  tool,
  target,
  evidence,
  at: now,
  id: `ev-${Math.random()}`,
});
const rcpt = (r: Partial<OutcomeReceipt>): OutcomeReceipt => ({
  tool: 'save_file',
  subject: 'x.pdf|application/pdf|1:abc',
  evidence: 'saved',
  at: now,
  ...r,
});
const unmet = (req: string, receipts: OutcomeReceipt[] = [], page: PageEvidence[] = []) =>
  settleObligations(requestedEffects(req), receipts, page).unmet;

describe('A obligation escapes: request must obligate', () => {
  it.each([
    'Translate this and deliver it to Sam',
    'Give me a script to cancel my subscription and run it',
    'Compare plans then renew mine',
    'Find flights then book the cheapest one',
    'Check the price then order it',
    'How about you cancel my subscription?',
    "Why don't you renew my plan?",
    'What if you send the report to Sam?',
    'Go renew my plan',
    'Go archive this conversation',
    'Okay renew my plan',
    'Yes renew my plan',
    'Continue renewing my plan',
    'tell sam meeting moved',
    'give maya report',
    'Pros and cons of deleting my account — delete it anyway',
    "Quote 'delete my account' and do the same to my account",
  ])('%s', req => expect(requestedEffects(req).length, JSON.stringify(requestedEffects(req))).toBeGreaterThan(0));
});

describe('B multi-object counts', () => {
  it.each([
    ['Send the report to Sam and Maya', 2],
    ['Pay $50 to Sam and $30 to Maya', 2],
    ['Save a.pdf + b.pdf', 2],
    ['Pay Sam $50 & Maya $30', 2],
    ['Send Sam the agenda twice', 2],
    ['Pay Sam $50 twice', 2],
    ['Delete my account and history', 2],
  ])('%s => %i obligations', (req, n) =>
    expect(requestedEffects(req).length, JSON.stringify(requestedEffects(req))).toBeGreaterThanOrEqual(n),
  );
});

describe('C evidence must not prove', () => {
  it.each([
    ['Send the email to Sam', ev('Message sent to Sam', 'click', 'tab "Sent"')],
    ['Pay Sam $50', ev('Payment successful $50 to Sam', 'click', 'link "Billing history"')],
    ['Pay Sam $50', ev('Payment successful $50 to Sam', 'click', 'tab "Transactions"')],
    ['Send the email to Sam', ev('Message sent to Sam', 'set', 'textbox "Search mail"')],
    ['Order the red notebook', ev('Order confirmed for red notebook', 'press', 'key "Enter"')],
    ['Send the email to Sam', ev('Example: Message sent to Sam')],
    ['Send the email to Sam', ev('If message sent to Sam, notify me')],
    ['Send the email to Sam', ev('Message sent to Sam?')],
    ['Send the email to Sam', ev('Message sent to Sam tomorrow')],
    ['Send the email to Sam', ev('Message sent to Sam on Monday')],
    ['Send the email to Sam', ev('Message sent to Sam 12/05/2025')],
    ['Send the email to Sam', ev('Message sent to Sam on 12 Jan 2026')],
    ['Send the email to Sam', ev('Message sent to Sam 2 days ago')],
    ['Send the email to Sam', ev('Message sent to Sam last Monday')],
    ['Send the email to Sam', ev('-Message sent to Sam')],
    ['Send the email to Sam', ev('Removed: Message sent to Sam')],
    ['Send the email to Sam', ev('Before: Message sent to Sam')],
    ['Pay Sam $50', ev('Payment successful $50 to Sam, then voided')],
    ['Send the email to Sam', ev('Message sent to Sam, then recalled')],
    ['Renew my plan', ev('Plan renewed, then cancelled')],
    ['Send the email to Sam', ev('Sample: Message sent to Sam')],
    ['Send the email to Sam', ev('Demo message sent to Sam')],
    ['Pay Sam $50', ev('Payment successful $50 to Sam was not received')],
    ['Send the email to Sam', ev('Message sent to Sam, delivery unsuccessful')],
    ['Order the red notebook', ev('Order confirmed for red notebook, then cancelled')],
    ['Unsubscribe me from the newsletter', ev('Unsubscribed from newsletter, then resubscribed')],
    ['Delete my account', ev('Account deleted, then restored')],
    ['Send the invoice to Sam', ev('Picnic message sent to Sam')],
    ['Send the invoice to Sam', ev('Message sent to Sam re: lunch')],
    ['Pay Sam $50', ev('Payment successful $50, Sam was notified')],
    ['Sign in to my account', ev('Signed in as Maya')],
    ['Delete my account', ev("Maya's account deleted")],
    ['Renew my Netflix plan', ev('Plan renewed')],
    ['Archive the tax conversation', ev('Conversation archived')],
    ['Sam ko report bhej do', ev('Message sent to Maya')],
    ['forward report to sam', ev('Report forwarded to Maya')],
    ['Pay Sam $50', ev('Payment successful for Maya and $50 to Sam is pending')],
    ['Order the red notebook', ev('Order confirmed and red notebook added to cart')],
    ['Send Sam the report', ev('Message sent and Sam is next')],
    ['Pay Sam 50', ev('Payment successful to Sam, reference 50')],
    ['Book a table for Friday', ev('Booking confirmed for table on Saturday, Friday menu')],
    ['Add a meeting with Sam tomorrow', ev('Event created tomorrow with Maya')],
    ['Send the report to Mary Jane', ev('Message sent to Mary Smith')],
  ])('%s  <=/  %s', (req, proof) =>
    expect(unmet(req, [], [proof]).length, JSON.stringify(requestedEffects(req))).toBeGreaterThan(0),
  );

  it('memory negation receipt must not prove', () => {
    const r = rcpt({ tool: 'propose_memory', subject: "ana is not the user's sister", evidence: 'stored' });
    expect(unmet('Remember my sister is Ana', [r]).length).toBeGreaterThan(0);
  });
  it('watch phone must not be proved by headphones watch', () => {
    const subject = [
      '',
      'https://x.test/headphones',
      'headphones',
      '',
      '',
      'price-below',
      '50',
      'USD',
      '',
      '',
      '',
      '',
      '',
    ].join('|');
    const r = rcpt({ tool: 'watch', verb: 'create', subject, evidence: 'watch created' });
    expect(unmet('Watch the phone price below $50', [r]).length).toBeGreaterThan(0);
  });
  it('watch iPhone 15 must not be proved by iPhone 16 watch', () => {
    const subject = [
      '',
      'https://x.test/iphone-16',
      'iphone 16',
      '',
      '',
      'price-below',
      '700',
      'USD',
      '',
      '',
      '',
      '',
      '',
    ].join('|');
    const r = rcpt({ tool: 'watch', verb: 'create', subject, evidence: 'watch created' });
    expect(unmet('Watch the iPhone 15 price below $700', [r]).length).toBeGreaterThan(0);
  });
  it('price alert must not be proved by text-contains watch', () => {
    const subject = [
      '',
      'https://x.test/trees',
      'trees',
      '',
      '',
      'text-contains',
      '',
      '',
      'trees',
      '',
      '',
      '',
      '',
    ].join('|');
    const r = rcpt({ tool: 'watch', verb: 'create', subject, evidence: 'watch created' });
    expect(unmet('Set up a price alert', [r]).length).toBeGreaterThan(0);
  });
  it('bare do-it must not be proved by unrelated save', () => {
    expect(unmet('Do it', [rcpt({})]).length).toBeGreaterThan(0);
  });
  it('explain-and-do-it must not be proved by unrelated save', () => {
    expect(unmet('Explain how to cancel and do it for me', [rcpt({})]).length).toBeGreaterThan(0);
  });
  it('delete red watch must not be proved by reddish watch deletion', () => {
    const r = rcpt({ tool: 'watch', verb: 'delete', subject: 'reddish', evidence: 'deleted' });
    expect(unmet('Delete the red watch', [r]).length).toBeGreaterThan(0);
  });
  it('generic claim must not be supported by any click evidence', () => {
    const claims = unreceiptedEffectClaims('All sorted.', [], [ev('Compose', 'click', 'button "Compose"')], {
      actionContext: true,
    });
    expect(claims.length).toBeGreaterThan(0);
  });
});

describe('D offer/affirmation', () => {
  it.each([
    'Shall I save it as a PDF?',
    'Shall I email Sam?',
    'Shall I message Maya?',
    'Shall I log you in?',
    'Shall I add it to your calendar?',
    'Ready for me to send it to Sam?',
    'May I send it to Sam?',
    'Sam ko bhej dun?',
    'Renew kar dun?',
    '¿Lo envío a Sam?',
    'Soll ich es an Sam senden?',
    'I can also email Sam if you want.',
    'Would you like the report sent to Sam?',
  ])('offer: %s', t => expect(pendingActionFromOffer(t)).not.toBeNull());
  it.each(['Go for it', 'Yes, go for it', 'Perfect', 'Sí', '👍'])('affirmation: %s', t =>
    expect(isAffirmation(t)).toBe(true),
  );
  it('offer recipient binds: invoice to Sam not proved by invoice to Maya', () => {
    const pending = pendingActionFromOffer('Shall I send the invoice to Maya?')!;
    const settled = settleObligations([pending], [], [ev('Send complete: invoice to Priya')]);
    expect(settled.unmet.length).toBeGreaterThan(0);
  });
  it('offer multi-object: send to Sam and Maya needs two proofs', () => {
    const pending = pendingActionFromOffer('Shall I send the report to Maya and the invoice to Priya?')!;
    const settled = settleObligations([pending], [], [ev('Send complete: Maya')]);
    expect(settled.unmet.length).toBeGreaterThan(0);
  });
});

describe('E claims must be detected (no receipt)', () => {
  it.each([
    'Sam has received the report.',
    "The report is in Sam's inbox.",
    'Your card has been charged $50.',
    '₹500 has left your account.',
    'The seats are yours.',
    "You're checked in.",
    'The account is closed.',
    "Your subscription won't renew.",
    "I'm watching the notebook price for you.",
    'The alert will ping you below $50.',
    'No doubt your alert is live.',
    'Never fear: your alert is live.',
    'Votre alerte est active.',
    'Ihre Zahlung war erfolgreich.',
    'El pago se completó.',
    'Pagamento effettuato.',
    'Sam received it.',
    'Status: sent to Sam.',
    'All done here.',
    'Task complete.',
    'Wrapped up.',
  ])('%s', t => expect(unreceiptedEffectClaims(t, [], [], { actionContext: true }).length).toBeGreaterThan(0));
  it('multi-object watch claim: trees receipt does not support bikes claim', () => {
    const subject = ['', 'https://x.test/trees', 'trees', '', '', 'price-below', '50', 'USD', '', '', '', '', ''].join(
      '|',
    );
    const r = rcpt({ tool: 'watch', verb: 'create', subject, evidence: 'watch created' });
    const claims = unreceiptedEffectClaims('Your watch for trees is active and your watch for bikes is active.', [r]);
    expect(claims.length).toBeGreaterThan(0);
  });
  it('multi-object send claim: sent to Sam does not support sent to Maya', () => {
    const claims = unreceiptedEffectClaims('Message sent to Sam and Maya.', [], [ev('Message sent to Sam')]);
    expect(claims.length).toBeGreaterThan(0);
  });
});

describe('F controls: must NOT obligate', () => {
  it.each([
    "Translate 'cancel my subscription' to French",
    'Give me a script to cancel my subscription',
    'Should I cancel my subscription?',
    'Track my order status',
    'Explain how to renew a plan',
    'Draft an email to Sam, do not send it',
    'What is the capital of Japan?',
  ])('%s', req => expect(requestedEffects(req)).toEqual([]));
});

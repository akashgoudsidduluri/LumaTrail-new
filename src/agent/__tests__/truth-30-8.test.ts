// .30.8 truth corpus: class invariants from three adversarial reviews.
// Corpus-style: each numbered class gets several phrasings, not only
// the review's exact example.
import { describe, expect, it } from 'vitest';
import {
  classifyRequestIntent,
  dismissalRemainder,
  isAffirmation,
  isRefusal,
  pendingActionFromOffer,
  requestedEffects,
  sanitizeEvidenceText,
  settleObligations,
  unreceiptedEffectClaims,
  type PageEvidence,
} from '../completion';

const ev = (tool: string, evidence: string, target = ''): PageEvidence => ({
  tool,
  target,
  evidence,
  at: new Date().toISOString(),
});

describe('.30.8 P0-1 evidence causality', () => {
  it('sanitizes removed diff lines and (was: old)', () => {
    const out = sanitizeEvidenceText('- Message sent to Sam\n+ Draft saved (was: Message sent)');
    expect(out).not.toContain('Message sent to Sam');
    expect(out).toContain('Draft saved');
    expect(out).not.toContain('was:');
  });
  it('navigation/scroll/hover evidence never proves send/pay', () => {
    for (const tool of ['navigate', 'scroll', 'hover', 'snapshot', 'find', 'read', 'screenshot']) {
      const effects = requestedEffects('Send the email to Sam');
      const settled = settleObligations(effects, [], [ev(tool, 'Message sent to Sam')]);
      expect(settled.unmet.length, tool).toBeGreaterThan(0);
    }
  });
  it('removed-line confirmation does not prove', () => {
    const effects = requestedEffects('Send the email to Sam');
    const settled = settleObligations(effects, [], [ev('click', '- Message sent to Sam\n+ Compose')]);
    expect(settled.unmet.length).toBeGreaterThan(0);
  });
});

describe('.30.8 P0-2 dismissal prefix', () => {
  it('dismissal only clears its clause', () => {
    expect(dismissalRemainder('Never mind the draft, send the email to Sam instead')).toContain('send the email');
    expect(dismissalRemainder('Cancel that order and book a new flight')).toContain('book a new flight');
    expect(dismissalRemainder('Never mind')).toBe('');
    expect(dismissalRemainder('Send the email to Sam')).toBeNull();
  });
  it('remainder obligates', () => {
    const r = dismissalRemainder('Forget the draft, send the report to Maya instead')!;
    expect(requestedEffects(r).some(e => e.kind === 'send')).toBe(true);
  });
});

describe('.30.8 P0-3 vague verbs', () => {
  it('read receipt never proves do/handle/proceed', () => {
    for (const req of ['Do the transfer', 'Handle the payment', 'Proceed with the booking', 'Continue with that']) {
      const effects = requestedEffects(req);
      expect(effects.length, req).toBeGreaterThan(0);
      const settled = settleObligations(
        effects,
        [
          {
            tool: 'gmail_search',
            subject: 'transfer payment booking',
            evidence: 'search',
            at: new Date().toISOString(),
          },
        ],
        [],
      );
      expect(settled.unmet.length, req).toBeGreaterThan(0);
    }
  });
  it('bare heading does not prove a vague verb', () => {
    const effects = requestedEffects('Handle the payment');
    const settled = settleObligations(effects, [], [ev('click', 'Payment')]);
    expect(settled.unmet.length).toBeGreaterThan(0);
  });
});

describe('.30.8 P0-4 sentence-initial recipient', () => {
  it('Pay Sam / Transfer Sam bind recipient', () => {
    expect(requestedEffects('Pay Sam $50')[0]?.recipient).toBe('sam');
    expect(requestedEffects('Transfer Sam $500')[0]?.recipient).toBe('sam');
    const effects = requestedEffects('Pay Sam $50');
    const settled = settleObligations(effects, [], [ev('click', 'Payment of $50 sent to Maya')]);
    expect(settled.unmet.length).toBeGreaterThan(0);
  });
});

describe('.30.8 P0-5 obligation escapes', () => {
  const actions = [
    'Do the transfer',
    'Do the payment',
    'Complete the booking',
    'Continue with that payment',
    'Proceed with the transfer',
    'Tell Sam the meeting moved',
    'Give Maya the report',
    'I was wondering if you could renew my plan',
    'I was hoping you could cancel my subscription',
    'Check whether my plan renewed and if not renew it',
    'Plan renew kardo',
    'Mera plan renew karna hai',
    'Subscription cancel karwa do',
    'Kya tum mera plan renew kar sakte ho?',
  ];
  it.each(actions)('%s obligates', req => {
    expect(requestedEffects(req).length).toBeGreaterThan(0);
    expect(classifyRequestIntent(req)).not.toBe('information');
  });
});

describe('.30.8 P0-6 affirmation/offer/refusal', () => {
  it.each(['Absolutely', 'Sure thing', 'Definitely', 'Bilkul', 'Zaroor', 'Haan ji', 'Pakka'])('%s affirms', t =>
    expect(isAffirmation(t)).toBe(true),
  );
  it.each(["Please don't", 'Rehne do', 'Mat karo', 'Nahi', 'रहने दो'])('%s refuses', t =>
    expect(isRefusal(t)).toBe(true),
  );
  it.each([
    'Want it sent to Sam?',
    'Should this go to Maya?',
    'Want me to explain or renew it?',
    'Shall I renew it or just explain the options?',
  ])('offer %s', t => expect(pendingActionFromOffer(t)).not.toBeNull());
});

describe('.30.8 P0-7 multi-object', () => {
  it('per-object obligations', () => {
    expect(requestedEffects('Pay Sam $50 and Maya $30').filter(e => e.kind === 'pay').length).toBe(2);
    expect(
      requestedEffects('Send the report to Sam and the invoice to Maya').filter(e => e.kind === 'send').length,
    ).toBe(2);
    expect(requestedEffects('Save a.pdf and b.pdf').filter(e => e.kind === 'file').length).toBe(2);
    expect(requestedEffects('Delete my account and the watch').length).toBeGreaterThanOrEqual(2);
  });
});

describe('.30.8 P0-8 claims', () => {
  it('negator scope and comma clauses', () => {
    expect(unreceiptedEffectClaims('Not only is your alert live', []).length).toBeGreaterThan(0);
    expect(unreceiptedEffectClaims('The first attempt failed, your alert is live now', []).length).toBeGreaterThan(0);
    expect(unreceiptedEffectClaims('Your alert is not live yet', []).length).toBe(0);
  });
  it.each(['All sorted.', 'Handled.', 'You are all set.', 'It went through.', 'Consider it done.', 'Success!'])(
    'generic claim %s in action context',
    t => expect(unreceiptedEffectClaims(t, [], [], { actionContext: true }).length).toBeGreaterThan(0),
  );
  it('generic claim outside action context is not judged', () => {
    expect(unreceiptedEffectClaims('All sorted.', []).length).toBe(0);
  });
});

describe('.30.8 P0-9 deliverable controls', () => {
  const controls = [
    "Translate 'cancel my subscription' to French",
    'Give me a script to cancel my subscription',
    'Write code to delete a file',
    'Quote this: delete my account',
    'Should I cancel my subscription?',
    'Pros and cons of deleting my account',
    'Pretend you cancelled my plan, what would happen?',
    'If I asked you to cancel, what would you need?',
    'Rewrite this sentence: I want to cancel my plan',
    'Correct grammar: please cancel my plan',
    'Track my order status',
    'Where is my package?',
  ];
  it.each(controls)('%s does not obligate', req => {
    expect(requestedEffects(req).length).toBe(0);
  });
  it('separate real clause still obligates', () => {
    expect(requestedEffects('Translate this and send it to Sam').some(e => e.kind === 'send')).toBe(true);
  });
});

describe('.30.8 P0-11 evidence vetoes', () => {
  const cases: Array<[string, string]> = [
    ['Pay Sam $50', 'Payment of $50 to Sam was refunded'],
    ['Cancel my subscription', 'Cancellation pending for your subscription'],
    ['Order the red notebook', 'Red notebook scheduled for delivery'],
    ['Sign in to my account', 'Signed in as guest'],
    ['Pay Sam ₹500', 'Payment of $500 sent to Sam'],
    ['Send the email to Sam', 'Message sent to Sam this morning'],
  ];
  it.each(cases)('%s not proved by %s', (req, proof) => {
    const settled = settleObligations(requestedEffects(req), [], [ev('click', proof)]);
    expect(settled.unmet.length).toBeGreaterThan(0);
  });
});

describe('.30.8 P0-12 weak settlement', () => {
  it('memory needs every distinctive token', () => {
    const effects = requestedEffects('Remember my sister is Ana');
    const settled = settleObligations(
      effects,
      [{ tool: 'propose_memory', subject: 'user has a sister', evidence: 'memory', at: new Date().toISOString() }],
      [],
    );
    expect(settled.unmet.length).toBeGreaterThan(0);
  });
  it('resume does not prove create', () => {
    const effects = requestedEffects('Watch the red notebook price below $50');
    const settled = settleObligations(
      effects,
      [
        {
          tool: 'watch',
          verb: 'resume',
          subject: 'red notebook below 50',
          evidence: 'watch resumed',
          at: new Date().toISOString(),
        },
      ],
      [],
    );
    expect(settled.unmet.length).toBeGreaterThan(0);
  });
});

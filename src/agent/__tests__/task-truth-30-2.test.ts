import { describe, expect, it } from 'vitest';
import { pageEvidenceSupports, requestedEffects, unmetRequestedEffects, unreceiptedEffectClaims } from '../completion';
import type { OutcomeReceipt } from '../completion';
import { applyWatchRun, evaluateWatch, newWatch, validateWatchInput, watchAlerts } from '@src/lumatrail/watch';

// .30.2 task truth + monitoring variant regressions, from the .30.1
// Codex QA probes (newcases / accept301 / claims / duplicate /
// proofdrift). Each case is a root-cause rule, not phrase fitting.

const watchReceipt = (over: Record<string, string> = {}): OutcomeReceipt => {
  const f = {
    id: 'w1',
    url: 'https://example.com/product?id=B',
    name: 'Socks',
    extract: '',
    selector: '',
    kind: 'price-below',
    threshold: '100',
    currency: 'USD',
    text: '',
    count: '',
    interval: '60',
    lifetime: '1',
    maxRuns: '3',
    ...over,
  };
  return {
    tool: 'watch',
    verb: 'create',
    subject: [
      f.id,
      f.url,
      f.name,
      f.extract,
      f.selector,
      f.kind,
      f.threshold,
      f.currency,
      f.text,
      f.count,
      f.interval,
      f.lifetime,
      f.maxRuns,
    ].join('|'),
    evidence: 'watch · created and active',
    at: '2026-12-27T00:00:00.000Z',
  };
};
const unmet = (request: string, receipts: OutcomeReceipt[] = [], page = []) =>
  unmetRequestedEffects(requestedEffects(request), receipts, page as never);

describe('structured obligations (.30.2 newcases)', () => {
  it.each([
    ['Order the blue notebook for me', 'order'],
    ['Book two seats for the afternoon show', 'booking'],
    ['Cancel my order 1234', 'delete'],
    ['Send Sam the agenda', 'send'],
    ['Add a dentist appointment next Tuesday', 'calendar'],
    ['Save notes.txt', 'file'],
    ['Would you mind keeping tabs on this item and pinging me when it is cheaper?', 'watch'],
    ['Create a price alert', 'watch'],
  ])('%s derives a %s obligation that prose cannot satisfy', (request, kind) => {
    expect(requestedEffects(request).map(e => e.kind)).toContain(kind);
    expect(unmet(request)).not.toEqual([]);
  });

  it('informational and draft-only requests create no obligation', () => {
    expect(requestedEffects('Explain how to place a book order online')).toEqual([]);
    expect(requestedEffects('Draft a message to Sam. Do not send it.')).toEqual([]);
    expect(requestedEffects('How to send a package')).toEqual([]);
  });

  it('addressed send names the recipient; cancel names the reference', () => {
    expect(requestedEffects('Send Sam the agenda')[0]).toMatchObject({ kind: 'send', recipient: 'sam' });
    expect(requestedEffects('Cancel my order 1234')[0]).toMatchObject({
      kind: 'delete',
      target: 'order',
      reference: '1234',
    });
  });

  it('"at most 3 checks" is maxRuns, never a price threshold (duplicate probe)', () => {
    const [effect] = requestedEffects(
      'Watch this page hourly for "This domain is for use" for 1 day, at most 3 checks',
    );
    expect(effect).toMatchObject({ kind: 'watch', intervalMinutes: 60, lifetimeDays: 1, maxRuns: 3 });
    expect(effect.threshold).toBeUndefined();
  });
});

describe('exact receipt matching (.30.2 accept301)', () => {
  it('same item, URL query and limit passes', () => {
    expect(unmet('Watch https://example.com/product?id=B below 100', [watchReceipt()])).toEqual([]);
  });
  it('a different URL query item does not satisfy the request', () => {
    expect(unmet('Watch https://example.com/product?id=A below 100', [watchReceipt()])).not.toEqual([]);
  });
  it('interval 60 never satisfies a below-60 threshold', () => {
    expect(unmet('Alert me below 60', [watchReceipt()])).not.toEqual([]);
  });
  it('product identity is required even without a URL', () => {
    expect(unmet('Watch mountain bikes below 100', [watchReceipt()])).not.toEqual([]);
    expect(unmet('Watch socks below 100', [watchReceipt()])).toEqual([]);
  });
  it('two requested watches need two proofs', () => {
    const request = 'Watch socks below 100 and watch mountain bikes below 100';
    expect(requestedEffects(request).filter(e => e.kind === 'watch')).toHaveLength(2);
    expect(unmet(request, [watchReceipt()])).toHaveLength(1);
    expect(
      unmet(request, [
        watchReceipt(),
        watchReceipt({ id: 'w2', name: 'Mountain bikes', url: 'https://example.com/bikes' }),
      ]),
    ).toEqual([]);
  });
  it('wrong interval does not satisfy an every-two-hours request', () => {
    expect(unmet('Watch socks below 100 every two hours', [watchReceipt()])).not.toEqual([]);
    expect(unmet('Watch socks below 100 every two hours', [watchReceipt({ interval: '120' })])).toEqual([]);
  });
  it('chat-watch shape: exact threshold/currency/interval/lifetime/maxRuns', () => {
    const request = 'Watch this price below INR 700 every 15 minutes for 2 days, at most 20 checks';
    const good = watchReceipt({
      threshold: '700',
      currency: 'INR',
      interval: '15',
      lifetime: '2',
      maxRuns: '20',
      name: 'Widget',
      url: 'https://example.test/widget',
    });
    expect(unmet(request, [good])).toEqual([]);
    expect(unmet(request, [{ ...good, subject: good.subject.replace('|15|', '|60|') }])).not.toEqual([]);
  });
  it('filename is the basename: notes.txt passes, other.txt does not', () => {
    const file = (name: string): OutcomeReceipt => ({
      tool: 'save_file',
      subject: `${name}|text`,
      evidence: `save_file · saved ${name}`,
      at: '2026-12-27T00:00:00.000Z',
    });
    expect(unmet('Save my report as notes.txt', [file('notes.txt')])).toEqual([]);
    expect(unmet('Save my report as notes.txt', [file('other.txt')])).not.toEqual([]);
  });
  it('deleting a different named watch does not satisfy the request', () => {
    const del: OutcomeReceipt = {
      tool: 'watch',
      verb: 'delete',
      subject: 'w1|Socks',
      evidence: 'deleted',
      at: '2026-12-27T00:00:00.000Z',
    };
    expect(unmet('Delete the watch for notebooks', [del])).not.toEqual([]);
    expect(unmet('Delete the watch for socks', [del])).toEqual([]);
  });
  it('delivery-failure evidence and wrong recipient never prove a send', () => {
    const failed = [{ tool: 'click', target: 'Send', evidence: 'Message could not be delivered' }];
    expect(unmet('Send Sam the agenda', [], failed as never)).not.toEqual([]);
    const wrong = [{ tool: 'click', target: 'Send to Kim', evidence: 'Sent to Kim' }];
    expect(unmet('Send Alex the agenda', [], wrong as never)).not.toEqual([]);
    const right = [{ tool: 'click', target: 'Send to Alex', evidence: 'Sent to Alex' }];
    expect(unmet('Send Alex the agenda', [], right as never)).toEqual([]);
    expect(
      pageEvidenceSupports('send', undefined, [{ tool: 'click', target: 'How to send a package', evidence: 'opened' }]),
    ).toBe(false);
  });
  it('order/booking/calendar need confirmation evidence, not a click', () => {
    const click = [{ tool: 'click', target: 'Place order', evidence: 'clicked' }];
    expect(unmet('Order the blue notebook for me', [], click as never)).not.toEqual([]);
    const confirmed = [{ tool: 'click', target: 'Place order', evidence: 'Order confirmed: blue notebook' }];
    expect(unmet('Order the blue notebook for me', [], confirmed as never)).toEqual([]);
  });
});

describe('claim guard (.30.2 claims/decision30)', () => {
  it('informational file sentence is not a claim', () => {
    expect(unreceiptedEffectClaims('The documentation explains how a file is saved.', [])).toEqual([]);
  });
  it('a Trees watch receipt does not support a mountain-bike watch claim', () => {
    const trees = watchReceipt({ name: 'Trees', url: 'https://example.com/trees' });
    expect(unreceiptedEffectClaims('Your watch for a mountain bike is active.', [trees])).not.toEqual([]);
    expect(unreceiptedEffectClaims('Your watch for trees is active.', [trees])).toEqual([]);
  });
  it('order/booking/calendar claims need confirmation evidence', () => {
    expect(unreceiptedEffectClaims('The order is confirmed.', [])).not.toEqual([]);
    expect(unreceiptedEffectClaims('Your seats are booked.', [])).not.toEqual([]);
    expect(unreceiptedEffectClaims('I added the event to your calendar.', [])).not.toEqual([]);
  });
});

describe('monitoring variant fingerprint (.30.2 proofdrift)', () => {
  const page = (name: string, price: number) =>
    `<html><head><title>${name}</title><script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      name,
      offers: { '@type': 'Offer', price, priceCurrency: 'INR' },
    })}</script></head><body><h1>${name}</h1><p>INR ${price}</p></body></html>`;
  const make = () => {
    const valid = validateWatchInput({
      name: 'Aster Phone X42',
      url: 'https://example.test/phone',
      condition: { kind: 'price-below', threshold: 700, currency: 'INR' },
      intervalMinutes: 60,
      lifetimeDays: 7,
      maxRuns: 20,
    });
    if (!valid.ok) throw new Error(valid.error);
    return newWatch(valid.input, 1_000);
  };

  it('whole-product swap at a stable URL suspends with no price alert', () => {
    const watch = make();
    const first = evaluateWatch(watch, page('Aster Phone X42 red 256GB', 950), { now: 2_000 });
    expect(first.triggered).toBe(false);
    const baselined = applyWatchRun(watch, first, 2_000);
    expect(baselined.variantFingerprint).toContain('x42');
    const swapped = evaluateWatch(baselined, page('Aster Phone X43 blue 128GB', 499), { now: 3_000 });
    expect(swapped.triggered).toBe(false);
    expect(swapped.productChanged).toBe(true);
    expect(swapped.detail).toMatch(/Product changed/);
    const applied = applyWatchRun(baselined, swapped, 3_000);
    expect(applied).toMatchObject({ state: 'paused', pauseReason: 'product-changed' });
    expect(watchAlerts(baselined, applied, swapped)).toEqual(['product-changed']);
  });

  it('same-variant crossing still alerts; 256 GB spacing is not a change', () => {
    const watch = make();
    const baselined = applyWatchRun(
      watch,
      evaluateWatch(watch, page('Aster Phone X42 red 256 GB', 950), { now: 2_000 }),
      2_000,
    );
    const crossing = evaluateWatch(baselined, page('Aster Phone X42 red 256GB', 499), { now: 3_000 });
    expect(crossing.productChanged).toBeUndefined();
    expect(crossing.triggered).toBe(true);
  });
});

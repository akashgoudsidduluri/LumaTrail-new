import { describe, expect, it } from 'vitest';
import { applyWatchRun, evaluateWatch, newWatch } from '../watch';
import type { WatchCondition, WatchRecipe } from '../watch';
import { extractFirstPrice, extractPrice, identityMatchesBaseline, parseHtml, productIdentity } from '../watch-extract';

// .30.9 watch identity/EMI regression corpus.

const page = (heading: string, body = '') =>
  `<html><head><title>${heading}</title></head><body><h1>${heading}</h1>${body}</body></html>`;

function watchWith(condition: WatchCondition, overrides: Partial<WatchRecipe> = {}): WatchRecipe {
  const base = newWatch(
    {
      name: 'Aster Phone X42',
      url: 'https://shop.example/phone',
      condition,
      intervalMinutes: 60,
      lifetimeDays: 7,
      maxRuns: 100,
    } as never,
    1_700_000_000_000,
    'w-309',
  );
  return { ...base, ...overrides };
}

describe('intended/pending product (.30.9)', () => {
  it('newWatch populates intendedProduct; first sample binds; OK run clears pending', () => {
    const watch = watchWith(
      { kind: 'price-below', threshold: 10000, currency: 'INR' },
      { pendingProduct: 'Stale Product' },
    );
    expect(watch.intendedProduct).toBe('Aster Phone X42');
    const evaluation = evaluateWatch(watch, page('Aster Phone X42', '<p>Price ₹9,999</p>'));
    expect(evaluation.status).toBe('triggered');
    expect(evaluation.intendedProduct).toBe('Aster Phone X42');
    const next = applyWatchRun(watch, evaluation, Date.now());
    expect(next.pendingProduct).toBeUndefined();
    expect(next.intendedProduct).toBe('Aster Phone X42');
    expect(next.variantFingerprint).toContain('x42');
  });
});

describe('identity for ALL condition kinds (.30.9)', () => {
  const kinds: WatchCondition[] = [
    { kind: 'text-equals', text: 'In stock' },
    { kind: 'item-appears', text: 'Aster' },
    { kind: 'count-at-least', count: 1 },
    { kind: 'text-changes' },
    { kind: 'new-item' },
    { kind: 'item-disappears', text: 'Aster' },
    { kind: 'count-zero' },
    { kind: 'text-contains', text: 'In stock' },
    { kind: 'number-below', threshold: 100 },
  ];
  for (const condition of kinds) {
    it(`${condition.kind} on a swapped product abstains product-changed`, () => {
      const first = watchWith(condition);
      const baseline = evaluateWatch(
        first,
        page('Aster Phone X42', '<p>In stock</p><ul><li>Aster Phone X42</li></ul><p>42</p>'),
      );
      const bound = applyWatchRun(first, baseline, Date.now());
      const swapped = evaluateWatch(
        bound,
        page('Quasar Phone X43', '<p>In stock</p><ul><li>Quasar Phone X43</li></ul><p>42</p>'),
      );
      expect(swapped.triggered).toBe(false);
      expect(swapped.productChanged).toBe(true);
    });
  }
});

describe('identity tokens (.30.9)', () => {
  it('short tokens XL/SE/A/B kept; singularization keeps plus/glass, boys->boy', () => {
    const identity = productIdentity(parseHtml(page('Aster Shoes XL SE A B Plus Glass Boys')));
    for (const token of ['xl', 'se', 'a', 'b', 'plus', 'glass', 'boy']) expect(identity.fingerprint).toContain(token);
  });
  it('heading/structured conflict abstains; union never matches intended structured name', () => {
    const html = `<html><body><h1>Aster Quasar Headphones</h1><script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      name: 'Aster Zephyr Headphones',
      offers: { price: 4999, priceCurrency: 'INR' },
    })}</script><p>Price ₹4,999</p></body></html>`;
    const identity = productIdentity(parseHtml(html));
    expect(identity.conflict).toBe(true);
    const watch = watchWith(
      { kind: 'price-below', threshold: 6000, currency: 'INR' },
      { name: 'Aster Zephyr Headphones', intendedProduct: 'Aster Zephyr Headphones' },
    );
    const evaluation = evaluateWatch(watch, html);
    expect(evaluation.triggered).toBe(false);
    expect(evaluation.productChanged).toBe(true);
  });
  it('benign heading additions do not break baseline', () => {
    const baseline = productIdentity(parseHtml(page('Aster Phone X42')));
    const later = productIdentity(parseHtml(page('Aster Phone X42 Sale Official Store')));
    expect(identityMatchesBaseline(baseline.fingerprint, later)).toBe(true);
  });
  it('offer overlap is exact: Zephyr heading, Quasar offer conflicts', () => {
    const html = `<html><body><h1>Aster Zephyr Headphones</h1><script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      name: 'Aster Quasar Headphones',
      offers: { price: 4999, priceCurrency: 'INR' },
    })}</script><p>Price ₹4,999</p></body></html>`;
    expect(extractPrice(parseHtml(html)).ok).toBe(false);
  });
});

describe('EMI forms and levels (.30.9)', () => {
  const forms = [
    'EMI ₹499/mo Price ₹9,999',
    '₹499 per mo, Price ₹9,999',
    '₹499 p.m. Price ₹9,999',
    '₹499 a month, Price ₹9,999',
    '₹499 x12 Price ₹9,999',
    '12 x ₹499 Price ₹9,999',
    '(EMI ₹499/month) Price ₹9,999',
    'EMI ₹499/month ₹9,999',
    'Price (₹9,999) EMI ₹499/month',
  ];
  for (const form of forms) {
    it(`real price wins: ${form}`, () => {
      expect(extractFirstPrice(form)).toBe(9999);
    });
  }
  it('structured price equal only to EMI amount conflicts', () => {
    const html = `<html><body><h1>Aster Phone X42</h1><script type="application/ld+json">${JSON.stringify({
      '@type': 'Product',
      name: 'Aster Phone X42',
      offers: { price: 499, priceCurrency: 'INR' },
    })}</script><p>EMI ₹499/month</p><p>Price ₹9,999</p></body></html>`;
    expect(extractPrice(parseHtml(html)).ok).toBe(false);
  });
  it('meta price equal only to EMI amount conflicts', () => {
    const html = `<html><head><meta property="product:price:amount" content="499"><meta property="product:price:currency" content="INR"></head><body><h1>Aster Phone X42</h1><p>EMI ₹499/month</p><p>Price ₹9,999</p></body></html>`;
    expect(extractPrice(parseHtml(html)).ok).toBe(false);
  });
  it('selector inside EMI container abstains', () => {
    const html = page(
      'Aster Phone X42',
      '<div class="emi-box"><span class="amt">₹499</span>/month</div><p>Price ₹9,999</p>',
    );
    expect(extractPrice(parseHtml(html), '.amt').ok).toBe(false);
  });
  it('number selector reading EMI figure abstains', () => {
    const watch = watchWith({ kind: 'number-below', threshold: 1000 }, { extract: 'text' as never, selector: '.amt' });
    const evaluation = evaluateWatch(watch, page('Aster Phone X42', '<p class="amt">EMI 499/month</p>'));
    expect(evaluation.triggered).toBe(false);
    expect(evaluation.status).toBe('uncertain');
  });
  it('labelled accessory price does not win; heading conflict at any-price level', () => {
    const accessory = page('Aster Phone X42', '<p>Case Price ₹499</p><p>₹9,999</p>');
    const result = extractPrice(parseHtml(accessory));
    expect(result.ok && result.amount).toBe(9999);
    const headingConflict = page('Aster Phone X42 ₹12,999', '<p>₹9,999</p>');
    expect(extractPrice(parseHtml(headingConflict)).ok).toBe(false);
  });
});

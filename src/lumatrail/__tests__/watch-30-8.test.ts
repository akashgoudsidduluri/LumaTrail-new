// .30.8 watch identity/EMI regressions (P0-21, P0-23).
import { describe, expect, it } from 'vitest';
import { evaluateWatch, type WatchRecipe } from '../watch';
import { extractFirstPrice, identityMatchesBaseline, parseHtml, productIdentity } from '../watch-extract';

const page = (name: string, body: string) =>
  `<html><head><title>${name}</title></head><body><h1>${name}</h1>${body}</body></html>`;

function watch(partial: Partial<WatchRecipe>): WatchRecipe {
  return {
    id: 'w1',
    name: 'Acme Phone Glacier',
    source: { kind: 'page', url: 'https://shop.example/p', render: 'static' },
    url: 'https://shop.example/p',
    extract: 'text',
    condition: { kind: 'text-contains', text: 'In stock' },
    intervalMinutes: 60,
    createdAt: 0,
    expiresAt: Date.now() + 86_400_000,
    maxRuns: 100,
    runs: 0,
    state: 'active',
    onTrigger: 'notify',
    consecutiveFailures: 0,
    consecutiveBlocked: 0,
    history: [],
    ...partial,
  } as WatchRecipe;
}

describe('.30.8 P0-21 variant identity', () => {
  it.each([
    ['Acme Phone Glacier', 'Acme Phone Crimson'],
    ['Acme Watch Titanium', 'Acme Watch Desert'],
    ['Acme Shoes Men', 'Acme Shoes Women'],
    ['Acme Shirt Large', 'Acme Shirt Small'],
    ['Acme Earbud Left', 'Acme Earbud Right'],
  ])('%s baseline does not match %s', (a, b) => {
    const base = productIdentity(parseHtml(page(a, '')));
    const current = productIdentity(parseHtml(page(b, '')));
    expect(base).not.toBeNull();
    expect(current).not.toBeNull();
    expect(identityMatchesBaseline(base!.fingerprint, current!)).toBe(false);
  });
  it('non-price text watch on wrong variant does not trigger', () => {
    const result = evaluateWatch(watch({}), page('Acme Phone Crimson', '<p>In stock</p>'));
    expect(result.triggered).toBe(false);
  });
  it('EMI amount is not the price', () => {
    expect(extractFirstPrice('EMI ₹499 per month, price ₹9,999')).toBe(9999);
    expect(extractFirstPrice('₹499/month EMI')).toBeUndefined();
  });
});

describe('.30.8 P0-23 intended identity separate from display name', () => {
  it('renamed nickname still binds via intendedProduct', () => {
    const result = evaluateWatch(
      watch({ name: 'my phone deal', intendedProduct: 'Acme Phone Glacier' }),
      page('Acme Phone Glacier', '<p>In stock</p>'),
    );
    expect(result.triggered).toBe(true);
  });
  it('resume-accept rebind: intendedProduct updated to pending product matches', () => {
    const result = evaluateWatch(
      watch({ intendedProduct: 'Acme Phone Crimson' }),
      page('Acme Phone Crimson', '<p>In stock</p>'),
    );
    expect(result.triggered).toBe(true);
  });
});

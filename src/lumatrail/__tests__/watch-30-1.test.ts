// .30.1 P1-4: wrong-variant offers abstain (model code, colour), and
// movie/help/browse/edit phrasings are not watch-creation intent.
import { describe, expect, it } from 'vitest';
import { extractPrice, extractProductPreview, parseHtml } from '../watch-extract';
import { hasExplicitWatchIntent, watchIntentRefusal } from '../watch-intent';

const page = (heading: string, offerName: string) =>
  `<h1>${heading}</h1><script type="application/ld+json">` +
  JSON.stringify({ '@type': 'Product', name: offerName, offers: { price: 499, priceCurrency: 'INR' } }) +
  '</script>';
const binds = (heading: string, offerName: string) => {
  const preview = extractProductPreview(parseHtml(page(heading, offerName)));
  return preview.ok && preview.amount === 499;
};

describe('variant identity: model code and colour', () => {
  it('X42 heading + X43 offer abstains; X42 offer binds', () => {
    expect(binds('Aster Phone X42', 'Aster Phone X43')).toBe(false);
    expect(extractPrice(parseHtml(page('Aster Phone X42', 'Aster Phone X43'))).ok).toBe(false);
    expect(binds('Aster Phone X42', 'Aster Phone X42')).toBe(true);
  });
  it('missing model code on the offer abstains (unverified variant)', () => {
    expect(binds('Aster Phone X42', 'Aster Phone')).toBe(false);
    expect(binds('Aster Phone 15', 'Aster Phone 16')).toBe(false);
    expect(binds('Aster Phone 15', 'Aster Phone 15')).toBe(true);
  });
  it('red heading + blue offer abstains; red offer binds; colourless offer abstains', () => {
    expect(binds('Aster Wireless Headphones Red', 'Aster Wireless Headphones Blue')).toBe(false);
    expect(binds('Aster Wireless Headphones Red', 'Aster Wireless Headphones Red')).toBe(true);
    expect(binds('Aster Wireless Headphones Red', 'Aster Wireless Headphones')).toBe(false);
  });
  it('plain matching product still binds', () => {
    expect(binds('Aster Wireless Headphones', 'Aster Wireless Headphones')).toBe(true);
    expect(binds('Aster Phone 256GB', 'Aster Phone 256GB')).toBe(true);
    expect(binds('Aster Phone 256GB', 'Aster Phone 128GB')).toBe(false);
  });
});

describe('watch intent: movie/help/browse/edit ineligible', () => {
  it('movie/trailer viewing is not monitoring', () => {
    for (const t of [
      'Watch this movie trailer',
      'Watch the trailer',
      'Watch the new film tonight',
      'Play the product video',
      'Watch this episode',
    ])
      expect(hasExplicitWatchIntent(t), t).toBe(false);
  });
  it('help/explanation questions are not creation', () => {
    for (const t of [
      'How do I set a price alert?',
      'How to set up a price alert',
      'What is a price alert?',
      'Explain how price alerts work',
      'Tell me how to watch prices',
      'How can I monitor a price?',
    ])
      expect(hasExplicitWatchIntent(t), t).toBe(false);
  });
  it('browsing or editing existing watches does not create', () => {
    expect(watchIntentRefusal('Show me my price alerts', 'create')).not.toBeNull();
    expect(watchIntentRefusal('List my watches', 'create')).not.toBeNull();
    expect(watchIntentRefusal('Change my price alert to every hour', 'create')).not.toBeNull();
    // The same edit phrasing is eligible for update.
    expect(watchIntentRefusal('Change my price alert to every hour', 'update')).toBeNull();
  });
  it('direct requests stay eligible, including question form', () => {
    for (const t of [
      'Watch prices for this item',
      'Can you watch this price?',
      'Alert me when it drops',
      'Watch the trailer page and alert me when tickets drop',
      'Set up a price alert below 700',
    ])
      expect(hasExplicitWatchIntent(t), t).toBe(true);
  });
});

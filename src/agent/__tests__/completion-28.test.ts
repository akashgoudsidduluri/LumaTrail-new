// .28 B: canceled/unavailable/failed outcome tools cannot yield Done(success).
import { describe, expect, it } from 'vitest';
import { unresolvedFrom, unresolvedLines, unresolvedRefusal } from '../completion';
import { watchIntentRefusal } from '@src/lumatrail/watch-intent';
import { extractProductPreview, parseHtml } from '@src/lumatrail/watch-extract';

describe('unresolved outcome tools', () => {
  it('classifies unavailable, canceled, blocked, failed', () => {
    expect(unresolvedFrom('watch', true, 'error: watch is not available in this run.')?.state).toBe('unavailable');
    expect(unresolvedFrom('watch', true, 'user declined the watch')?.state).toBe('canceled');
    expect(unresolvedFrom('save_file', true, 'refused: not approved')?.state).toBe('blocked');
    expect(unresolvedFrom('gmail_search', true, 'error: boom')?.state).toBe('failed');
    expect(unresolvedFrom('watch', false, 'created')).toBeNull();
    expect(unresolvedFrom('read', true, 'error: boom')).toBeNull();
    const items = [unresolvedFrom('watch', true, 'error: watch is not available in this run.')!];
    expect(unresolvedRefusal(items)).toContain('done(success) is not allowed');
    expect(unresolvedLines(items)[0]).toContain('Safe retry');
  });
  it('watch intent: negation and noun uses refused, Spanish alert accepted', () => {
    for (const t of [
      'Find a watch under 2000',
      'Compare monitor prices',
      'Do not watch this page',
      'Watch the product video',
    ])
      expect(watchIntentRefusal(t, 'create'), t).not.toBeNull();
    expect(watchIntentRefusal('Avísame cuando baje el precio', 'create')).toBeNull();
    expect(watchIntentRefusal('Watch this page and alert me when price drops', 'create')).toBeNull();
  });
  it('variant price identity abstains (Pro heading, Mini offer)', () => {
    const html =
      '<h1>Aster Wireless Headphones Pro</h1><script type="application/ld+json">' +
      JSON.stringify({
        '@type': 'Product',
        name: 'Aster Wireless Headphones Mini',
        offers: { price: 499, priceCurrency: 'INR' },
      }) +
      '</script>';
    const preview = extractProductPreview(parseHtml(html));
    expect(preview.ok && preview.amount === 499).toBe(false);
  });
});

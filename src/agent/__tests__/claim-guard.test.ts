import { describe, expect, it } from 'vitest';
import { extractAmounts, guardSummary, identityRefusal } from '../claim-guard';

const NOW = new Date('2026-12-25T10:47:00.000Z'); // 16:17 IST

describe('amount extraction', () => {
  it('normalises currency formats to one value', () => {
    expect(extractAmounts('₹44,999 and Rs. 44999 and INR 44,999.00')).toEqual([{ raw: '₹44,999', value: 44999 }]);
    expect(extractAmounts('subtotal: 1,673 · costs 499 · 17603 at 21:05')).toEqual([
      { raw: '1,673', value: 1673 },
      { raw: '499', value: 499 },
    ]);
  });
});

describe('guardSummary (BUG-05)', () => {
  const observed = [
    { text: 'DELL 5420 ₹47,879 · Acer ₹45,990', site: 'flipkart.com' },
    { text: 'results list', site: 'flipkart.com' },
  ];

  it('labels a price no observed result supports (the B5 false ₹44,999)', () => {
    const r = guardSummary('The DELL 5420 costs ₹44,999.', { observed, truncated: false, now: NOW });
    expect(r.unverified).toEqual([{ raw: '₹44,999', value: 44999 }]);
    expect(r.text).toContain('**Unverified — not in any observed result:** ₹44,999');
  });

  it('names the observed source for a verified price with no citation', () => {
    const r = guardSummary('The DELL 5420 costs ₹47,879.', { observed, truncated: false, now: NOW });
    expect(r.unverified).toEqual([]);
    expect(r.text).toContain('**Sources (observed):** ₹47,879 (flipkart.com)');
  });

  it('leaves a cited, verified answer untouched; user-supplied amounts are supported', () => {
    const cited = 'Observed on flipkart.com: DELL ₹47,879, within your ₹50,000 budget.';
    const r = guardSummary(cited, { observed, userText: 'laptops under ₹50,000', truncated: false, now: NOW });
    expect(r.text).toBe(cited);
    expect(r.unverified).toEqual([]);
  });

  it('appends a completeness caveat to a list built on truncated observations', () => {
    const list = 'Trains:\n- 17685 06:05\n- 12727 21:40';
    const r = guardSummary(list, { observed, truncated: true, now: NOW });
    expect(r.caveat).toBe(true);
    expect(r.text).toContain('this list may be incomplete');
    // Already caveated, or no truncation: untouched.
    expect(guardSummary(`${list}\nPartial list.`, { observed, truncated: true, now: NOW }).caveat).toBe(false);
    expect(guardSummary(list, { observed, truncated: false, now: NOW }).text).toBe(list);
  });

  it('corrects an invented check time from the extension clock, not schedule times', () => {
    const r = guardSummary('Checked at ~15:48 IST; no change. Train 17603 leaves 21:05.', {
      observed,
      truncated: false,
      now: NOW,
      timeZone: 'Asia/Kolkata',
    });
    expect(r.clockCorrected).toBe(true);
    expect(r.text).toContain('extension clock reads 16:17 (Asia/Kolkata)');
    const ok = guardSummary('Checked at 16:10 IST. Train 17603 leaves 21:05.', {
      observed,
      truncated: false,
      now: NOW,
      timeZone: 'Asia/Kolkata',
    });
    expect(ok.clockCorrected).toBe(false);
  });
});

describe('identityRefusal (BUG-05: invented pincode)', () => {
  const labels = new Map([
    ['a1', '[a1] textbox "Enter pincode"'],
    ['a2', '[a2] textbox "Search products"'],
    ['a3', '[a3] textbox "Email address"'],
    ['a4', '[a4] textbox "Full name"'],
  ]);
  const base = { refLabels: labels, userText: 'find laptops under 50000', observedText: 'laptops ₹47,879' };

  it('refuses an invented pincode the user never supplied', () => {
    const r = identityRefusal({ tool: 'set', args: { target: { ref: 'a1' }, value: '400049' }, ...base });
    expect(r).toContain('refused: this pincode was not supplied by the user');
    expect(r).toContain('ask_user');
    expect(r).not.toContain('400049');
  });

  it('allows a pincode the user supplied, in message or steering', () => {
    expect(
      identityRefusal({
        tool: 'set',
        args: { target: { ref: 'a1' }, value: '500001' },
        ...base,
        userText: 'deliver to 500001',
      }),
    ).toBeNull();
  });

  it('refuses invented email/name; allows a 6-digit search on a search field', () => {
    expect(identityRefusal({ tool: 'set', args: { target: { ref: 'a3' }, value: 'a@b.example' }, ...base })).toContain(
      'email address',
    );
    expect(identityRefusal({ tool: 'set', args: { target: { ref: 'a4' }, value: 'John Doe' }, ...base })).toContain(
      'personal detail',
    );
    expect(identityRefusal({ tool: 'set', args: { target: { ref: 'a2' }, value: '176003' }, ...base })).toBeNull();
  });

  it('checks every fill_form field and type text', () => {
    expect(
      identityRefusal({
        tool: 'fill_form',
        args: {
          fields: [
            { target: { ref: 'a2' }, value: 'laptop' },
            { target: { ref: 'a1' }, value: '110001' },
          ],
        },
        ...base,
      }),
    ).toContain('pincode');
    expect(identityRefusal({ tool: 'type', args: { target: { ref: 'a3' }, text: 'x@y.example' }, ...base })).toContain(
      'email address',
    );
  });
});

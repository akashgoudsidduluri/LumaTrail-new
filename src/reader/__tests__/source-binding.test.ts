import { describe, expect, it } from 'vitest';
import { draftMatchesBinding, sourceBindingChanged } from '../source-binding';

describe('reader pre-capture draft binding (.31 P2-04)', () => {
  const amber = { tabId: 7, url: 'https://example.com/amber' };
  const indigoSameTab = { tabId: 7, url: 'https://example.com/indigo' };
  it('same-tab navigation before first capture is a change', () => {
    expect(sourceBindingChanged(amber, indigoSameTab, 7)).toBe(true);
    expect(sourceBindingChanged(amber, amber, 7)).toBe(false);
    expect(sourceBindingChanged(amber, { tabId: 8, url: amber.url }, 7)).toBe(true);
    expect(sourceBindingChanged(null, amber, 0)).toBe(false);
    expect(sourceBindingChanged(amber, null, 7)).toBe(true);
  });
  it('unsent draft matches only its bound document', () => {
    expect(draftMatchesBinding('Amber draft', amber, indigoSameTab)).toBe(false);
    expect(draftMatchesBinding('Amber draft', amber, amber)).toBe(true);
    expect(draftMatchesBinding('', amber, indigoSameTab)).toBe(true);
    expect(draftMatchesBinding('Amber draft', null, indigoSameTab)).toBe(true);
  });
});

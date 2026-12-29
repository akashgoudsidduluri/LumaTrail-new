import { describe, expect, it } from 'vitest';
import { classifyScrubReply } from '../export-scrub';

describe('redacted export scrub reply (.31 P1-05)', () => {
  it('accepts only a string text member', () => {
    expect(classifyScrubReply({ ok: true, text: '# safe' })).toEqual({ ok: true, text: '# safe' });
    // The .31 bug shape: nested { text, redactions } object.
    const nested = classifyScrubReply({ ok: true, text: { text: '# raw', redactions: [] } });
    expect(nested).toMatchObject({ ok: false, kind: 'malformed' });
  });
  it('distinguishes locked, unavailable and malformed; never raw fallback', () => {
    expect(classifyScrubReply({ ok: false, code: 'vault-locked', error: 'Vault is locked' })).toMatchObject({
      ok: false,
      kind: 'locked',
    });
    expect(classifyScrubReply(null)).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(classifyScrubReply(undefined)).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(classifyScrubReply({ ok: false })).toMatchObject({ ok: false, kind: 'malformed' });
    expect(classifyScrubReply({ ok: false, error: 'boom' })).toMatchObject({ ok: false, kind: 'unavailable' });
  });
});

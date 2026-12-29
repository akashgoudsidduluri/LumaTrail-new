import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyOutcome,
  pageEvidenceSupports,
  requestedEffects,
  settleObligations,
  unmetRequestedEffects,
  unreceiptedEffectClaims,
} from '../completion';
import { mergeLedger, summaryText } from '../compaction';
import { legacyWorkspaceFromRawConfig, principalSwitch } from '@src/store/principal';
import { fetchWithTimeout } from '@src/lumatrail/connector-apis';
import { whatsNewRelease } from '@src/ui/whats-new';
import { evaluateWatch, newWatch, validateWatchInput } from '@src/lumatrail/watch';

// .30.2 independent-evaluation fixes: regression suite.
const receipt = (tool: string, input: unknown) => applyOutcome([], tool, input, false, 'ok').receipt!;
const kinds = (r: string) => requestedEffects(r).map(e => e.kind);

describe('receipts are single-use and time-bound (P0)', () => {
  it('consumed receipt never proves a second identical obligation', () => {
    const r = receipt('watch', {
      action: 'create',
      url: 'https://ex.com/p',
      name: 'Phone',
      conditionKind: 'price-below',
      threshold: 700,
      currency: 'INR',
    });
    const first = settleObligations(requestedEffects('Watch this price below INR 700'), [r]);
    expect(first.unmet).toEqual([]);
    expect(first.receipts[0].consumed).toBe(true);
    const second = settleObligations(requestedEffects('Watch this price below INR 700'), first.receipts);
    expect(second.unmet).toHaveLength(1);
  });
  it('receipt minted before the obligation was asked never proves it', () => {
    const r = { ...receipt('save_file', { filename: 'a.csv', content: 'x' }), at: '2026-12-01T00:00:00.000Z' };
    const obligation = { ...requestedEffects('Save a.csv')[0], since: '2026-12-27T00:00:00.000Z' };
    expect(unmetRequestedEffects([obligation], [r])).toHaveLength(1);
    const fresh = { ...r, at: '2026-12-27T00:01:00.000Z' };
    expect(unmetRequestedEffects([obligation], [fresh])).toEqual([]);
  });
  it('consumed page evidence never proves a second send', () => {
    const ev = [{ tool: 'click', target: 'Send', evidence: 'Message sent to Sam', at: '2026-12-27T00:00:00.000Z' }];
    const first = settleObligations(requestedEffects('Send Sam the agenda'), [], ev);
    expect(first.unmet).toEqual([]);
    expect(settleObligations(requestedEffects('Send Sam the agenda'), [], first.page).unmet).toHaveLength(1);
  });
  it('stale page evidence from before the request does not prove it', () => {
    const obligation = { ...requestedEffects('Send Sam the agenda')[0], since: '2026-12-27T10:00:00.000Z' };
    const stale = [{ tool: 'click', target: 'Send', evidence: 'Message sent to Sam', at: '2026-12-26T10:00:00.000Z' }];
    expect(unmetRequestedEffects([obligation], [], stale)).toHaveLength(1);
  });
});

describe('page evidence: label/stale never proves (P0)', () => {
  it('Send label + page change, no confirmation: unproved', () => {
    expect(
      pageEvidenceSupports('send', undefined, [{ tool: 'click', target: 'button "Send"', evidence: 'page changed' }]),
    ).toBe(false);
  });
  it('Delete account label opening a confirm dialog: unproved', () => {
    expect(
      pageEvidenceSupports('delete', 'account', [
        { tool: 'click', target: 'button "Delete account"', evidence: 'Are you sure? Confirm deletion' },
      ]),
    ).toBe(false);
  });
  it('order confirmation in label only: unproved; in evidence: proved', () => {
    expect(
      pageEvidenceSupports('order', undefined, [{ tool: 'click', target: 'Order confirmed', evidence: 'clicked' }]),
    ).toBe(false);
    expect(
      pageEvidenceSupports(
        'order',
        undefined,
        [{ tool: 'click', target: 'Place order', evidence: 'Order confirmed: notebook' }],
        ['notebook'],
      ),
    ).toBe(true);
  });
  it('confirmation for a different amount never proves pay/transfer', () => {
    expect(
      pageEvidenceSupports(
        'pay',
        undefined,
        [{ tool: 'click', target: 'Pay', evidence: 'Payment successful ₹100' }],
        ['500'],
      ),
    ).toBe(false);
    expect(
      pageEvidenceSupports(
        'pay',
        undefined,
        [{ tool: 'click', target: 'Pay', evidence: 'Payment successful ₹500 to Sam' }],
        ['500'],
      ),
    ).toBe(true);
  });
});

describe('effect classes: pay/transfer/unsubscribe/password/email/Hindi (P0)', () => {
  it('creates obligations', () => {
    expect(kinds('Pay the electricity bill')).toContain('pay');
    expect(kinds('Pay ₹500 to Sam')).toContain('pay');
    expect(kinds('Transfer ₹1000 to Sam')).toEqual(['transfer']);
    expect(kinds('Send money to Sam')).toEqual(['transfer']);
    expect(kinds('Unsubscribe me from this newsletter')).toContain('unsubscribe');
    expect(kinds('Change my password')).toContain('password');
    expect(kinds('Reset my password')).toContain('password');
    expect(kinds('Email the report to Sam')).toContain('send');
  });
  it('informational/negated create none', () => {
    expect(requestedEffects('How do I pay this bill?')).toEqual([]);
    expect(requestedEffects('Do not pay the bill yet')).toEqual([]);
    expect(requestedEffects('Pay attention to the price')).toEqual([]);
    expect(requestedEffects('How do I change my password?')).toEqual([]);
    expect(requestedEffects('What is a money transfer?')).toEqual([]);
  });
  it('Hindi/Hinglish obligations', () => {
    expect(kinds('Price alert lagao, price kam ho to batao')).toContain('watch');
    expect(kinds('File save karo')).toContain('file');
    expect(kinds('Sam ko message bhej do')).toContain('send');
    expect(kinds('Yaad rakho mera sheher Hyderabad hai')).toContain('memory');
    expect(kinds('Order kar do ye notebook')).toContain('order');
    expect(kinds('Paisa bhej do Sam ko')).toContain('transfer');
    expect(kinds('अलर्ट लगाओ')).toContain('watch');
    expect(kinds('फ़ाइल सेव करो')).toContain('file');
    expect(kinds('भेज दो')).toContain('send');
    expect(kinds('याद रखो')).toContain('memory');
    expect(kinds('पासवर्ड बदलो')).toContain('password');
    expect(requestedEffects('Alert mat lagao')).toEqual([]);
    expect(requestedEffects('कैसे पेमेंट करूँ?')).toEqual([]);
  });
  it('unreceipted claims for new kinds flagged, confirmation supports', () => {
    for (const text of ['Payment done.', 'Money transferred to Sam.', 'You are unsubscribed.', 'Password changed.'])
      expect(unreceiptedEffectClaims(text, []), text).not.toEqual([]);
    expect(
      unreceiptedEffectClaims('Payment done.', [], [{ tool: 'click', target: 'Pay', evidence: 'Payment successful' }]),
    ).toEqual([]);
  });
  it('pay obligation unmet without confirmation, met with it', () => {
    expect(unmetRequestedEffects(requestedEffects('Pay ₹500 to Sam'), [], [])).toHaveLength(1);
    expect(
      unmetRequestedEffects(
        requestedEffects('Pay ₹500 to Sam'),
        [],
        [{ tool: 'click', target: 'Pay', evidence: 'Payment successful ₹500 to Sam' }],
      ),
    ).toEqual([]);
  });
});

describe('P1 pure fixes', () => {
  it('legacy scope: email is never an ownership key (.30.3 sealed)', () => {
    const base = {
      serverUrl: 'https://s',
      email: 'a@b.c',
      token: 't'.repeat(32),
      tokenServerUrl: 'https://s',
      tokenEmail: 'a@b.c',
      principalId: 'acct-a-12345678',
      tokenPrincipalId: 'acct-a-12345678',
    };
    expect(legacyWorkspaceFromRawConfig(base)).toBeNull();
    expect(legacyWorkspaceFromRawConfig({ ...base, principalId: '', tokenPrincipalId: '' })).toBeNull();
    expect(legacyWorkspaceFromRawConfig({ ...base, token: '' })).toBeNull();
  });
  it('principalSwitch: pending->account same server is not a switch; sign-out is', () => {
    const pending = {
      serverUrl: 'https://s',
      email: 'a@b.c',
      token: 't'.repeat(32),
      tokenServerUrl: 'https://s',
      tokenEmail: 'a@b.c',
      principalId: '',
      tokenPrincipalId: '',
    };
    const account = { ...pending, principalId: 'acct-a-12345678', tokenPrincipalId: 'acct-a-12345678' };
    expect(principalSwitch(pending, account)).toBe(false);
    expect(principalSwitch(account, { ...account, token: '' })).toBe(true);
    expect(principalSwitch(account, account)).toBe(false);
  });
  it('compaction ledger hard bound incl. writes; summary capped', () => {
    const lines = Array.from({ length: 500 }, (_, i) => ({
      turn: i,
      kind: 'write' as const,
      text: `click button "Delete item ${i}" submit allowed`,
      toolCallId: `t${i}`,
    }));
    const merged = mergeLedger(lines, 2000, new Set());
    const size = merged.reduce((n, l) => n + l.text.length + 12, 0);
    expect(size).toBeLessThanOrEqual(2200);
    expect(merged[0].text).toContain('collapsed');
    expect(summaryText('x'.repeat(50_000)).length).toBeLessThan(13_000);
  });
  it('connector fetch carries a deadline signal', async () => {
    let seen: RequestInit | undefined;
    await fetchWithTimeout('https://example.test', {}, 1000, (async (_u: unknown, init: RequestInit) => {
      seen = init;
      return new Response('{}');
    }) as never);
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });
  it('whats-new patch entry wins', () => {
    expect(whatsNewRelease('0.30.2')).toBe('0.30.2');
    expect(whatsNewRelease('0.30.1')).toBe('0.30');
  });
  it('variant identity applies even with a selector (no bypass)', () => {
    const valid = validateWatchInput({
      name: 'Phone',
      url: 'https://ex.com/p',
      selector: '.price',
      condition: { kind: 'price-below', threshold: 700, currency: 'INR' },
      intervalMinutes: 60,
      lifetimeDays: 2,
      maxRuns: 20,
    });
    if (!valid.ok) throw new Error(valid.error);
    const watch = newWatch(valid.input, Date.now(), 'w1');
    const first = evaluateWatch(watch, '<h1>Aster Phone X42 Red 256GB</h1><p class="price">₹950</p>');
    expect(first.variantFingerprint).toBeTruthy();
    const swapped = evaluateWatch(
      { ...watch, variantFingerprint: first.variantFingerprint, baselineProduct: first.baselineProduct },
      '<h1>Aster Phone X43 Blue 128GB</h1><p class="price">₹499</p>',
    );
    expect(swapped.triggered).toBe(false);
    expect(swapped.productChanged).toBe(true);
  });
});

describe('principal backfill race (P0)', () => {
  const store = new Map<string, unknown>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: async (key: string | string[] | null) => {
            if (key === null) return Object.fromEntries(store);
            const keys = Array.isArray(key) ? key : [key];
            return Object.fromEntries(keys.map(k => [k, structuredClone(store.get(k))]));
          },
          set: async (obj: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
          },
          remove: async (key: string | string[]) => {
            for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
          },
          onChanged: { addListener: () => undefined },
        },
        onChanged: { addListener: () => undefined },
      },
    });
  });
  it('late backfill for A never binds B token to A principal', async () => {
    const { setSyncConfig, getSyncConfig } = await import('@src/store/sync');
    const { syncIdentityStatus } = await import('@src/extension/sync-client');
    await setSyncConfig({
      serverUrl: 'https://sync.example',
      email: 'a@example.test',
      token: 'a'.repeat(32),
      tokenServerUrl: 'https://sync.example',
      tokenEmail: 'a@example.test',
      principalId: '',
      tokenPrincipalId: '',
    });
    let resolveFetch!: (r: Response) => void;
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>(resolve => {
          resolveFetch = resolve;
        }),
    );
    const pending = syncIdentityStatus();
    await new Promise(r => setTimeout(r, 10));
    // User switches to B while /v1/account for A is in flight.
    await setSyncConfig({
      serverUrl: 'https://sync.example',
      email: 'b@example.test',
      token: 'b'.repeat(32),
      tokenServerUrl: 'https://sync.example',
      tokenEmail: 'b@example.test',
      principalId: 'acct-b-12345678',
      tokenPrincipalId: 'acct-b-12345678',
    });
    resolveFetch(
      new Response(JSON.stringify({ email: 'a@example.test', principalId: 'acct-a-12345678' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await pending;
    const config = await getSyncConfig();
    expect(config.email).toBe('b@example.test');
    expect(config.principalId).toBe('acct-b-12345678');
    expect(config.tokenPrincipalId).toBe('acct-b-12345678');
  });
  it('normal backfill binds the pending session', async () => {
    const { setSyncConfig, getSyncConfig } = await import('@src/store/sync');
    const { syncIdentityStatus } = await import('@src/extension/sync-client');
    await setSyncConfig({
      serverUrl: 'https://sync.example',
      email: 'a@example.test',
      token: 'a'.repeat(32),
      tokenServerUrl: 'https://sync.example',
      tokenEmail: 'a@example.test',
      principalId: '',
      tokenPrincipalId: '',
    });
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ email: 'a@example.test', principalId: 'acct-a-12345678' }), { status: 200 }),
    );
    await syncIdentityStatus();
    expect((await getSyncConfig()).principalId).toBe('acct-a-12345678');
  });
});

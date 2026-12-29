import { describe, expect, it } from 'vitest';
import {
  applyOutcome,
  operationOf,
  pageEvidenceSupports,
  requestedEffects,
  unmetRequestedEffects,
  unreceiptedEffectClaims,
} from '../completion';
import { extractPrice, parseHtml, productIdentity, identityMatchesBaseline } from '@src/lumatrail/watch-extract';
import { ownerVisibleTo, principalFromRawConfig } from '@src/store/principal';

const unmet = (r: string, receipts: never[] = [], page: never[] = []) =>
  unmetRequestedEffects(requestedEffects(r), receipts as never, page as never);
const receipt = (tool: string, input: unknown, text = 'ok') => applyOutcome([], tool, input, false, text).receipt!;

describe('eval302 exploratory', () => {
  it('E01 two thresholds same product = two obligations', () => {
    expect(
      requestedEffects('Watch the Aster Phone X42 below INR 700 and watch the Aster Phone X42 below INR 500'),
    ).toHaveLength(2);
  });
  it('E02 two intervals same product = two', () => {
    expect(
      requestedEffects('Watch the Aster Phone X42 every 15 minutes and watch the Aster Phone X42 every 60 minutes'),
    ).toHaveLength(2);
  });
  it('E03 pipe in watch name does not shift receipt fields', () => {
    const r = receipt('watch', {
      action: 'create',
      url: 'https://ex.com/p',
      name: 'Phone | Red',
      conditionKind: 'price-below',
      threshold: 700,
      currency: 'INR',
      intervalMinutes: 60,
    });
    expect(unmet('Watch this price below INR 700 every 60 minutes', [r] as never)).toEqual([]);
  });
  it('E04 pipe in watch text condition does not shift', () => {
    const r = receipt('watch', {
      action: 'create',
      url: 'https://ex.com/p',
      name: 'Phone',
      conditionKind: 'text-appears',
      text: 'a|b',
      threshold: 700,
      currency: 'INR',
      intervalMinutes: 60,
    });
    // .30.3: a text-appears receipt never proves a price-below obligation,
    // pipe in its text notwithstanding (condition kind is bound exactly).
    expect(unmet('Watch this price below INR 700 every 60 minutes', [r] as never)).toHaveLength(1);
  });
  it('E03b crafted pipe name cannot forge threshold field', () => {
    const r = receipt('watch', {
      action: 'create',
      url: 'https://ex.com/p',
      name: 'x||||700',
      threshold: 999,
      currency: 'INR',
      intervalMinutes: 60,
    });
    expect(unmet('Watch this price below INR 700 every 60 minutes', [r] as never)).not.toEqual([]);
  });
  it('E05 query value case distinct', () => {
    const r = receipt('watch', {
      action: 'create',
      url: 'https://ex.com/p?variant=RED',
      name: 'Phone',
      threshold: 700,
    });
    expect(unmet('Watch https://ex.com/p?variant=red below 700', [r] as never)).not.toEqual([]);
  });
  it('E06 informational order status no obligation', () => {
    expect(requestedEffects('Where is my order?')).toEqual([]);
  });
  it('E07 do not order', () => {
    expect(requestedEffects('Do not order the notebook, just compare prices')).toEqual([]);
  });
  it('E08 watch noun product', () => {
    expect(requestedEffects('Find me a smart watch under 5000')).toEqual([]);
  });
  it('E09 save money', () => {
    expect(requestedEffects('How can I save money on this?')).toEqual([]);
  });
  it('E10 remember to (reminder-ish, not fact) no memory obligation', () => {
    expect(requestedEffects('Remember to water the plants').filter(e => e.kind === 'memory')).toEqual([]);
  });
  it('E11 two files one receipt unmet one', () => {
    const r = receipt('save_file', { filename: 'a.csv', content: 'x' });
    expect(unmet('Save a.csv and save b.csv', [r] as never)).toHaveLength(1);
  });
  it('E12 same file twice identical dedup acceptable? two saves requested', () => {
    // identical obligation dedup: documented behaviour probe
    expect(requestedEffects('Save a.csv. Save a.csv again.').length).toBeGreaterThanOrEqual(1);
  });
  it('E13 send to wrong recipient evidence rejected', () => {
    expect(
      pageEvidenceSupports(
        'send',
        undefined,
        [{ tool: 'click', target: 'Send button', evidence: 'Message sent to Priya' }],
        [],
        'sam',
      ),
    ).toBe(false);
  });
  it('E14 negative evidence rejected', () => {
    expect(
      pageEvidenceSupports('send', undefined, [
        { tool: 'click', target: 'Send', evidence: 'Delivery failed, try again' },
      ]),
    ).toBe(false);
  });
  it('E15 order confirmation for other product rejected when tokens present', () => {
    expect(
      pageEvidenceSupports(
        'order',
        undefined,
        [{ tool: 'click', target: 'Buy', evidence: 'Order confirmed for socks' }],
        ['notebook'],
      ),
    ).toBe(false);
  });
  it('E16 generic done claim no effect claim', () => {
    expect(unreceiptedEffectClaims('Done.')).toEqual([]);
  });
  it('E17 Spanish watch claim flagged', () => {
    expect(unreceiptedEffectClaims('Tu alerta de precio está activa.').length).toBeGreaterThan(0);
  });
  it('E18 negated claim not flagged', () => {
    expect(unreceiptedEffectClaims('No watch was created.')).toEqual([]);
  });
  it('E19 mixed negation+claim flagged', () => {
    expect(unreceiptedEffectClaims('No watch was created, but your alert is live.').length).toBeGreaterThan(0);
  });
  it('E20 owner isolation exact', () => {
    expect(ownerVisibleTo('sync:https://s|acct:aaaaaaaa', 'sync:https://s|acct:bbbbbbbb')).toBe(false);
    expect(ownerVisibleTo(undefined, 'local:aaaaaaaa')).toBe(false);
    expect(ownerVisibleTo('quarantine:legacy', 'local:aaaaaaaa')).toBe(false);
  });
  it('E21 principal pending when ids mismatch', () => {
    const p = principalFromRawConfig({
      token: 't',
      serverUrl: 'https://s',
      email: 'a@b.c',
      tokenServerUrl: 'https://s',
      tokenEmail: 'a@b.c',
      tokenPrincipalId: 'aaaaaaaa',
      principalId: 'bbbbbbbb',
    });
    expect(p).toContain('pending-principal');
  });
  it('E22 token bound to other email rejected', () => {
    expect(
      principalFromRawConfig({
        token: 't',
        serverUrl: 'https://s',
        email: 'b@b.c',
        tokenServerUrl: 'https://s',
        tokenEmail: 'a@b.c',
        tokenPrincipalId: 'aaaaaaaa',
        principalId: 'aaaaaaaa',
      }),
    ).toBeNull();
  });
  it('E23 product swap identity mismatch', () => {
    const a = productIdentity(parseHtml('<h1>Aster Phone X42 Red 256GB</h1><p>₹950</p>'));
    const b = productIdentity(parseHtml('<h1>Aster Phone X43 Blue 128GB</h1><p>₹499</p>'));
    expect(identityMatchesBaseline(a.fingerprint, b)).toBe(false);
  });
  it('E24 capacity spacing same identity', () => {
    const a = productIdentity(parseHtml('<h1>Aster Phone X42 Red 256GB</h1>'));
    const b = productIdentity(parseHtml('<h1>Aster Phone X42 Red 256 GB</h1>'));
    expect(identityMatchesBaseline(a.fingerprint, b)).toBe(true);
  });
  it('E25 colour change mismatch', () => {
    const a = productIdentity(parseHtml('<h1>Aster Phone X42 Red 256GB</h1>'));
    const b = productIdentity(parseHtml('<h1>Aster Phone X42 Blue 256GB</h1>'));
    expect(identityMatchesBaseline(a.fingerprint, b)).toBe(false);
  });
  it('E26 price extract INR', () => {
    const r = extractPrice(parseHtml('<h1>Phone</h1><p>₹950</p>'));
    expect(JSON.stringify(r)).toContain('950');
  });
  it('E27 watch receipt wrong currency rejected', () => {
    const r = receipt('watch', {
      action: 'create',
      url: 'https://ex.com/p',
      name: 'Phone',
      threshold: 700,
      currency: 'USD',
    });
    expect(unmet('Watch this price below INR 700', [r] as never)).not.toEqual([]);
  });
  it('E28 interval number not threshold', () => {
    const r = receipt('watch', {
      action: 'create',
      url: 'https://ex.com/p',
      name: 'Phone',
      threshold: 999,
      intervalMinutes: 60,
    });
    expect(unmet('Watch this price below 60', [r] as never)).not.toEqual([]);
  });
  it('E29 delete account not satisfied by watch delete receipt', () => {
    const r = receipt('watch', { action: 'delete', idOrName: 'phone' });
    expect(unmet('Delete my account', [r] as never)).not.toEqual([]);
  });
  it('E30 memory token mismatch', () => {
    const r = receipt('propose_memory', { fact: 'likes tea' });
    expect(unmet('Remember that my favourite colour is purple', [r] as never)).not.toEqual([]);
  });
  it('E31 operationOf watch query order canonical', () => {
    expect(operationOf('watch', { action: 'create', url: 'https://ex.com/p?b=2&a=1' }).subject).toBe(
      operationOf('watch', { action: 'create', url: 'https://ex.com/p?a=1&b=2' }).subject,
    );
  });
  it('E32 booking + calendar double obligation for book appointment?', () => {
    const kinds = requestedEffects('Book an appointment for Tuesday').map(e => e.kind);
    expect(kinds).toEqual(['calendar']);
  });
  it('E33 order a watch (product) is order not watch-create', () => {
    const kinds = requestedEffects('Order a smart watch for me').map(e => e.kind);
    expect(kinds).toContain('order');
    expect(kinds).not.toContain('watch');
  });
  it('E34 file content identity differs', () => {
    expect(operationOf('save_file', { filename: 'a.txt', content: 'x' }).subject).not.toBe(
      operationOf('save_file', { filename: 'a.txt', content: 'y' }).subject,
    );
  });
  it('E35 watch update receipt satisfies watch obligation (modify existing)', () => {
    const r = receipt('watch', {
      action: 'update',
      idOrName: 'phone',
      url: 'https://ex.com/p',
      name: 'Phone',
      conditionKind: 'price-below',
      threshold: 700,
      currency: 'INR',
    });
    expect(unmet('Watch this price below INR 700', [r] as never)).toEqual([]);
  });
});

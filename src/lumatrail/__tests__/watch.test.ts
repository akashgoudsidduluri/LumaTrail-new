import { describe, expect, it } from 'vitest';
import {
  applyWatchRun,
  evaluateWatch,
  extractFirstPrice,
  isWatchDue,
  newWatch,
  sanitizeWatchNotices,
  sanitizeWatches,
  validateWatchInput,
  watchAlerts,
  watchConsentScope,
  watchStateAt,
  countTextMatches,
  textMatches,
  watchUrlBlockReason,
  WATCH_CONDITION_KINDS,
} from '../watch';
import type { WatchInput, WatchRecipe } from '../watch';
import { decodeEntities, extractList, extractPrice, htmlToText, parseAmount, parseHtml } from '../watch-extract';

const base: WatchInput = {
  name: 'Earbuds',
  url: 'https://example.com/product',
  condition: { kind: 'price-below', threshold: 700, currency: 'INR' },
  intervalMinutes: 60,
  lifetimeDays: 7,
  maxRuns: 100,
};
const make = (over: Partial<WatchInput> = {}, now = 0, id = 'w1'): WatchRecipe => {
  const valid = validateWatchInput({ ...base, ...over });
  if (!valid.ok) throw new Error(valid.error);
  return newWatch(valid.input, now, id);
};
const run = (watch: WatchRecipe, html: string, now: number, ctx = {}) =>
  applyWatchRun(watch, evaluateWatch(watch, html, { now, ...ctx }), now);

describe('watch validation bounds', () => {
  it('accepts a bounded recipe, custom bounds, and shows consent scope', () => {
    const valid = validateWatchInput({ ...base, intervalMinutes: 15, lifetimeDays: 2, maxRuns: 20 });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.input.intervalMinutes).toBe(15);
      expect(valid.input.lifetimeDays).toBe(2);
      expect(valid.input.maxRuns).toBe(20);
      expect(watchConsentScope(valid.input)).toContain('no model is called');
      expect(watchConsentScope(valid.input)).toContain('never write, submit, purchase');
      expect(watchConsentScope(valid.input)).toContain('First check starts');
    }
  });
  it('refuses unbounded, unsafe, and unimplemented-phase recipes', () => {
    expect(validateWatchInput({ ...base, intervalMinutes: 1 }).ok).toBe(false);
    expect(validateWatchInput({ ...base, lifetimeDays: 90 }).ok).toBe(false);
    expect(validateWatchInput({ ...base, maxRuns: 9999 }).ok).toBe(false);
    expect(validateWatchInput({ ...base, url: 'file:///etc/passwd' }).ok).toBe(false);
    expect(validateWatchInput({ ...base, url: 'https://user:pass@example.com/' }).ok).toBe(false);
    expect(validateWatchInput({ ...base, condition: { kind: 'price-below', threshold: 0 } }).ok).toBe(false);
    expect(validateWatchInput({ ...base, sourceKind: 'email' }).ok).toBe(false);
    expect(validateWatchInput({ ...base, sourceKind: 'clock' }).ok).toBe(false);
    expect(validateWatchInput({ ...base, render: 'browser' }).ok).toBe(false);
    expect(validateWatchInput({ ...base, onTrigger: 'agent' }).ok).toBe(false);
    expect(validateWatchInput({ ...base, onTrigger: 'open' }).ok).toBe(false);
  });
  it('validates every condition kind and compound rules', () => {
    for (const kind of WATCH_CONDITION_KINDS) {
      const condition =
        kind === 'all' || kind === 'any'
          ? { kind, conditions: [{ kind: 'text-contains' as const, text: 'x' }] }
          : kind === 'count-at-least'
            ? { kind, count: 2 }
            : kind === 'count-zero'
              ? { kind }
              : ['price-below', 'number-below', 'number-above'].includes(kind)
                ? { kind, threshold: 5, currency: 'INR' }
                : ['text-changes', 'new-item', 'http-not-ok'].includes(kind)
                  ? { kind }
                  : { kind, text: 'x' };
      const valid = validateWatchInput({
        ...base,
        condition: condition as WatchInput['condition'],
        selector: kind === 'count-zero' ? '.item' : undefined,
      });
      expect(valid.ok, kind).toBe(true);
    }
    expect(
      validateWatchInput({
        ...base,
        condition: { kind: 'all', conditions: [{ kind: 'text-changes' }] },
      }).ok,
    ).toBe(false);
    expect(validateWatchInput({ ...base, condition: { kind: 'all', conditions: [] } }).ok).toBe(false);
    expect(validateWatchInput({ ...base, condition: { kind: 'count-zero' } }).ok).toBe(false);
    expect(validateWatchInput({ ...base, condition: { kind: 'count-at-least', count: 0 } }).ok).toBe(false);
  });
});

describe('extractors', () => {
  it('price: JSON-LD/meta/labelled beat nav and struck prices; currencies parsed', () => {
    const ld = parseHtml(
      `<script type="application/ld+json">{"offers":{"price":649,"priceCurrency":"INR","availability":"https://schema.org/InStock"}}</script><body>₹9,999</body>`,
    );
    expect(extractPrice(ld)).toMatchObject({ ok: true, amount: 649, currency: 'INR' });
    const nav = parseHtml(
      `<body><nav>Sale $5</nav><header>€3</header><main><s>₹1,299</s><p>Price: ₹649</p></main></body>`,
    );
    expect(extractPrice(nav)).toMatchObject({ ok: true, amount: 649, currency: 'INR' });
    expect(extractPrice(parseHtml('<body>Now 1.299,50 €</body>'))).toMatchObject({ amount: 1299.5, currency: 'EUR' });
    expect(extractPrice(parseHtml('<body>Price £1,299.50</body>'))).toMatchObject({ amount: 1299.5, currency: 'GBP' });
    expect(extractPrice(parseHtml('<body>649 INR</body>'))).toMatchObject({ amount: 649, currency: 'INR' });
    expect(extractFirstPrice('MRP ₹1,299 now ₹649 only')).toBe(1299);
    expect(extractPrice(parseHtml('<body><p>₹9,999</p><p class="deal">₹649</p></body>'), '.deal')).toMatchObject({
      amount: 649,
    });
  });
  it('ambiguous amounts are refused, locale amounts parsed', () => {
    expect(parseAmount('1.299')).toBe('ambiguous');
    expect(parseAmount('1,299')).toBe(1299);
    expect(parseAmount('1.299,50')).toBe(1299.5);
    expect(parseAmount('1,29,999')).toBe(129999);
    expect(extractPrice(parseHtml('<body>Price $1.299</body>'))).toEqual({ ok: false, reason: 'ambiguous' });
  });
  it('list extraction distinguishes missing selector from empty list', () => {
    const root = parseHtml('<ul class="jobs"><li>Engineer</li><li>Designer</li></ul>');
    expect(extractList(root, '.jobs')).toEqual({ found: true, items: ['Engineer', 'Designer'] });
    expect(extractList(root, '.missing')).toEqual({ found: false, items: [] });
    expect(extractList(parseHtml('<ul class="jobs"></ul>'), '.jobs')).toEqual({ found: true, items: [] });
  });
});

it('.24 product identity: several different prices are uncertain, selector resolves', () => {
  const page = '<body><main><div class="case">Case ₹99</div><div class="phones">Headphones ₹1,299</div></main></body>';
  expect(extractPrice(parseHtml(page))).toEqual({ ok: false, reason: 'multiple' });
  expect(extractPrice(parseHtml(page), '.phones')).toMatchObject({ ok: true, amount: 1299, currency: 'INR' });
  const watch = make({ condition: { kind: 'price-below', threshold: 1000, currency: 'INR' } });
  const result = evaluateWatch(watch, page);
  expect(result).toMatchObject({ status: 'uncertain', triggered: false });
  expect(result.detail).toContain('several different prices');
  // Unique labelled price still wins over an unlabelled accessory amount.
  expect(extractPrice(parseHtml('<body>Case ₹99 Headphones Price: ₹1,299</body>'))).toMatchObject({ amount: 1299 });
  // Two labelled prices / two JSON-LD products are ambiguous identity.
  expect(extractPrice(parseHtml('<body>Price: ₹99 Price: ₹1,299</body>'))).toEqual({ ok: false, reason: 'multiple' });
  const ld = parseHtml(
    '<script type="application/ld+json">[{"offers":{"price":99,"priceCurrency":"INR"}},{"offers":{"price":1299,"priceCurrency":"INR"}}]</script><body>x</body>',
  );
  expect(extractPrice(ld)).toEqual({ ok: false, reason: 'multiple' });
});
it('.24 text matching: Available does not match Unavailable or negations', () => {
  expect(textMatches('Unavailable', 'Available')).toBe(false);
  expect(textMatches('Not available yet', 'Available')).toBe(false);
  expect(textMatches('No longer in stock', 'in stock')).toBe(false);
  expect(textMatches('Now Available!', 'Available')).toBe(true);
  expect(countTextMatches('Available. Not available. Available', 'Available')).toBe(2);
  const contains = make({ condition: { kind: 'text-contains', text: 'Available' }, extract: 'text' });
  expect(evaluateWatch(contains, '<body>Unavailable</body>').triggered).toBe(false);
  const lacks = make({ condition: { kind: 'text-lacks', text: 'Available' }, extract: 'text' });
  // absence needs proof first; at minimum it must not read Unavailable as presence
  expect(evaluateWatch(lacks, '<body>Unavailable</body>').detail).not.toContain('still present');
});
it('.24 currency required, stored, checked; legacy migrates from baseline', () => {
  expect(validateWatchInput({ ...base, condition: { kind: 'price-below', threshold: 700 } }).ok).toBe(false);
  expect(
    validateWatchInput({ ...base, condition: { kind: 'price-below', threshold: 700, currency: 'rupees' } }).ok,
  ).toBe(false);
  expect(
    validateWatchInput({ ...base, condition: { kind: 'all', conditions: [{ kind: 'price-below', threshold: 5 }] } }).ok,
  ).toBe(false);
  const inr = make({ condition: { kind: 'price-below', threshold: 1000, currency: 'inr' } });
  expect(inr.condition.currency).toBe('INR');
  expect(evaluateWatch(inr, '<body>Price $10</body>')).toMatchObject({ status: 'uncertain', triggered: false });
  // legacy record: baseline currency adopted, record kept
  const legacy = {
    id: 'old2',
    name: 'Earbuds',
    url: 'https://example.com/product',
    condition: { kind: 'price-below', threshold: 700 },
    intervalMinutes: 60,
    createdAt: 0,
    expiresAt: 7 * 86_400_000,
    maxRuns: 100,
    runs: 1,
    state: 'active',
    baselineCurrency: 'INR',
    history: [],
  };
  const [migrated] = sanitizeWatches([legacy]);
  expect(migrated.condition.currency).toBe('INR');
  const [noBase] = sanitizeWatches([{ ...legacy, id: 'old3', baselineCurrency: undefined }]);
  expect(noBase).toBeTruthy();
  expect(evaluateWatch(noBase, '<body>Price ₹10</body>')).toMatchObject({ status: 'uncertain', triggered: false });
});

describe('condition engine: edge, snapshot, absence safety', () => {
  it('level edge: already-true first check alerts once, stays active, re-arms', () => {
    let watch = make();
    let result = evaluateWatch(watch, '<body>Price ₹649</body>');
    expect(result).toMatchObject({ status: 'triggered', triggered: true, value: 'INR 649' });
    watch = applyWatchRun(watch, result, 1000);
    expect(watch.state).toBe('active');
    expect(watch.nextRunAt).toBe(1000 + 60 * 60_000);
    result = evaluateWatch(watch, '<body>Price ₹640</body>');
    expect(result.triggered).toBe(false);
    watch = applyWatchRun(watch, result, 2000);
    watch = run(watch, '<body>Price ₹949</body>', 3000);
    expect(watch.wasTrue).toBe(false);
    expect(evaluateWatch(watch, '<body>Price ₹600</body>').triggered).toBe(true);
  });
  it('currency change is uncertain, never a blind comparison', () => {
    let watch = make({ condition: { kind: 'price-below', threshold: 6000, currency: 'USD' } });
    watch = run(watch, '<body>Price $100</body>', 1000);
    expect(watch.baselineCurrency).toBe('USD');
    const changed = evaluateWatch(watch, '<body>Price ₹100</body>');
    expect(changed).toMatchObject({ status: 'uncertain', triggered: false });
    expect(changed.detail).toContain('Currency mismatch');
  });
  it('text-changes/new-item: baseline first, trigger refreshes baseline', () => {
    let changes = make({ condition: { kind: 'text-changes' } });
    changes = run(changes, 'hello world', 1);
    expect(changes.lastStatus).toBe('ok');
    changes = run(changes, 'hello changed', 2);
    expect(changes.lastStatus).toBe('triggered');
    expect(run(changes, 'hello changed', 3).lastStatus).toBe('ok');
    expect(run(changes, 'hello again', 4).lastStatus).toBe('triggered');

    let jobs = make({ condition: { kind: 'new-item' }, selector: '.jobs' });
    jobs = run(jobs, '<ul class="jobs"><li>A</li></ul>', 1);
    expect(jobs.lastStatus).toBe('ok');
    jobs = run(jobs, '<ul class="jobs"><li>A</li><li>B</li></ul>', 2);
    expect(jobs.lastStatus).toBe('triggered');
    expect(jobs.history.at(-1)?.detail).toContain('B');
    expect(run(jobs, '<ul class="jobs"><li>A</li><li>B</li></ul>', 3).lastStatus).toBe('ok');
    expect(run(jobs, '<ul class="jobs"><li>A</li><li>B</li><li>C</li></ul>', 4).lastStatus).toBe('triggered');
  });
  it('absence conditions never false-trigger on empty/missing/login pages', () => {
    const lacks = make({ condition: { kind: 'text-lacks', text: 'Operational' } });
    expect(evaluateWatch(lacks, '<body><div id="root"></div></body>').status).toBe('uncertain');
    const seen = run(lacks, '<body>All systems Operational</body>', 1);
    expect(seen.lastStatus).toBe('ok');
    expect(evaluateWatch(seen, '<body>Major outage</body>').triggered).toBe(true);
    expect(evaluateWatch(lacks, '<body>Sign in</body>', { finalUrl: 'https://sso.example.net/login' }).status).toBe(
      'blocked',
    );
    const gone = make({ condition: { kind: 'item-disappears', text: 'Widget' }, selector: '.items' });
    expect(evaluateWatch(gone, '<body>loading</body>').status).toBe('uncertain');
    const present = run(gone, '<ul class="items"><li>Widget</li></ul>', 1);
    expect(evaluateWatch(present, '<ul class="items"><li>Other</li></ul>').triggered).toBe(true);
  });
  it('absence needs baseline proof: never-seen-present never alerts, present->absent does', () => {
    // First-ever check already absent: ok (not triggered, not a failure), and
    // it stays unproven until presence is actually observed.
    let lacks = make({ condition: { kind: 'text-lacks', text: 'Operational' } });
    lacks = run(lacks, '<body>Major outage</body>', 1);
    expect(lacks.lastStatus).toBe('ok');
    expect(lacks.history.at(-1)?.detail).toContain('absence is not proof');
    lacks = run(lacks, '<body>Major outage</body>', 2);
    expect(lacks.lastStatus).toBe('ok');
    lacks = run(lacks, '<body>All systems Operational</body>', 3);
    expect(lacks.absenceProof?.length).toBe(1);
    lacks = run(lacks, '<body>Major outage</body>', 4);
    expect(lacks.lastStatus).toBe('triggered');
    // Proof is scoped to URL+selector: same proof does not bless another page.
    const moved = {
      ...lacks,
      url: 'https://example.com/other',
      source: { ...lacks.source, url: 'https://example.com/other' },
      wasTrue: false,
    };
    expect(evaluateWatch(moved, '<body>Major outage</body>').triggered).toBe(false);
    // item-disappears / count-zero same rule.
    const gone = make({ condition: { kind: 'item-disappears', text: 'Widget' }, selector: '.items' });
    expect(evaluateWatch(gone, '<ul class="items"><li>Other</li></ul>').triggered).toBe(false);
    const zero = make({ condition: { kind: 'count-zero' }, selector: '.i' });
    expect(evaluateWatch(zero, '<ul class="i"></ul>').triggered).toBe(false);
    const zeroSeen = run(zero, '<ul class="i"><li>a</li></ul>', 1);
    expect(evaluateWatch(zeroSeen, '<ul class="i"></ul>').triggered).toBe(true);
    // Compound: absence child unproven holds all/any back.
    const compound = make({
      condition: {
        kind: 'all',
        conditions: [
          { kind: 'text-contains', text: 'outage' },
          { kind: 'text-lacks', text: 'Operational' },
        ],
      },
    });
    expect(evaluateWatch(compound, '<body>outage</body>').triggered).toBe(false);
    const compoundSeen = run(compound, '<body>Operational</body>', 1);
    expect(evaluateWatch(compoundSeen, '<body>outage</body>').triggered).toBe(true);
  });
  it('same-origin login redirect and password form block absence; truncated body is uncertain', () => {
    const lacks = make({ condition: { kind: 'text-lacks', text: 'Operational' } });
    const seen = run(lacks, '<body>All systems Operational</body>', 1);
    expect(
      evaluateWatch(seen, '<body>Sign in</body>', { finalUrl: 'https://example.com/login?next=/product' }).status,
    ).toBe('blocked');
    expect(evaluateWatch(seen, '<body><form><input type="PASSWORD"></form>Sign in</body>').status).toBe('blocked');
    expect(evaluateWatch(seen, '<body>Major outage</body>', { truncated: true }).status).toBe('uncertain');
    const changes = make({ condition: { kind: 'text-changes' } });
    expect(evaluateWatch(changes, '<body>hello</body>', { truncated: true }).status).toBe('uncertain');
    // Presence conditions still read a truncated/login-modal page.
    expect(evaluateWatch(make(), '<body>Price ₹649<input type="password"></body>', { truncated: true }).triggered).toBe(
      true,
    );
  });
  it('number/text-equals/value/http/compound/count semantics', () => {
    const stock = make({
      condition: { kind: 'text-contains', text: 'InStock' },
      extract: 'value',
      selector: 'json-ld:offers.availability',
    });
    const ld =
      '<script type="application/ld+json">{"offers":{"availability":"https://schema.org/InStock"}}</script><body>x</body>';
    expect(evaluateWatch(stock, ld).triggered).toBe(true);
    const api = make({ condition: { kind: 'text-equals', text: 'ok' }, extract: 'value', selector: 'status' });
    expect(evaluateWatch(api, '{"status":"ok"}', { contentType: 'application/json' }).triggered).toBe(true);
    const http = make({ condition: { kind: 'http-not-ok' } });
    expect(evaluateWatch(http, 'down', { status: 503 }).triggered).toBe(true);
    expect(evaluateWatch(http, 'up', { status: 200 }).triggered).toBe(false);
    const compound = make({
      condition: {
        kind: 'all',
        conditions: [
          { kind: 'number-below', threshold: 5000, extract: 'price' },
          { kind: 'text-contains', text: 'In stock' },
        ],
      },
    });
    expect(evaluateWatch(compound, '<body>Price ₹4,999 In stock</body>').triggered).toBe(true);
    expect(evaluateWatch(compound, '<body>Price ₹4,999 Out of stock</body>').triggered).toBe(false);
    expect(evaluateWatch(compound, '<body>In stock</body>').status).toBe('uncertain');
    const any = make({
      condition: {
        kind: 'any',
        conditions: [
          { kind: 'number-below', threshold: 10, extract: 'price' },
          { kind: 'text-contains', text: 'maintenance' },
        ],
      },
    });
    expect(evaluateWatch(any, '<body>maintenance now</body>').triggered).toBe(true);
    const atLeast = make({ condition: { kind: 'count-at-least', count: 2 }, selector: '.i' });
    expect(evaluateWatch(atLeast, '<ul class="i"><li>a</li><li>b</li></ul>').triggered).toBe(true);
  });
  it('count-zero window age gate and re-arm', () => {
    const watch = make({ condition: { kind: 'count-zero' }, selector: '.i', windowHours: 48 }, 0);
    const empty = '<ul class="i"></ul>';
    expect(evaluateWatch(watch, empty, { now: 1000 }).triggered).toBe(false);
    // Window passed but presence never proven: still no alert.
    expect(evaluateWatch(watch, empty, { now: 49 * 3_600_000 }).triggered).toBe(false);
    // Non-zero inside the window proves presence; zero after it triggers.
    const seen = run(watch, '<ul class="i"><li>a</li></ul>', 1000);
    expect(evaluateWatch(seen, empty, { now: 49 * 3_600_000 }).triggered).toBe(true);
  });
  it('blocked pages never trigger', () => {
    expect(evaluateWatch(make(), 'Please verify you are human. Price ₹1').status).toBe('blocked');
  });
});

describe('failure policy and bounds', () => {
  const fail = (watch: WatchRecipe, status: 'blocked' | 'error' | 'uncertain', now: number) =>
    applyWatchRun(watch, { status, triggered: false, detail: status }, now);
  it('blocked: alert first, auto-pause at 2 with reason', () => {
    const w0 = make();
    const w1 = fail(w0, 'blocked', 1);
    expect(watchAlerts(w0, w1, { status: 'blocked', triggered: false, detail: '' })).toEqual(['blocked']);
    expect(w1.state).toBe('active');
    const w2 = fail(w1, 'blocked', 2);
    expect(w2).toMatchObject({ state: 'paused', pauseReason: 'blocked', nextRunAt: undefined });
    expect(watchAlerts(w1, w2, { status: 'blocked', triggered: false, detail: '' })).toEqual(['blocked']);
  });
  it('error/uncertain: alert only at 2 consecutive, reset after ok', () => {
    const w0 = make();
    const w1 = fail(w0, 'error', 1);
    expect(watchAlerts(w0, w1, { status: 'error', triggered: false, detail: '' })).toEqual([]);
    const w2 = fail(w1, 'uncertain', 2);
    expect(watchAlerts(w1, w2, { status: 'uncertain', triggered: false, detail: '' })).toEqual(['uncertain']);
    const w3 = fail(w2, 'error', 3);
    expect(watchAlerts(w2, w3, { status: 'error', triggered: false, detail: '' })).toEqual([]);
    const recovered = run(w3, '<body>Price ₹949</body>', 4);
    expect(recovered.consecutiveFailures).toBe(0);
  });
  it('expiry/exhaustion terminal, alert once, runs count failures', () => {
    const expiring = { ...make(), expiresAt: 500 };
    expect(watchStateAt(expiring, 600)).toBe('expired');
    const exhausted = run(make({ maxRuns: 1 }), '<body>Price ₹949</body>', 1000);
    expect(exhausted).toMatchObject({ state: 'exhausted', runs: 1, nextRunAt: undefined });
    expect(watchAlerts(make({ maxRuns: 1 }), exhausted, { status: 'ok', triggered: false, detail: '' })).toEqual([
      'exhausted',
    ]);
    expect(fail(make(), 'error', 1).runs).toBe(1);
  });
  it('due from nextRunAt; first check due immediately', () => {
    const watch = make({}, 0);
    expect(watch.nextRunAt).toBe(0);
    expect(isWatchDue(watch, 0)).toBe(true);
    const checked = run(watch, '<body>Price ₹949</body>', 0);
    expect(isWatchDue(checked, 30 * 60_000)).toBe(false);
    expect(isWatchDue(checked, 61 * 60_000)).toBe(true);
  });
});

describe('SSRF guard', () => {
  it('refuses private/loopback/link-local/metadata/reserved targets in every encoding', () => {
    const blocked = [
      'http://127.0.0.1/admin',
      'http://127.1/admin',
      'http://2130706433/admin',
      'http://0x7f000001/admin',
      'http://0177.0.0.1/admin',
      'http://10.0.0.5/',
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://0.0.0.0/',
      'http://100.64.0.1/',
      'http://[::1]/',
      'http://[::]/',
      'http://[fe80::1]/',
      'http://[fd00::1]/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:10.0.0.1]/',
      'http://[64:ff9b::a9fe:a9fe]/',
      'http://localhost:8080/',
      'http://foo.localhost/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata/',
      'http://printer.local/',
      'http://wiki.internal/',
      'http://intranet/',
      'https://user:pass@example.com/',
      'file:///etc/passwd',
    ];
    for (const url of blocked) {
      expect(watchUrlBlockReason(url), url).not.toBeNull();
      expect(validateWatchInput({ ...base, url }).ok, url).toBe(false);
    }
  });
  it('allows public pages; stored private records are dropped on sanitize', () => {
    for (const url of [
      'https://example.com/product',
      'https://sub.example.co.in/p?x=1',
      'http://8.8.8.8/',
      'https://[2606:4700:4700::1111]/',
      'https://example.com:8443/status',
    ])
      expect(watchUrlBlockReason(url), url).toBeNull();
    const stored = {
      ...make(),
      url: 'http://127.0.0.1/admin',
      source: { kind: 'page', url: 'http://127.0.0.1/admin', render: 'static' },
    };
    expect(sanitizeWatches([stored])).toEqual([]);
  });
});

describe('parser safety', () => {
  it('deep nesting and node floods do not overflow the stack', () => {
    const deep = `<body>${'<div>'.repeat(50_000)}Price ₹649${'</div>'.repeat(50_000)}</body>`;
    expect(() => htmlToText(deep)).not.toThrow();
    expect(htmlToText(deep)).toContain('649');
    expect(evaluateWatch(make(), deep).triggered).toBe(true);
    const flood = `<body>${'<span>x</span>'.repeat(80_000)}</body>`;
    expect(() => parseHtml(flood)).not.toThrow();
  });
  it('entities: out-of-range never throws, no double-decode', () => {
    expect(decodeEntities('&#x110000;')).toBe('\uFFFD');
    expect(decodeEntities('&#999999999;')).toBe('\uFFFD');
    expect(decodeEntities('&amp;#60;')).toBe('&#60;');
    expect(decodeEntities('&lt;b&gt; &amp; &#39;x&#39;')).toBe("<b> & 'x'");
    expect(() => evaluateWatch(make(), '<body>&#x110000; Price ₹649</body>')).not.toThrow();
  });
  it('script floods and digit floods stay bounded', () => {
    const scripts = `<body>${'<script>var x="</div>";</script>'.repeat(5_000)}Price ₹649</body>`;
    expect(evaluateWatch(make(), scripts).triggered).toBe(true);
    const digits = `<body>Price ₹${'1'.repeat(200_000)}</body>`;
    expect(() => evaluateWatch(make(), digits)).not.toThrow();
  });
});

describe('migration and notices', () => {
  it('old .20 records migrate; triggered → active + wasTrue; missing nextRunAt derived', () => {
    const old = {
      id: 'old1',
      name: 'Earbuds',
      url: 'https://example.com/product',
      condition: { kind: 'price-below', threshold: 700 },
      intervalMinutes: 60,
      createdAt: 0,
      expiresAt: 7 * 86_400_000,
      maxRuns: 100,
      runs: 3,
      state: 'triggered',
      lastCheckedAt: 1000,
      history: [],
    };
    const [migrated] = sanitizeWatches([old, { id: 3 }, null, 'x']);
    expect(migrated).toMatchObject({
      state: 'active',
      wasTrue: true,
      extract: 'price',
      nextRunAt: 1000 + 60 * 60_000,
      consecutiveFailures: 0,
    });
    expect(migrated.source).toEqual({ kind: 'page', url: 'https://example.com/product', render: 'static' });
    expect(sanitizeWatches('nope')).toEqual([]);
    // No duplicate alert for the already-triggered condition.
    expect(evaluateWatch(migrated, '<body>Price ₹649</body>').triggered).toBe(false);
  });
  it('notices sanitize and cap', () => {
    const notices = Array.from({ length: 120 }, (_, i) => ({
      id: `n${i}`,
      watchId: 'w1',
      watchName: 'W',
      kind: 'triggered',
      title: 't',
      detail: 'd',
      at: i,
      read: false,
    }));
    expect(sanitizeWatchNotices([...notices, { id: 1 }])).toHaveLength(100);
    expect(sanitizeWatchNotices('x')).toEqual([]);
  });
});

describe('watch product binding (.25 I)', () => {
  it('accessory-only JSON-LD on a different main product does not match', async () => {
    const { parseHtml, extractPrice, extractProductPreview } = await import('../watch-extract');
    const html = `<html><head><title>Wireless Headphones</title>
      <script type="application/ld+json">{"@type":"Product","name":"Headphone Carry Case","offers":{"price":99,"priceCurrency":"INR"}}</script></head>
      <body><h1>Wireless Headphones ₹1,299</h1><p>Great sound.</p></body></html>`;
    // 'headphone' vs 'headphones' share no exact token and heading price differs.
    expect(extractPrice(parseHtml(html))).toEqual({ ok: false, reason: 'multiple' });
    expect(extractProductPreview(parseHtml(html)).ok).toBe(false);
  });
  it('matching JSON-LD product still extracts with preview', async () => {
    const { parseHtml, extractPrice, extractProductPreview } = await import('../watch-extract');
    const html = `<html><body><h1>Wireless Headphones</h1>
      <script type="application/ld+json">{"@type":"Product","name":"Wireless Headphones","offers":{"price":549,"priceCurrency":"INR"}}</script></body></html>`;
    expect(extractPrice(parseHtml(html))).toMatchObject({ ok: true, amount: 549, currency: 'INR' });
    expect(extractProductPreview(parseHtml(html))).toMatchObject({ ok: true, amount: 549, currency: 'INR' });
  });
});

describe('watch product identity: Aster accessory (.27)', () => {
  const aster = (offerName: string, offerPrice: number, visible: string) => `<html><body>
    <h1>Aster Wireless Headphones</h1>${visible}
    <script type="application/ld+json">{"@type":"Product","name":"${offerName}","offers":{"price":${offerPrice},"priceCurrency":"INR"}}</script>
    </body></html>`;
  it('carry-case offer ₹499 against ₹5,499 headphones is uncertain, never a match', async () => {
    const { parseHtml, extractPrice, extractProductPreview } = await import('../watch-extract');
    const html = aster('Aster Headphones Carry Case', 499, '<p>Price: ₹5,499</p>');
    expect(extractPrice(parseHtml(html))).toEqual({ ok: false, reason: 'multiple' });
    expect(extractProductPreview(parseHtml(html)).ok).toBe(false);
  });
  it('accessory mismatch alone (no visible price) is uncertain', async () => {
    const { parseHtml, extractPrice } = await import('../watch-extract');
    expect(extractPrice(parseHtml(aster('Aster Headphones Carry Case', 499, '')))).toEqual({
      ok: false,
      reason: 'multiple',
    });
    expect(extractPrice(parseHtml(aster('Aster Wireless Headphones Strap', 299, '')))).toEqual({
      ok: false,
      reason: 'multiple',
    });
  });
  it('one shared brand word does not bind the offer', async () => {
    const { parseHtml, extractPrice } = await import('../watch-extract');
    expect(extractPrice(parseHtml(aster('Aster', 499, '')))).toEqual({ ok: false, reason: 'multiple' });
    expect(extractPrice(parseHtml(aster('Aster Speaker', 499, '')))).toEqual({ ok: false, reason: 'multiple' });
  });
  it('visible heading-product price conflicting with structured price is uncertain', async () => {
    const { parseHtml, extractPrice } = await import('../watch-extract');
    // Name matches substantially; only the visible ₹5,499 vs structured ₹499 conflicts.
    expect(extractPrice(parseHtml(aster('Aster Wireless Headphones', 499, '<p>₹5,499</p>')))).toEqual({
      ok: false,
      reason: 'multiple',
    });
  });
  it('matching product + agreeing visible price still extracts', async () => {
    const { parseHtml, extractPrice, extractProductPreview } = await import('../watch-extract');
    const html = aster('Aster Wireless Headphones', 5499, '<p>Price: ₹5,499</p>');
    expect(extractPrice(parseHtml(html))).toMatchObject({ ok: true, amount: 5499, currency: 'INR' });
    expect(extractProductPreview(parseHtml(html))).toMatchObject({ ok: true, amount: 5499 });
  });
});

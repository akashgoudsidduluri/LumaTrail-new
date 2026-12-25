// False-reporting guards (BUG-05). The prompt tells the model to cite what
// it observed; this module checks the draft final answer against what the
// run actually observed and labels what it cannot verify, instead of
// letting a wrong price, an incomplete list presented as complete, or an
// invented timestamp reach the user as fact. It also refuses form values
// that look like invented identity data (pincode, email, phone, …) the
// user never supplied. Pure: unit-tested directly. It never rewrites the
// model's numbers — it labels, cites the observed source, or appends the
// caveat, so the correction itself cannot invent anything.

export interface ObservedText {
  text: string;
  site?: string;
  title?: string;
  /** Page URL the observation came from (private parameters stripped before display). */
  url?: string;
  /** ISO capture time of the observation. */
  capturedAt?: string;
}

export interface AmountClaim {
  /** As written in the draft, e.g. "₹44,999". */
  raw: string;
  /** Normalised numeric value. */
  value: number;
}

const CURRENCY_BEFORE = /(₹|Rs\.?|INR|\$|€|£)\s?(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/g;
const CURRENCY_AFTER = /(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s?(rupees|dollars|euros|pounds)\b/gi;
// A bare number right after a price word: "costs 499", "subtotal: 1,673".
// Small numbers are counts, not prices, so require at least 100.
const PRICE_WORD =
  /\b(?:price|costs?|total|subtotal|mrp|amount|fee|fare)\b[^\d₹$€£\n]{0,24}?(\d{1,3}(?:,\d{2,3})+(?:\.\d{1,2})?|\d{3,}(?:\.\d{1,2})?)/gi;

function toValue(num: string): number {
  return Number(num.replace(/,/g, ''));
}

/** Every money amount a text claims, deduplicated by value. */
export function extractAmounts(text: string): AmountClaim[] {
  const byValue = new Map<number, AmountClaim>();
  const add = (raw: string, num: string) => {
    const value = toValue(num);
    if (Number.isFinite(value) && value > 0 && !byValue.has(value)) byValue.set(value, { raw: raw.trim(), value });
  };
  for (const m of text.matchAll(CURRENCY_BEFORE)) add(m[0], m[2]);
  for (const m of text.matchAll(CURRENCY_AFTER)) add(m[0], m[1]);
  for (const m of text.matchAll(PRICE_WORD)) {
    if (toValue(m[1]) >= 100) add(m[1], m[1]);
  }
  return [...byValue.values()];
}

/** Amount values present in a corpus, with the first source that showed each. */
export function observedAmounts(observed: readonly ObservedText[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const o of observed) {
    const source = (o.url ? stripPrivateParams(o.url) : undefined) ?? o.site ?? o.title ?? 'an observed page';
    for (const a of extractAmounts(o.text)) if (!out.has(a.value)) out.set(a.value, source);
  }
  return out;
}

/** Truncation/incompleteness markers a tool result can carry. */
const TRUNCATION =
  /was cut at|outline cut|result was cut|virtualized content|shows \d+ of \d+|page content elided|not shown|more lines|records? (?:are )?not rendered/i;

export function hasTruncationMarker(text: string): boolean {
  return TRUNCATION.test(text);
}

const ALREADY_CAVEATED =
  /partial|incomplete|not exhaustive|may be missing|might be missing|only (?:the|these|those) (?:items|results|rows|ones)|truncated|not (?:a )?complete/i;

function listItems(text: string): number {
  return text.split('\n').filter(l => /^\s*(?:[-*•]|\d+[.)])\s+\S/.test(l)).length;
}

// A clock claim about the run itself ("checked at ~15:48"), not a schedule
// time in the data (a train at 21:05). Requires a checking context word.
const CLOCK_CLAIM =
  /\b(?:checked|as of|revisited|revisit|now is|current time|at the time of checking)\b[^.\n]{0,30}?(\d{1,2}):(\d{2})\s*(am|pm)?/gi;

export interface GuardResult {
  text: string;
  /** Amounts in the draft that no observed result (or the user) supports. */
  unverified: AmountClaim[];
  /** Whether a completeness caveat was appended. */
  caveat: boolean;
  /** Whether a clock correction was appended. */
  clockCorrected: boolean;
}

export interface GuardInput {
  observed: readonly ObservedText[];
  /** Everything the user supplied (messages, steering, ask_user answers). */
  userText?: string;
  /** Some observation in this run was truncated/incomplete. */
  truncated: boolean;
  /** The extension's clock now; timestamps come from here, not the model. */
  now: Date;
  timeZone?: string;
}

/**
 * Check a draft final answer. Verified amounts get their observed source
 * named when the draft cites none; unverified amounts are labelled as
 * such; a list built on truncated observations gets a completeness
 * caveat; a run-clock claim far from the real clock is corrected.
 */
export function guardSummary(summary: string, input: GuardInput): GuardResult {
  const claims = extractAmounts(summary);
  const seen = observedAmounts(input.observed);
  const userValues = new Set(extractAmounts(input.userText ?? '').map(a => a.value));
  const unverified = claims.filter(c => !seen.has(c.value) && !userValues.has(c.value));
  const verified = claims.filter(c => seen.has(c.value));

  const notes: string[] = [];
  if (unverified.length) {
    notes.push(
      `**Unverified — not in any observed result:** ${unverified.map(c => c.raw).join(', ')}. ` +
        'Treat these figures as unconfirmed; they may be wrong.',
    );
  }
  const citesSource = /https?:\/\/|«|observed|according to|source:/i.test(summary);
  if (verified.length && !citesSource) {
    const sources = [...new Set(verified.map(c => `${c.raw} (${seen.get(c.value)})`))];
    notes.push(`**Sources (observed):** ${sources.join('; ')}.`);
  }

  let caveat = false;
  if (input.truncated && listItems(summary) >= 2 && !ALREADY_CAVEATED.test(summary)) {
    caveat = true;
    notes.push(
      '**Partial coverage:** some observations in this run were truncated or partially rendered, ' +
        'so this list covers only what was observed and may be incomplete — entries may be missing. ' +
        'Fields not observed are unknown, not absent.',
    );
  }

  let clockCorrected = false;
  const zone = input.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const local = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(input.now);
  const [nowH, nowM] = local.split(':').map(Number);
  for (const m of summary.matchAll(CLOCK_CLAIM)) {
    let h = Number(m[1]);
    const min = Number(m[2]);
    if (m[3]?.toLowerCase() === 'pm' && h < 12) h += 12;
    if (m[3]?.toLowerCase() === 'am' && h === 12) h = 0;
    const diff = Math.abs(h * 60 + min - (nowH * 60 + nowM));
    const observedText = input.observed.map(o => o.text).join('\n');
    if (diff > 15 && diff < 12 * 60 && !observedText.includes(`${m[1]}:${m[2]}`)) {
      clockCorrected = true;
      notes.push(`**Time check:** the extension clock reads ${local} (${zone}) now; use that, not the time above.`);
      break;
    }
  }

  if (!notes.length) return { text: summary, unverified, caveat, clockCorrected };
  return {
    text: `${summary.trim()}\n\n${notes.join('\n\n')}`,
    unverified,
    caveat,
    clockCorrected,
  };
}

// --- Invented identity values -------------------------------------------------
// A pincode/email/phone/name/address the user never gave must never be
// typed into a page: the model asks the user (ask_user) or stops. A value
// the user supplied, or (for strong shapes) one copied from an observed
// page, is allowed. Field labels come from the latest outline lines the
// loop saw for each ref; an unknown label with a pincode shape is refused,
// a known search/price/quantity label is not.

const IDENTITY_LABEL =
  /pin\s?code|postal|zip|e-?mail|phone|mobile|address|full name|your name|first name|last name|aadhaar|\bpan\b|date of birth|\bdob\b|passport/i;
const NON_IDENTITY_LABEL = /search|price|amount|quantity|qty|filter|budget|train|otp|coupon|promo/i;

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE = /^(?:\+?\d{1,3}[\s-]?)?(?:\d[\s-]?){9}\d$/;
const AADHAAR = /^\d{4}\s?\d{4}\s?\d{4}$/;
const PAN = /^[A-Z]{5}\d{4}[A-Z]$/;
const PINCODE = /^\d{6}$/;

function normalise(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s-]+/g, ' ')
    .trim();
}

function supplied(value: string, corpus: string): boolean {
  const v = normalise(value);
  if (!v) return true;
  if (normalise(corpus).includes(v)) return true;
  // Digit shapes compare digits-only, so "+91 98765 43210" matches "9876543210".
  const digits = value.replace(/\D/g, '');
  return digits.length >= 6 && corpus.replace(/\D/g, '').includes(digits);
}

export interface IdentityField {
  ref?: string;
  value: string;
}

/** The string fields a set/type/fill_form call would enter. */
export function identityFields(tool: string, args: Record<string, unknown>): IdentityField[] {
  const refOf = (t: unknown) => (t as { ref?: string } | undefined)?.ref;
  if (tool === 'set' && typeof args.value === 'string') return [{ ref: refOf(args.target), value: args.value }];
  if (tool === 'type' && typeof args.text === 'string') return [{ ref: refOf(args.target), value: args.text }];
  if (tool === 'fill_form' && Array.isArray(args.fields)) {
    return (args.fields as Array<Record<string, unknown>>)
      .filter(f => typeof f.value === 'string')
      .map(f => ({ ref: refOf(f.target), value: f.value as string }));
  }
  return [];
}

/**
 * A refusal for the first invented identity value in a call, or null.
 * The refusal never echoes the value back beyond its kind.
 */
export function identityRefusal(input: {
  tool: string;
  args: Record<string, unknown>;
  /** Ref → outline line the model last saw for it (the field's label). */
  refLabels: ReadonlyMap<string, string>;
  userText: string;
  observedText: string;
}): string | null {
  for (const field of identityFields(input.tool, input.args)) {
    const value = field.value.trim();
    if (!value) continue;
    const label = field.ref ? (input.refLabels.get(field.ref) ?? '') : '';
    const identityLabel = IDENTITY_LABEL.test(label);
    const kind = EMAIL.test(value)
      ? 'email address'
      : AADHAAR.test(value)
        ? 'Aadhaar-like number'
        : PAN.test(value)
          ? 'PAN-like number'
          : PHONE.test(value) && value.replace(/\D/g, '').length >= 10
            ? 'phone number'
            : PINCODE.test(value)
              ? 'pincode'
              : null;
    const fromUser = supplied(value, input.userText);
    if (fromUser) continue;
    // Name/address free text: only the user's own words may fill it.
    if (identityLabel && !kind) {
      return refusal('personal detail (name/address-like field)');
    }
    if (!kind) continue;
    // Strong shapes copied from an observed page are the page's data, not invention.
    if (kind !== 'pincode' && supplied(value, input.observedText)) continue;
    if (kind === 'pincode' && supplied(value, input.observedText)) continue;
    if (kind === 'pincode' && label && NON_IDENTITY_LABEL.test(label) && !identityLabel) continue;
    return refusal(kind);
  }
  return null;
}

function refusal(kind: string): string {
  return (
    `refused: this ${kind} was not supplied by the user, and identity values must never be invented. ` +
    'Ask the user for it with ask_user (kind "input"), or stop and say what is needed. Do not guess a value.'
  );
}

/** Ref → outline line, parsed from snapshot/find result text. */
export function refLabelsFrom(text: string, into: Map<string, string>): void {
  for (const line of text.split('\n')) {
    const m = /\[([a-z]+\d+)\]/.exec(line);
    if (m) into.set(m[1], line.slice(0, 200));
  }
}

// --- Auditable claim evidence (Next-Phase §2) --------------------------------
// Every factual claim in a generated brief carries: claim ID, source URL
// stripped of private parameters, capture time, the exact supporting
// passage, and unit/variant/date/location/item where relevant — or the
// literal label "unknown". A citation alone is "cited"; only an excerpt
// that actually contains the claim's numbers (same value, same currency)
// and named fields is "supported". An excerpt with a different amount in
// the same currency, or a different currency/location/item, is
// "disputed". No excerpt support at all is "unverified". This is a
// deterministic check on the supplied excerpt, not a truth oracle: a
// supported claim still depends on the source being right.

const PRIVATE_PARAMS =
  /^(utm_.*|gclid|fbclid|msclkid|yclid|mc_cid|mc_eid|_ga|_gl|token|access_token|refresh_token|id_token|auth|authorization|api[_-]?key|key|secret|password|passwd|otp|code|session|sessionid|sid|cookie|email|phone|mobile|pincode|pin|postal|zip|address|name|user|userid|user_id|account|ref|referrer|source|campaign|trk|tracking.*)$/i;

/** Source URL safe to store/show: credentials, fragment and private/tracking parameters removed. */
export function stripPrivateParams(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  url.username = '';
  url.password = '';
  url.hash = '';
  for (const name of [...url.searchParams.keys()]) {
    if (PRIVATE_PARAMS.test(name)) url.searchParams.delete(name);
  }
  return url.toString();
}

export type ClaimStatus = 'supported' | 'cited' | 'disputed' | 'unverified';

export interface EvidenceSource {
  id: string;
  title?: string;
  url: string;
  /** Exact passage observed on the page. Empty = citation without support. */
  excerpt?: string;
  capturedAt?: string;
}

export interface EvidenceClaim {
  id: string;
  text: string;
  sourceIds?: string[];
  unit?: string;
  variant?: string;
  date?: string;
  location?: string;
  item?: string;
}

export interface ClaimAudit {
  claimId: string;
  text: string;
  status: ClaimStatus;
  /** Why, in plain words (mismatched number/currency/location/item, missing field…). */
  reasons: string[];
  evidence: Array<{
    sourceId: string;
    sourceUrl: string;
    capturedAt: string;
    passage: string;
  }>;
  unit: string;
  variant: string;
  date: string;
  location: string;
  item: string;
}

const NUMBER = /\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
const CURRENCY = /(₹|Rs\.?|INR|\$|USD|€|EUR|£|GBP)/g;

function numbersIn(text: string): number[] {
  return [...text.matchAll(NUMBER)].map(m => Number(m[0].replace(/,/g, ''))).filter(Number.isFinite);
}
function currenciesIn(text: string): Set<string> {
  const norm = (c: string) =>
    c === '₹' || /^rs/i.test(c) || c === 'INR'
      ? 'INR'
      : c === '$' || c === 'USD'
        ? 'USD'
        : c === '€' || c === 'EUR'
          ? 'EUR'
          : 'GBP';
  return new Set([...text.matchAll(CURRENCY)].map(m => norm(m[1])));
}
function containsField(excerpt: string, field: string): boolean {
  return excerpt.toLowerCase().includes(field.toLowerCase());
}

/** Audit one claim against its cited sources' exact excerpts. */
export function auditClaim(claim: EvidenceClaim, sources: readonly EvidenceSource[]): ClaimAudit {
  const cited = (claim.sourceIds ?? [])
    .map(id => sources.find(s => s.id === id))
    .filter((s): s is EvidenceSource => !!s);
  const evidence = cited.map(s => ({
    sourceId: s.id,
    sourceUrl: stripPrivateParams(s.url) ?? 'unknown',
    capturedAt: s.capturedAt ?? 'unknown',
    passage: (s.excerpt ?? '').trim(),
  }));
  const base = {
    claimId: claim.id,
    text: claim.text,
    evidence,
    unit: claim.unit ?? 'unknown',
    variant: claim.variant ?? 'unknown',
    date: claim.date ?? 'unknown',
    location: claim.location ?? 'unknown',
    item: claim.item ?? 'unknown',
  };
  if (!cited.length) return { ...base, status: 'unverified', reasons: ['no resolvable source cited'] };
  const excerpts = evidence.map(e => e.passage).filter(Boolean);
  if (!excerpts.length)
    return { ...base, status: 'cited', reasons: ['cited, but no exact supporting passage was captured'] };
  const corpus = excerpts.join('\n');
  const reasons: string[] = [];
  let disputed = false;
  // Numbers: every number the claim states must appear in an excerpt.
  const excerptNumbers = new Set(numbersIn(corpus));
  for (const n of numbersIn(claim.text)) {
    if (!excerptNumbers.has(n)) {
      reasons.push(`number ${n} is not in the cited passage`);
      // A different amount in the same currency is a dispute, not just a gap.
      const claimCurrencies = currenciesIn(claim.text);
      const excerptCurrencies = currenciesIn(corpus);
      if ([...claimCurrencies].some(c => excerptCurrencies.has(c)) && extractAmounts(corpus).length) disputed = true;
    }
  }
  // Currency: a claim in one currency supported only by another is disputed.
  const claimCurrencies = currenciesIn(claim.text);
  const excerptCurrencies = currenciesIn(corpus);
  if (claimCurrencies.size && excerptCurrencies.size && ![...claimCurrencies].some(c => excerptCurrencies.has(c))) {
    reasons.push(
      `currency mismatch: claim ${[...claimCurrencies].join('/')} vs passage ${[...excerptCurrencies].join('/')}`,
    );
    disputed = true;
  }
  // Named fields must be in the passage, else they are unknown/disputed.
  for (const [label, value] of [
    ['unit', claim.unit],
    ['variant', claim.variant],
    ['date', claim.date],
    ['location', claim.location],
    ['item', claim.item],
  ] as const) {
    if (value && !containsField(corpus, value)) {
      reasons.push(`${label} "${value}" is not in the cited passage`);
      if (label === 'location' || label === 'item' || label === 'variant') disputed = true;
    }
  }
  if (!reasons.length)
    return { ...base, status: 'supported', reasons: ['exact passage contains the claim numbers and named fields'] };
  return { ...base, status: disputed ? 'disputed' : 'unverified', reasons };
}

export function auditClaims(
  claims: readonly EvidenceClaim[],
  sources: readonly EvidenceSource[],
): { audits: ClaimAudit[]; counts: Record<ClaimStatus, number> } {
  const audits = claims.map(c => auditClaim(c, sources));
  const counts: Record<ClaimStatus, number> = { supported: 0, cited: 0, disputed: 0, unverified: 0 };
  for (const a of audits) counts[a.status]++;
  return { audits, counts };
}

// --- Terminal-state verification (Next-Phase §1, OUR-B5) ---------------------
// A "Worked for" activity row, a model success message or an existing
// citation is NOT completion. A run is settled only when the panel/run
// record for the SAME run ID reports a terminal status. Steering starts a
// new segment under a new run ID; the earlier segment's row must not
// settle the steered run.

export const TERMINAL_RUN_STATUSES = new Set(['done', 'failed', 'stopped', 'capped', 'interrupted']);

export function isTerminalForRun(
  record: { runId?: string; status?: string } | null | undefined,
  expectedRunId: string,
): boolean {
  return !!record && record.runId === expectedRunId && !!record.status && TERMINAL_RUN_STATUSES.has(record.status);
}

/**
 * Harness settle decision from panel text alone (the B5 reproduction):
 * returns true only on a terminal status line for the expected run, never
 * on a "Worked for" row while a later segment is still Working/Thinking.
 */
export function panelSettled(input: { status?: string; transcript?: string }): boolean {
  const status = (input.status ?? '').trim();
  const tail = (input.transcript ?? '').split('\n').slice(-8).join('\n');
  if (/Thinking|Working|Waiting for you/.test(tail)) return false;
  return status === 'Done' || /^Stopped/.test(status) || status === 'Failed' || status === 'Capped';
}

// --- Repeated-observation detection (Next-Phase §3) --------------------------
// Same normalized observation three times in a run = stalled read. The
// loop nudges the model to change strategy (different tool/page/query)
// instead of spending the remaining turns re-reading the same state.

export function observationFingerprint(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 2000);
}

export class RepeatTracker {
  #counts = new Map<string, number>();
  #nudged = new Set<string>();
  #totalRepeats = 0;
  /** True once per fingerprint, when its count first reaches the stall threshold. */
  shouldNudge(text: string, count: number): boolean {
    const fp = observationFingerprint(text);
    if (count < 3 || this.#nudged.has(fp)) return false;
    this.#nudged.add(fp);
    return true;
  }
  /** Record an observation; returns its repeat count (1 = first sighting). */
  record(text: string): number {
    const fp = observationFingerprint(text);
    if (!fp) return 1;
    const n = (this.#counts.get(fp) ?? 0) + 1;
    this.#counts.set(fp, n);
    if (n > 1) this.#totalRepeats++;
    return n;
  }
  get repeats(): number {
    return this.#totalRepeats;
  }
}

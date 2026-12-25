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
    const source = o.site ?? o.title ?? 'an observed page';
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
      '**Completeness:** some observations in this run were truncated or partially rendered, ' +
        'so this list may be incomplete — entries may be missing.',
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

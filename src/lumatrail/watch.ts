/**
 * Bounded watch recipes (Stage 5 scheduling/monitoring).
 *
 * A watch is a user-created, read-only recipe: fetch one public URL on an
 * interval, extract on-device (no model by default), and notify when a
 * simple condition triggers. Watches never write, submit, purchase, book or
 * sign in; they carry hard bounds (minimum interval, expiry, max runs) and
 * honest states (blocked/error/uncertain are recorded, never hidden).
 * Pure logic only — storage, alarms and fetch live in the extension layer.
 */

export const WATCH_MIN_INTERVAL_MINUTES = 15;
export const WATCH_MAX_INTERVAL_MINUTES = 7 * 24 * 60;
export const WATCH_MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const WATCH_MAX_RUNS = 500;
export const WATCH_MAX_COUNT = 20;
export const WATCH_HISTORY_CAP = 50;
export const WATCH_MAX_BYTES = 1_000_000;

export type WatchConditionKind = 'price-below' | 'text-contains' | 'text-changes';
export type WatchState = 'active' | 'paused' | 'triggered' | 'expired' | 'exhausted';
export type WatchRunStatus = 'ok' | 'triggered' | 'blocked' | 'error' | 'uncertain';

export interface WatchCondition {
  kind: WatchConditionKind;
  /** price-below: trigger when the first currency price is below this. */
  threshold?: number;
  /** text-contains: trigger when this text appears (case-insensitive). */
  text?: string;
}

export interface WatchHistoryEntry {
  at: number;
  status: WatchRunStatus;
  detail: string;
  value?: string;
}

export interface WatchRecipe {
  id: string;
  name: string;
  url: string;
  condition: WatchCondition;
  intervalMinutes: number;
  createdAt: number;
  expiresAt: number;
  maxRuns: number;
  runs: number;
  state: WatchState;
  lastCheckedAt?: number;
  lastStatus?: WatchRunStatus;
  lastValue?: string;
  /** text-changes baseline hash; first successful read sets it, never triggers. */
  baselineHash?: string;
  history: WatchHistoryEntry[];
}

export interface WatchInput {
  name: string;
  url: string;
  condition: WatchCondition;
  intervalMinutes: number;
  lifetimeDays: number;
  maxRuns: number;
}

export type WatchValidation = { ok: true; input: WatchInput } | { ok: false; error: string };

export function validateWatchInput(raw: WatchInput): WatchValidation {
  const name = raw.name.trim().slice(0, 80);
  if (!name) return { ok: false, error: 'Name is required.' };
  let url: URL;
  try {
    url = new URL(raw.url.trim());
  } catch {
    return { ok: false, error: 'URL is not valid.' };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { ok: false, error: 'Only http/https URLs can be watched.' };
  }
  if (url.username || url.password) return { ok: false, error: 'URLs with embedded credentials are refused.' };
  const interval = Math.floor(raw.intervalMinutes);
  if (!Number.isFinite(interval) || interval < WATCH_MIN_INTERVAL_MINUTES || interval > WATCH_MAX_INTERVAL_MINUTES) {
    return { ok: false, error: `Interval must be ${WATCH_MIN_INTERVAL_MINUTES}–${WATCH_MAX_INTERVAL_MINUTES} minutes.` };
  }
  const lifetimeDays = Math.floor(raw.lifetimeDays);
  if (!Number.isFinite(lifetimeDays) || lifetimeDays < 1 || lifetimeDays * 86_400_000 > WATCH_MAX_LIFETIME_MS) {
    return { ok: false, error: 'Lifetime must be 1–30 days.' };
  }
  const maxRuns = Math.floor(raw.maxRuns);
  if (!Number.isFinite(maxRuns) || maxRuns < 1 || maxRuns > WATCH_MAX_RUNS) {
    return { ok: false, error: `Max runs must be 1–${WATCH_MAX_RUNS}.` };
  }
  const condition: WatchCondition = { kind: raw.condition.kind };
  if (condition.kind === 'price-below') {
    const threshold = Number(raw.condition.threshold);
    if (!Number.isFinite(threshold) || threshold <= 0) return { ok: false, error: 'Price threshold must be above 0.' };
    condition.threshold = threshold;
  } else if (condition.kind === 'text-contains') {
    const text = (raw.condition.text ?? '').trim().slice(0, 120);
    if (!text) return { ok: false, error: 'Text to watch for is required.' };
    condition.text = text;
  } else if (condition.kind !== 'text-changes') {
    return { ok: false, error: 'Unknown condition.' };
  }
  return { ok: true, input: { name, url: url.toString(), condition, intervalMinutes: interval, lifetimeDays, maxRuns } };
}

export function newWatch(input: WatchInput, now: number = Date.now(), id?: string): WatchRecipe {
  return {
    id: id ?? `watch-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: input.name,
    url: input.url,
    condition: input.condition,
    intervalMinutes: input.intervalMinutes,
    createdAt: now,
    expiresAt: now + input.lifetimeDays * 86_400_000,
    maxRuns: input.maxRuns,
    runs: 0,
    state: 'active',
    history: [],
  };
}

/** Consent scope shown to the user before a watch is created. */
export function watchConsentScope(input: WatchInput): string {
  const what =
    input.condition.kind === 'price-below'
      ? `notify when the first price on the page drops below ${input.condition.threshold}`
      : input.condition.kind === 'text-contains'
        ? `notify when the page contains “${input.condition.text}”`
        : 'notify when the page text changes';
  return (
    `Reads ${input.url} every ${input.intervalMinutes} minutes for ${input.lifetimeDays} day(s), ` +
    `at most ${input.maxRuns} checks, and will ${what}. ` +
    'Extraction is on-device; no model is called, nothing is sent anywhere except the page request itself, ' +
    'and a watch can never write, submit, purchase, book or sign in. Pause or delete it any time.'
  );
}

/** Strip markup to visible-ish text for on-device extraction. */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

const PRICE_RE = /(?:₹|Rs\.?|INR|\$|€|£)\s?([\d,]+(?:\.\d{1,2})?)/i;

/** First currency price in the text, or undefined when none is present. */
export function extractFirstPrice(text: string): number | undefined {
  const match = PRICE_RE.exec(text);
  if (!match) return undefined;
  const value = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(value) ? value : undefined;
}

/** Small stable hash for text-changes baselines (not a security primitive). */
export function textHash(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}

const BLOCKED_RE = /captcha|are you a robot|verify you are human|access denied|unusual traffic/i;

export interface WatchEvaluation {
  status: WatchRunStatus;
  triggered: boolean;
  detail: string;
  value?: string;
  baselineHash?: string;
}

/** Evaluate one fetched page. Blocked/uncertain pages never trigger. */
export function evaluateWatch(watch: WatchRecipe, html: string): WatchEvaluation {
  const text = htmlToText(html.slice(0, WATCH_MAX_BYTES));
  if (!text) return { status: 'uncertain', triggered: false, detail: 'Page returned no readable text.' };
  if (BLOCKED_RE.test(text)) {
    return { status: 'blocked', triggered: false, detail: 'Page looks like a bot check / access block; not retried.' };
  }
  const { condition } = watch;
  if (condition.kind === 'price-below') {
    const price = extractFirstPrice(text);
    if (price === undefined) {
      return { status: 'uncertain', triggered: false, detail: 'No currency price found on the page.' };
    }
    const triggered = price < (condition.threshold ?? 0);
    return {
      status: triggered ? 'triggered' : 'ok',
      triggered,
      detail: triggered
        ? `Price ${price} is below ${condition.threshold}.`
        : `Price ${price} is not below ${condition.threshold}.`,
      value: String(price),
    };
  }
  if (condition.kind === 'text-contains') {
    const found = text.toLowerCase().includes((condition.text ?? '').toLowerCase());
    return {
      status: found ? 'triggered' : 'ok',
      triggered: found,
      detail: found ? `Page contains “${condition.text}”.` : `Page does not contain “${condition.text}” yet.`,
      value: found ? condition.text : undefined,
    };
  }
  const hash = textHash(text);
  if (!watch.baselineHash) {
    return { status: 'ok', triggered: false, detail: 'Baseline recorded; later changes will notify.', baselineHash: hash };
  }
  const changed = hash !== watch.baselineHash;
  return {
    status: changed ? 'triggered' : 'ok',
    triggered: changed,
    detail: changed ? 'Page text changed since the baseline.' : 'Page text unchanged.',
    baselineHash: hash,
  };
}

/**
 * Apply one run outcome, enforcing bounds. Triggered watches pause
 * themselves (state 'triggered') so one event cannot spam notifications;
 * the user resumes/re-arms explicitly.
 */
export function applyWatchRun(watch: WatchRecipe, evaluation: WatchEvaluation, now: number): WatchRecipe {
  const next: WatchRecipe = {
    ...watch,
    runs: watch.runs + 1,
    lastCheckedAt: now,
    lastStatus: evaluation.status,
    lastValue: evaluation.value ?? watch.lastValue,
    baselineHash: evaluation.baselineHash ?? watch.baselineHash,
    history: [
      ...watch.history,
      { at: now, status: evaluation.status, detail: evaluation.detail, value: evaluation.value },
    ].slice(-WATCH_HISTORY_CAP),
  };
  if (evaluation.triggered) next.state = 'triggered';
  else if (now >= next.expiresAt) next.state = 'expired';
  else if (next.runs >= next.maxRuns) next.state = 'exhausted';
  return next;
}

/** State a watch should be in at `now` before any fetch (bounds first). */
export function watchStateAt(watch: WatchRecipe, now: number): WatchState {
  if (watch.state !== 'active') return watch.state;
  if (now >= watch.expiresAt) return 'expired';
  if (watch.runs >= watch.maxRuns) return 'exhausted';
  return 'active';
}

export function isWatchDue(watch: WatchRecipe, now: number): boolean {
  if (watchStateAt(watch, now) !== 'active') return false;
  if (watch.lastCheckedAt === undefined) return true;
  return now - watch.lastCheckedAt >= watch.intervalMinutes * 60_000;
}

/** Strict-ish revalidation of stored watches; malformed records are dropped. */
export function sanitizeWatches(raw: unknown): WatchRecipe[] {
  if (!Array.isArray(raw)) return [];
  const out: WatchRecipe[] = [];
  for (const item of raw.slice(0, WATCH_MAX_COUNT)) {
    const w = item as Partial<WatchRecipe>;
    if (!w || typeof w.id !== 'string' || typeof w.url !== 'string' || !w.condition) continue;
    const valid = validateWatchInput({
      name: String(w.name ?? ''),
      url: w.url,
      condition: w.condition,
      intervalMinutes: Number(w.intervalMinutes),
      lifetimeDays: Math.max(1, Math.ceil((Number(w.expiresAt) - Number(w.createdAt)) / 86_400_000) || 1),
      maxRuns: Number(w.maxRuns),
    });
    if (!valid.ok) continue;
    out.push({
      id: w.id,
      name: valid.input.name,
      url: valid.input.url,
      condition: valid.input.condition,
      intervalMinutes: valid.input.intervalMinutes,
      createdAt: Number(w.createdAt) || Date.now(),
      expiresAt: Number(w.expiresAt) || Date.now(),
      maxRuns: valid.input.maxRuns,
      runs: Math.max(0, Math.floor(Number(w.runs) || 0)),
      state: (['active', 'paused', 'triggered', 'expired', 'exhausted'] as const).includes(w.state as WatchState)
        ? (w.state as WatchState)
        : 'paused',
      lastCheckedAt: typeof w.lastCheckedAt === 'number' ? w.lastCheckedAt : undefined,
      lastStatus: w.lastStatus,
      lastValue: typeof w.lastValue === 'string' ? w.lastValue : undefined,
      baselineHash: typeof w.baselineHash === 'string' ? w.baselineHash : undefined,
      history: Array.isArray(w.history) ? w.history.slice(-WATCH_HISTORY_CAP) : [],
    });
  }
  return out;
}

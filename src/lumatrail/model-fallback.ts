// Model fallback routing + local usage ledger (build .18).
//
// The user configures an ordered chain of provider/model destinations in
// Settings. When a model call fails with a billing/rate/server/timeout
// error (402, 408, 429, 5xx, network, local timeout) and nothing has
// streamed yet, the next chain entry may be tried — but only after the
// consent check for THAT exact destination+model passes. A remembered
// grant covers only its exact binding; an unconsented fallback
// destination asks (panel card) or stops. Fallback is never silent and
// never substitutes a destination the user did not put in the chain.
//
// Usage tracking is local-only: requests, tokens the provider returned,
// and an estimated cost from prices the USER entered (optional). No API
// keys, prompts, or reply text are ever recorded here.

export interface FallbackEntry {
  providerId: string;
  model: string;
  /** User-entered price per 1M input tokens, in `currency`. Optional. */
  priceInPer1M?: number;
  /** User-entered price per 1M output tokens, in `currency`. Optional. */
  priceOutPer1M?: number;
  currency?: string;
}

export interface FallbackConfig {
  enabled: boolean;
  /** Ordered destinations tried after the run's chosen model. Max 8. */
  chain: FallbackEntry[];
  /** Per-attempt timeout in ms; 0 = no local timeout. */
  timeoutMs: number;
}

export const FALLBACK_MAX_CHAIN = 8;
export const DEFAULT_FALLBACK_CONFIG: FallbackConfig = { enabled: false, chain: [], timeoutMs: 0 };

const cleanPrice = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100_000 ? v : undefined;

/** Sanitizes a stored/user config. Anything malformed is dropped, never trusted. */
export function validateFallbackConfig(raw: unknown): FallbackConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_FALLBACK_CONFIG, chain: [] };
  const r = raw as Record<string, unknown>;
  const seen = new Set<string>();
  const chain: FallbackEntry[] = [];
  if (Array.isArray(r.chain)) {
    for (const item of r.chain) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Record<string, unknown>;
      const providerId = typeof e.providerId === 'string' ? e.providerId.trim() : '';
      const model = typeof e.model === 'string' ? e.model.trim() : '';
      if (!providerId || !model || providerId.length > 128 || model.length > 256) continue;
      const key = `${providerId}\0${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const priceInPer1M = cleanPrice(e.priceInPer1M);
      const priceOutPer1M = cleanPrice(e.priceOutPer1M);
      const currency =
        typeof e.currency === 'string' && /^[A-Za-z]{3}$/.test(e.currency.trim())
          ? e.currency.trim().toUpperCase()
          : undefined;
      chain.push({
        providerId,
        model,
        ...(priceInPer1M !== undefined ? { priceInPer1M } : {}),
        ...(priceOutPer1M !== undefined ? { priceOutPer1M } : {}),
        ...(currency ? { currency } : {}),
      });
      if (chain.length >= FALLBACK_MAX_CHAIN) break;
    }
  }
  const t = typeof r.timeoutMs === 'number' && Number.isFinite(r.timeoutMs) ? Math.round(r.timeoutMs) : 0;
  const timeoutMs = t === 0 ? 0 : Math.min(600_000, Math.max(5_000, t));
  return { enabled: r.enabled === true && chain.length > 0, chain, timeoutMs };
}

/** Chain entries to try after `primary`, in user order, primary itself excluded. */
export function fallbackOrder(config: FallbackConfig, primary: { providerId: string; model: string }): FallbackEntry[] {
  if (!config.enabled) return [];
  return config.chain.filter(e => !(e.providerId === primary.providerId && e.model === primary.model));
}

export interface FailureInfo {
  status?: number;
  network?: boolean;
  timedOut?: boolean;
  message?: string;
}

/**
 * Only billing, rate-limit, server, network and timeout failures fall
 * back. Auth (401/403), bad-request (400/404/422), overflow and content
 * refusals do not: another destination would either fail the same way
 * or silently change the terms the user consented to.
 */
export function isFallbackEligible(f: FailureInfo): boolean {
  if (f.timedOut || f.network) return true;
  const s = f.status;
  if (s !== undefined && (s === 402 || s === 408 || s === 429 || s >= 500)) return true;
  return (
    !!f.message &&
    /\b(timeout|timed out|etimedout|econnreset|fetch failed)\b|err_free_prompt_cap|free prompt cap|out of .*credits|insufficient.*(credits|deposits|funds|balance)|rate limit/i.test(
      f.message,
    )
  );
}

export type AttemptOutcome<T> = { ok: true; value: T } | ({ ok: false } & FailureInfo);

export interface FallbackAttemptLog {
  providerId: string;
  model: string;
  outcome: 'ok' | 'failed' | 'consent-stopped' | 'skipped';
  status?: number;
}

export type FallbackResult<T> =
  | { kind: 'ok'; entry: FallbackEntry; value: T; attempts: FallbackAttemptLog[] }
  | { kind: 'consent-stopped'; entry: FallbackEntry; attempts: FallbackAttemptLog[] }
  | { kind: 'exhausted'; attempts: FallbackAttemptLog[] }
  | { kind: 'not-eligible'; entry: FallbackEntry; failure: FailureInfo; attempts: FallbackAttemptLog[] };

/**
 * Tries each entry in order. `consent(entry)` must resolve true only when
 * the exact destination+model is covered (remembered grant) or the user
 * just approved it on the panel card; false stops the whole chain —
 * later entries are NOT tried, because skipping past a refused
 * destination to a third one would widen the release beyond the ask.
 * `attempt(entry)` performs the call; it is never invoked before consent.
 */
export async function runFallbackChain<T>(
  entries: readonly FallbackEntry[],
  consent: (entry: FallbackEntry) => Promise<boolean>,
  attempt: (entry: FallbackEntry) => Promise<AttemptOutcome<T>>,
): Promise<FallbackResult<T>> {
  const attempts: FallbackAttemptLog[] = [];
  for (const entry of entries) {
    const allowed = await consent(entry).catch(() => false);
    if (!allowed) {
      attempts.push({ providerId: entry.providerId, model: entry.model, outcome: 'consent-stopped' });
      return { kind: 'consent-stopped', entry, attempts };
    }
    let outcome: AttemptOutcome<T>;
    try {
      outcome = await attempt(entry);
    } catch (error) {
      outcome = { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
    if (outcome.ok) {
      attempts.push({ providerId: entry.providerId, model: entry.model, outcome: 'ok' });
      return { kind: 'ok', entry, value: outcome.value, attempts };
    }
    attempts.push({
      providerId: entry.providerId,
      model: entry.model,
      outcome: 'failed',
      ...(outcome.status !== undefined ? { status: outcome.status } : {}),
    });
    if (!isFallbackEligible(outcome)) return { kind: 'not-eligible', entry, failure: outcome, attempts };
  }
  return { kind: 'exhausted', attempts };
}

// --- Local usage ledger -------------------------------------------------------

export interface UsageRow {
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  providerId: string;
  model: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  /** Estimated from user-entered prices only; absent when no price was set. */
  estCost?: number;
  currency?: string;
}

export const USAGE_MAX_ROWS = 500;

export function usageDay(at: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function estimateCost(
  inputTokens: number,
  outputTokens: number,
  price?: Pick<FallbackEntry, 'priceInPer1M' | 'priceOutPer1M'>,
): number | undefined {
  if (!price || (price.priceInPer1M === undefined && price.priceOutPer1M === undefined)) return undefined;
  const cost =
    (inputTokens / 1_000_000) * (price.priceInPer1M ?? 0) + (outputTokens / 1_000_000) * (price.priceOutPer1M ?? 0);
  return Math.round(cost * 1e6) / 1e6;
}

export interface UsageEvent {
  providerId: string;
  model: string;
  ok: boolean;
  inputTokens?: number;
  outputTokens?: number;
  at?: number;
  price?: Pick<FallbackEntry, 'priceInPer1M' | 'priceOutPer1M' | 'currency'>;
}

/** Pure ledger update: one row per provider/model/day/currency. */
export function recordUsage(rows: readonly UsageRow[], event: UsageEvent): UsageRow[] {
  const day = usageDay(event.at ?? Date.now());
  const input = Math.max(0, Math.floor(event.inputTokens ?? 0));
  const output = Math.max(0, Math.floor(event.outputTokens ?? 0));
  const cost = estimateCost(input, output, event.price);
  const currency = cost !== undefined ? (event.price?.currency ?? 'USD') : undefined;
  const next = rows.map(r => ({ ...r }));
  const row = next.find(
    r => r.day === day && r.providerId === event.providerId && r.model === event.model && r.currency === currency,
  );
  if (row) {
    row.requests += 1;
    if (!event.ok) row.errors += 1;
    row.inputTokens += input;
    row.outputTokens += output;
    if (cost !== undefined) row.estCost = Math.round(((row.estCost ?? 0) + cost) * 1e6) / 1e6;
  } else {
    next.push({
      day,
      providerId: event.providerId,
      model: event.model,
      requests: 1,
      errors: event.ok ? 0 : 1,
      inputTokens: input,
      outputTokens: output,
      ...(cost !== undefined ? { estCost: cost, currency } : {}),
    });
  }
  next.sort((a, b) => a.day.localeCompare(b.day) || a.providerId.localeCompare(b.providerId));
  return next.slice(-USAGE_MAX_ROWS);
}

/** Sanitizes a stored ledger; malformed rows are dropped. */
export function validateUsageLedger(raw: unknown): UsageRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: UsageRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.day)) continue;
    if (typeof r.providerId !== 'string' || !r.providerId || typeof r.model !== 'string' || !r.model) continue;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);
    const requests = num(r.requests);
    const errors = num(r.errors);
    const inputTokens = num(r.inputTokens);
    const outputTokens = num(r.outputTokens);
    if (requests === null || errors === null || inputTokens === null || outputTokens === null) continue;
    const estCost =
      typeof r.estCost === 'number' && Number.isFinite(r.estCost) && r.estCost >= 0 ? r.estCost : undefined;
    rows.push({
      day: r.day,
      providerId: r.providerId.slice(0, 128),
      model: r.model.slice(0, 256),
      requests,
      errors,
      inputTokens,
      outputTokens,
      ...(estCost !== undefined
        ? { estCost, currency: typeof r.currency === 'string' ? r.currency.slice(0, 3).toUpperCase() : 'USD' }
        : {}),
    });
  }
  return rows.slice(-USAGE_MAX_ROWS);
}

export interface UsageSummary {
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  /** Estimated totals grouped by currency; empty when no prices were entered. */
  estCostByCurrency: Record<string, number>;
}

export function summarizeUsage(rows: readonly UsageRow[]): UsageSummary {
  const out: UsageSummary = { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, estCostByCurrency: {} };
  for (const r of rows) {
    out.requests += r.requests;
    out.errors += r.errors;
    out.inputTokens += r.inputTokens;
    out.outputTokens += r.outputTokens;
    if (r.estCost !== undefined && r.currency)
      out.estCostByCurrency[r.currency] =
        Math.round(((out.estCostByCurrency[r.currency] ?? 0) + r.estCost) * 1e6) / 1e6;
  }
  return out;
}

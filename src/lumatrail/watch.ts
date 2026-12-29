/**
 * Bounded generic watches (.21 EPIC 1): source → extract → condition →
 * schedule → action. A watch is a user-created, read-only recipe: fetch one
 * public page on an interval, extract on-device (no model), and notify when
 * the condition triggers. Level conditions edge-trigger and keep monitoring;
 * snapshot conditions refresh their baseline after alerting. Watches never
 * write, submit, purchase, book or sign in. Pure logic only — storage,
 * alarms and fetch live in the extension layer.
 *
 * Only implemented capabilities exist here: page source, static render,
 * notify action. Email/clock sources, browser render and open/agent actions
 * are later phases and are rejected, never advertised.
 */
import {
  extractFirstPrice,
  extractList,
  extractNumber,
  identityMatchesBaseline,
  intendedProductMatches,
  isInstallmentContext,
  productIdentity,
  extractPrice,
  extractValue,
  findAll,
  htmlToText,
  mainText,
  nodeText,
  normalizeText,
  parseHtml,
  querySelectorAll,
} from './watch-extract';
import type { HtmlNode } from './watch-extract';

export { extractFirstPrice, htmlToText };

export const WATCH_MIN_INTERVAL_MINUTES = 15;
export const WATCH_MAX_INTERVAL_MINUTES = 7 * 24 * 60;
export const WATCH_MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
export const WATCH_MAX_RUNS = 500;
export const WATCH_MAX_COUNT = 20;
export const WATCH_HISTORY_CAP = 50;
export const WATCH_MAX_BYTES = 1_000_000;
export const WATCH_FAILURE_ALERT_AFTER = 2;
export const WATCH_BLOCKED_PAUSE_AFTER = 2;
export const WATCH_NOTICE_CAP = 100;
export const WATCH_BASELINE_LIST_CAP = 100;

export const WATCH_CONDITION_KINDS = [
  'price-below',
  'number-below',
  'number-above',
  'text-contains',
  'text-lacks',
  'text-changes',
  'text-equals',
  'item-appears',
  'item-disappears',
  'new-item',
  'count-zero',
  'count-at-least',
  'http-not-ok',
  'all',
  'any',
] as const;
export type WatchConditionKind = (typeof WATCH_CONDITION_KINDS)[number];
export type WatchState = 'active' | 'paused' | 'expired' | 'exhausted';
export type WatchRunStatus = 'ok' | 'triggered' | 'blocked' | 'error' | 'uncertain';
export type WatchExtract = 'price' | 'number' | 'text' | 'list' | 'value' | 'http-status';
export type WatchNoticeKind =
  'triggered' | 'blocked' | 'error' | 'uncertain' | 'expired' | 'exhausted' | 'product-changed';

export interface WatchSource {
  kind: 'page';
  url: string;
  render: 'static';
}

export interface WatchCondition {
  kind: WatchConditionKind;
  threshold?: number;
  /** ISO currency the threshold is in (price-below). Required for new
   *  watches; a threshold without a currency compares across currencies. */
  currency?: string;
  text?: string;
  count?: number;
  conditions?: WatchCondition[];
  extract?: WatchExtract;
  selector?: string;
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
  source: WatchSource;
  url: string;
  extract: WatchExtract;
  selector?: string;
  condition: WatchCondition;
  intervalMinutes: number;
  createdAt: number;
  expiresAt: number;
  maxRuns: number;
  runs: number;
  state: WatchState;
  pauseReason?: 'user' | 'blocked' | 'product-changed';
  onTrigger: 'notify';
  windowHours?: number;
  nextRunAt?: number;
  /** Alarm scheduling failure, persisted — never swallowed (.28 B). */
  schedulingError?: string;
  lastCheckedAt?: number;
  lastStatus?: WatchRunStatus;
  lastValue?: string;
  lastTriggeredAt?: number;
  consecutiveFailures: number;
  consecutiveBlocked: number;
  lastAlertKey?: string;
  wasTrue?: boolean;
  baselineHash?: string;
  baselineList?: string[];
  baselineCurrency?: string;
  /** Variant fingerprint from the first trustworthy sample (.30.2). */
  variantFingerprint?: string;
  /** Product name at baseline, for the product-changed notice. */
  baselineProduct?: string;
  /** Intended product identity, separate from the display name
   *  (.30.8 P0-23): renaming a nickname never breaks binding, and
   *  resume-accept rebinds this to the new product. */
  intendedProduct?: string;
  /** New product identity seen when paused product-changed. */
  pendingProduct?: string;
  /** Proof keys for absence conditions: presence was actually observed once. */
  absenceProof?: string[];
  history: WatchHistoryEntry[];
}

export interface WatchNotice {
  id: string;
  watchId: string;
  watchName: string;
  kind: WatchNoticeKind;
  title: string;
  detail: string;
  url?: string;
  at: number;
  read: boolean;
}

export interface WatchInput {
  name: string;
  url: string;
  condition: WatchCondition;
  intervalMinutes: number;
  lifetimeDays: number;
  maxRuns: number;
  sourceKind?: string;
  render?: string;
  extract?: WatchExtract | 'auto';
  selector?: string;
  onTrigger?: string;
  windowHours?: number;
}

export interface ValidWatchInput {
  name: string;
  url: string;
  condition: WatchCondition;
  intervalMinutes: number;
  lifetimeDays: number;
  maxRuns: number;
  sourceKind: 'page';
  render: 'static';
  extract: WatchExtract;
  selector?: string;
  onTrigger: 'notify';
  windowHours?: number;
}

export type WatchValidation = { ok: true; input: ValidWatchInput } | { ok: false; error: string };

const EXTRACTS: readonly string[] = ['price', 'number', 'text', 'list', 'value', 'http-status'];
const SNAPSHOT_KINDS: readonly string[] = ['text-changes', 'new-item'];

export function defaultExtractFor(kind: WatchConditionKind): WatchExtract {
  if (kind === 'price-below') return 'price';
  if (kind === 'number-below' || kind === 'number-above') return 'number';
  if (['item-appears', 'item-disappears', 'new-item', 'count-zero', 'count-at-least'].includes(kind)) return 'list';
  if (kind === 'http-not-ok') return 'http-status';
  return 'text';
}

export function normalizeCurrency(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const c = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? c : undefined;
}

function validateCondition(
  raw: WatchCondition,
  depth: number,
  legacy = false,
): { ok: true; condition: WatchCondition } | { ok: false; error: string } {
  if (!raw || !WATCH_CONDITION_KINDS.includes(raw.kind)) return { ok: false, error: 'Unknown condition.' };
  const condition: WatchCondition = { kind: raw.kind };
  if (raw.extract !== undefined) {
    if (!EXTRACTS.includes(raw.extract)) return { ok: false, error: 'Unknown extractor.' };
    condition.extract = raw.extract;
  }
  if (raw.selector !== undefined) {
    const selector = String(raw.selector).trim().slice(0, 200);
    if (selector) condition.selector = selector;
  }
  if (raw.kind === 'all' || raw.kind === 'any') {
    if (depth > 0) return { ok: false, error: 'Compound conditions cannot nest.' };
    const children = Array.isArray(raw.conditions) ? raw.conditions : [];
    if (!children.length || children.length > 5)
      return { ok: false, error: 'Compound condition needs 1–5 sub-conditions.' };
    condition.conditions = [];
    for (const child of children) {
      if (SNAPSHOT_KINDS.includes(child?.kind))
        return { ok: false, error: 'text-changes/new-item cannot be inside all/any.' };
      const valid = validateCondition(child, depth + 1, legacy);
      if (!valid.ok) return valid;
      condition.conditions.push(valid.condition);
    }
    return { ok: true, condition };
  }
  if (raw.kind === 'price-below' || raw.kind === 'number-below' || raw.kind === 'number-above') {
    const threshold = Number(raw.threshold);
    if (!Number.isFinite(threshold) || (raw.kind === 'price-below' && threshold <= 0))
      return { ok: false, error: 'Threshold must be a number (above 0 for price).' };
    condition.threshold = threshold;
    if (raw.kind === 'price-below' || raw.currency !== undefined) {
      const currency = normalizeCurrency(raw.currency);
      if (!currency && !legacy)
        return {
          ok: false,
          error:
            'Price watches need a currency (e.g. INR, USD) — a bare threshold cannot be compared safely. Ask the user which currency.',
        };
      if (currency) condition.currency = currency;
    }
  } else if (['text-contains', 'text-lacks', 'text-equals', 'item-appears', 'item-disappears'].includes(raw.kind)) {
    const text = (raw.text ?? '').trim().slice(0, 120);
    if (!text) return { ok: false, error: 'Text to watch for is required.' };
    condition.text = text;
  } else if (raw.kind === 'count-at-least') {
    const count = Math.floor(Number(raw.count));
    if (!Number.isFinite(count) || count < 1 || count > 1000) return { ok: false, error: 'Count must be 1–1000.' };
    condition.count = count;
  }
  return { ok: true, condition };
}

// --- SSRF guard ------------------------------------------------------------
// A watch fetches a URL repeatedly with the extension's <all_urls> host
// permission, so private/loopback/link-local/metadata targets are refused at
// creation, on stored-record sanitize, before every fetch, and on every
// redirect hop (the runner follows redirects manually and revalidates).
// Residual: a public hostname that *resolves* to a private address (DNS
// rebinding) cannot be detected from an extension — there is no DNS API to
// pin or inspect resolution — so literal/hostname checks are the boundary.
// The autorun fixture build (WXT_AUTORUN_URL set, developer-only, stubbed
// out of production) may watch its own loopback fixture server; private LAN
// and metadata stay refused even there.
const AUTORUN_BUILD = Boolean(import.meta.env?.WXT_AUTORUN_URL);

function ipv4BlockReason(octets: number[]): string | null {
  const [a, b] = octets;
  if (a === 127) return AUTORUN_BUILD ? null : 'loopback address';
  if (a === 0) return 'unspecified/this-network address';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private address';
  if (a === 169 && b === 254) return 'link-local/cloud-metadata address';
  if (a === 100 && b >= 64 && b <= 127) return 'CGNAT shared address space';
  if (a === 192 && b === 0) return 'reserved/documentation address';
  if (a === 198 && (b === 18 || b === 19)) return 'benchmarking address';
  if ((a === 192 && b === 88) || (a === 198 && b === 51) || (a === 203 && b === 0))
    return 'documentation/reserved address';
  if (a >= 224) return 'multicast/reserved address';
  return null;
}

function parseIpv6(host: string): number[] | null {
  let h = host.replace(/^\[|\]$/g, '').toLowerCase();
  const zone = h.indexOf('%');
  if (zone >= 0) h = h.slice(0, zone);
  // Embedded dotted IPv4 tail (::ffff:127.0.0.1 before URL normalization).
  const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4) {
    const o = v4.slice(1).map(Number);
    if (o.some(n => n > 255)) return null;
    h = `${h.slice(0, v4.index)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const halves = h.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(':').map(x => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN));
    return parts.some(Number.isNaN) ? null : parts;
  };
  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;
  const groups = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill(0), ...right] : left;
  return groups.length === 8 ? groups : null;
}

function ipv6BlockReason(g: number[]): string | null {
  const embeddedV4 = (): string | null => ipv4BlockReason([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
  if (g.every(x => x === 0)) return 'unspecified address';
  if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return AUTORUN_BUILD ? null : 'loopback address';
  // IPv4-mapped / NAT64 / 6to4 / Teredo embed an IPv4 target: judge that.
  if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) return embeddedV4();
  if (g[0] === 0x64 && g[1] === 0xff9b) return g[2] === 1 ? 'local-use NAT64 address' : embeddedV4();
  if (g[0] === 0x2002) return ipv4BlockReason([g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff]);
  if (g[0] === 0x2001 && g[1] === 0) return 'Teredo address';
  if ((g[0] & 0xfe00) === 0xfc00) return 'private (unique-local) address';
  if ((g[0] & 0xffc0) === 0xfe80) return 'link-local address';
  if ((g[0] & 0xff00) === 0xff00) return 'multicast address';
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return 'discard-only address';
  if (g[0] === 0x2001 && g[1] === 0xdb8) return 'documentation address';
  if (g[0] === 0x2001 && g[1] === 2) return 'benchmarking address';
  if ((g[0] & 0xe000) !== 0x2000) return 'non-global address';
  return null;
}

/**
 * Why this URL must never be fetched by a watch, or null when it is a public
 * http/https URL. WHATWG URL parsing already normalizes encoded IPv4 forms
 * (2130706433, 0x7f000001, 0177.0.0.1) to dotted quads before this runs.
 */
export function watchUrlBlockReason(raw: string | URL): string | null {
  let url: URL;
  try {
    url = typeof raw === 'string' ? new URL(raw) : raw;
  } catch {
    return 'URL is not valid.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'Only http/https URLs can be watched.';
  if (url.username || url.password) return 'URLs with embedded credentials are refused.';
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return 'URL has no host.';
  if (host.startsWith('[') || host.includes(':')) {
    const groups = parseIpv6(host);
    if (!groups) return 'URL host is not a valid address.';
    const reason = ipv6BlockReason(groups);
    return reason ? `Refused: ${reason} (${host}). Watches only read public pages.` : null;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const octets = host.split('.').map(Number);
    if (octets.some(n => n > 255)) return 'URL host is not a valid address.';
    const reason = ipv4BlockReason(octets);
    return reason ? `Refused: ${reason} (${host}). Watches only read public pages.` : null;
  }
  if (host === 'localhost' || host.endsWith('.localhost'))
    return AUTORUN_BUILD ? null : 'Refused: loopback host (localhost). Watches only read public pages.';
  if (
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host.endsWith('.internal') ||
    host.endsWith('.local') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.lan') ||
    host.endsWith('.corp') ||
    host.endsWith('.intranet') ||
    host.endsWith('.home')
  )
    return `Refused: private/metadata host (${host}). Watches only read public pages.`;
  if (!host.includes('.')) return `Refused: single-label host (${host}) is not a public page.`;
  return null;
}

export function validateWatchInput(raw: WatchInput, legacy = false): WatchValidation {
  const name = (raw.name ?? '').trim().slice(0, 80);
  if (!name) return { ok: false, error: 'Name is required.' };
  if (raw.sourceKind !== undefined && raw.sourceKind !== 'page')
    return { ok: false, error: `Source "${raw.sourceKind}" is not available in this build (page watches only).` };
  if (raw.render !== undefined && raw.render !== 'static')
    return { ok: false, error: 'Browser-rendered watches are not available in this build (static fetch only).' };
  if (raw.onTrigger !== undefined && raw.onTrigger !== 'notify')
    return { ok: false, error: 'Only the notify action is available in this build.' };
  let url: URL;
  try {
    url = new URL((raw.url ?? '').trim());
  } catch {
    return { ok: false, error: 'URL is not valid.' };
  }
  const blockReason = watchUrlBlockReason(url);
  if (blockReason) return { ok: false, error: blockReason };
  const interval = Math.floor(raw.intervalMinutes);
  if (!Number.isFinite(interval) || interval < WATCH_MIN_INTERVAL_MINUTES || interval > WATCH_MAX_INTERVAL_MINUTES)
    return {
      ok: false,
      error: `Interval must be ${WATCH_MIN_INTERVAL_MINUTES}–${WATCH_MAX_INTERVAL_MINUTES} minutes.`,
    };
  const lifetimeDays = Math.floor(raw.lifetimeDays);
  if (!Number.isFinite(lifetimeDays) || lifetimeDays < 1 || lifetimeDays * 86_400_000 > WATCH_MAX_LIFETIME_MS)
    return { ok: false, error: 'Lifetime must be 1–30 days.' };
  const maxRuns = Math.floor(raw.maxRuns);
  if (!Number.isFinite(maxRuns) || maxRuns < 1 || maxRuns > WATCH_MAX_RUNS)
    return { ok: false, error: `Max runs must be 1–${WATCH_MAX_RUNS}.` };
  const validCondition = validateCondition(raw.condition, 0, legacy);
  if (!validCondition.ok) return validCondition;
  const condition = validCondition.condition;
  let extract: WatchExtract;
  if (raw.extract === undefined || raw.extract === 'auto') extract = defaultExtractFor(condition.kind);
  else if (EXTRACTS.includes(raw.extract)) extract = raw.extract;
  else return { ok: false, error: 'Unknown extractor.' };
  const selector = raw.selector?.trim().slice(0, 200) || undefined;
  let windowHours: number | undefined;
  if (raw.windowHours !== undefined) {
    windowHours = Math.floor(Number(raw.windowHours));
    if (!Number.isFinite(windowHours) || windowHours < 1 || windowHours > 720)
      return { ok: false, error: 'Window must be 1–720 hours.' };
  }
  if (condition.kind === 'count-zero' && !selector && !condition.text)
    return { ok: false, error: 'count-zero needs a selector (what to count).' };
  return {
    ok: true,
    input: {
      name,
      url: url.toString(),
      condition,
      intervalMinutes: interval,
      lifetimeDays,
      maxRuns,
      sourceKind: 'page',
      render: 'static',
      extract,
      selector,
      onTrigger: 'notify',
      windowHours,
    },
  };
}

export function newWatch(input: ValidWatchInput | WatchInput, now: number = Date.now(), id?: string): WatchRecipe {
  return {
    id: id ?? `watch-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    name: input.name,
    source: { kind: 'page', url: input.url, render: 'static' },
    url: input.url,
    extract: input.extract && input.extract !== 'auto' ? input.extract : defaultExtractFor(input.condition.kind),
    selector: input.selector,
    condition: input.condition,
    intervalMinutes: input.intervalMinutes,
    createdAt: now,
    expiresAt: now + input.lifetimeDays * 86_400_000,
    maxRuns: input.maxRuns,
    runs: 0,
    state: 'active',
    onTrigger: 'notify',
    windowHours: input.windowHours,
    intendedProduct: input.name,
    nextRunAt: now,
    consecutiveFailures: 0,
    consecutiveBlocked: 0,
    history: [],
  };
}

/**
 * Retry identity (.30.3 P1-02): a create identical in every material
 * parameter returns the existing recipe. Same product with a different
 * schedule is NOT identical — it is a second independent watch, and
 * only an explicit update mutates a recipe.
 */
export function findIdenticalWatch(
  current: readonly WatchRecipe[],
  input: ValidWatchInput,
  now: number,
): WatchRecipe | undefined {
  return current.find(w => {
    if (
      w.url !== input.url ||
      w.name !== input.name ||
      JSON.stringify(w.condition) !== JSON.stringify(input.condition) ||
      w.state === 'expired' ||
      w.state === 'exhausted' ||
      w.expiresAt <= now
    )
      return false;
    const remainingDays = Math.max(1, Math.ceil((w.expiresAt - now) / 86_400_000));
    return (
      w.intervalMinutes === input.intervalMinutes &&
      w.maxRuns === input.maxRuns &&
      (w.windowHours ?? undefined) === (input.windowHours ?? undefined) &&
      w.extract === input.extract &&
      (w.selector ?? undefined) === (input.selector ?? undefined) &&
      remainingDays === input.lifetimeDays
    );
  });
}

export function watchConditionLabel(condition: WatchCondition): string {
  switch (condition.kind) {
    case 'price-below':
      return `price below ${condition.currency ? `${condition.currency} ` : ''}${condition.threshold}`;
    case 'number-below':
      return `number below ${condition.threshold}`;
    case 'number-above':
      return `number above ${condition.threshold}`;
    case 'text-contains':
      return `page contains “${condition.text}”`;
    case 'text-lacks':
      return `page stops saying “${condition.text}”`;
    case 'text-changes':
      return 'page text changes';
    case 'text-equals':
      return `value equals “${condition.text}”`;
    case 'item-appears':
      return `“${condition.text}” appears in the list`;
    case 'item-disappears':
      return `“${condition.text}” disappears from the list`;
    case 'new-item':
      return 'a new item appears in the list';
    case 'count-zero':
      return 'matching count reaches zero';
    case 'count-at-least':
      return `at least ${condition.count} matching items`;
    case 'http-not-ok':
      return 'site stops answering OK (HTTP error)';
    case 'all':
      return `all of: ${(condition.conditions ?? []).map(watchConditionLabel).join(' + ')}`;
    case 'any':
      return `any of: ${(condition.conditions ?? []).map(watchConditionLabel).join(' / ')}`;
  }
}

/** Exact local time for a scheduled check, for approval/edit surfaces. */
export function watchNextCheckLabel(nextRunAt: number | undefined, now: number = Date.now()): string {
  if (nextRunAt === undefined) return 'no next check scheduled';
  const when = new Date(nextRunAt).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
  return nextRunAt <= now ? `next check overdue (was ${when}); runs when Chrome next wakes` : `next check ${when}`;
}

const WATCH_COLOURS = new Set([
  'black',
  'white',
  'red',
  'blue',
  'green',
  'grey',
  'gray',
  'silver',
  'gold',
  'pink',
  'purple',
  'orange',
  'yellow',
  'brown',
  'beige',
  'teal',
  'navy',
  'maroon',
  'cream',
  'charcoal',
  'midnight',
  'starlight',
]);

function mismatchTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/(\d)\s+(gb|tb|mb|ml|kg|mah|inch|inches|cm|mm)\b/g, '$1$2')
    .split(/[^a-z0-9₹$€£.]+/)
    .filter(Boolean);
}

function mismatchField(token: string): 'capacity/size' | 'colour' | 'model' | 'price' | 'variant' {
  if (/^\d+(\.\d+)?(gb|tb|mb|ml|l|kg|g|mah|inch|inches|in|cm|mm|w)$/.test(token)) return 'capacity/size';
  if (WATCH_COLOURS.has(token)) return 'colour';
  if (/^[₹$€£]?\d[\d,.]*$/.test(token)) return 'price';
  if (/[a-z]/.test(token) && /\d/.test(token)) return 'model';
  return 'variant';
}

/**
 * Which field actually differs between the watched product and the page
 * (.30.5 P2-05). The two names often look identical at a glance — the
 * difference is one token (256GB vs 128GB, red vs blue, X42 vs X43) —
 * so name that field and both values instead of quoting both names.
 * Fingerprints (structured SKU/variant tokens) are compared too, for
 * when the visible names really are the same.
 */
export function describeProductMismatch(
  watchName: string,
  pageName: string,
  baselineFingerprint?: string,
  pageFingerprint?: string,
): string {
  const watchTokens = mismatchTokens(watchName);
  const pageTokens = mismatchTokens(pageName);
  const onlyWatch = watchTokens.filter(t => !pageTokens.includes(t));
  const onlyPage = pageTokens.filter(t => !watchTokens.includes(t));
  const fields = new Map<string, { watch: string[]; page: string[] }>();
  for (const t of onlyWatch) {
    const f = mismatchField(t);
    fields.set(f, { watch: [...(fields.get(f)?.watch ?? []), t], page: fields.get(f)?.page ?? [] });
  }
  for (const t of onlyPage) {
    const f = mismatchField(t);
    fields.set(f, { watch: fields.get(f)?.watch ?? [], page: [...(fields.get(f)?.page ?? []), t] });
  }
  // Generic watch words ("price watch") are not a product difference.
  const variant = fields.get('variant');
  if (variant)
    fields.set('variant', {
      watch: variant.watch.filter(t => !['price', 'watch', 'alert', 'below', 'above'].includes(t)),
      page: variant.page,
    });
  const parts = [...fields.entries()]
    .filter(([, v]) => v.watch.length || v.page.length)
    .map(([field, v]) => `${field}: watch “${v.watch.join(' ') || '—'}”, page “${v.page.join(' ') || '—'}”`);
  if (parts.length) return `What differs — ${parts.join('; ')}.`;
  const base = new Set((baselineFingerprint ?? '').split(' ').filter(Boolean));
  const page = new Set((pageFingerprint ?? '').split(' ').filter(Boolean));
  const baseOnly = [...base].filter(t => !page.has(t));
  const pageOnly = [...page].filter(t => !base.has(t));
  if (baseOnly.length || pageOnly.length)
    return (
      'The visible names look the same; the structured variant/SKU tokens differ — ' +
      `watch “${baseOnly.join(' ') || '—'}”, page “${pageOnly.join(' ') || '—'}”.`
    );
  return 'The names look the same, but the variant identity no longer matches the baseline.';
}

export function watchConsentScope(input: ValidWatchInput, now: number = Date.now()): string {
  return (
    `Reads ${input.url} every ${input.intervalMinutes} minutes for ${input.lifetimeDays} day(s), ` +
    `at most ${input.maxRuns} checks, and will notify when ${watchConditionLabel(input.condition)}. ` +
    `First check starts right after you approve — approving now means first check about ${new Date(now).toLocaleString()}, ` +
    `then ${watchNextCheckLabel(now + input.intervalMinutes * 60_000, now)}. Static fetch only (no JavaScript, no sign-in pages); ` +
    'private/local/metadata addresses and redirects to them are refused; ' +
    'runs on this device while Chrome is open, checks are best-effort. Extraction is on-device; no model is called, ' +
    'nothing is sent anywhere except the page request itself, and a watch can never write, submit, purchase, book or sign in. ' +
    'If the page cannot be read you will be told. Pause or delete it any time.'
  );
}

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

const BLOCKED_RE = /captcha|are you a robot|verify you are human|access denied|unusual traffic|bot check/i;
const LOGIN_PATH_RE = /\/(login|signin|sign-in|sso|oauth|auth|captcha)(\/|$|\?)/i;

export interface WatchEvaluation {
  status: WatchRunStatus;
  triggered: boolean;
  detail: string;
  value?: string;
  wasTrue?: boolean;
  baselineHash?: string;
  baselineList?: string[];
  baselineCurrency?: string;
  /** Variant fingerprint from the first trustworthy sample (.30.2). */
  variantFingerprint?: string;
  /** Product name at baseline, for the product-changed notice. */
  baselineProduct?: string;
  /** Whole product changed at a stable URL: suspend, never alert. */
  productChanged?: boolean;
  /** Proof keys for absence conditions: presence was actually observed once. */
  absenceProof?: string[];
  /** Intended product bound at first trustworthy sample (.30.9). */
  intendedProduct?: string;
}

export interface WatchFetchContext {
  status?: number;
  finalUrl?: string;
  contentType?: string;
  now?: number;
  /** Body hit the streaming cap: absence/snapshot conditions must not judge a prefix. */
  truncated?: boolean;
}

interface EvalCtx {
  watch: WatchRecipe;
  root: HtmlNode;
  body: string;
  text: string;
  status?: number;
  now: number;
}

// 'unproven': an absence condition is currently true but presence was never
// observed for this watch/URL/selector, so absence alone is not evidence and
// must not alert. Presence observed once records a proof key; only a later
// present -> absent transition triggers.
type Outcome = {
  kind: 'true' | 'false' | 'uncertain' | 'unproven';
  detail: string;
  value?: string;
  currency?: string;
  proof?: string[];
};
const uncertain = (detail: string): Outcome => ({ kind: 'uncertain', detail });

const ABSENCE_KINDS: readonly string[] = ['text-lacks', 'item-disappears', 'count-zero'];
export function conditionHasAbsence(condition: WatchCondition): boolean {
  return ABSENCE_KINDS.includes(condition.kind) || (condition.conditions ?? []).some(conditionHasAbsence);
}
function proofKey(ctx: EvalCtx, path: string, condition: WatchCondition, selector?: string): string {
  const scope = textHash(`${ctx.watch.url}|${selector ?? ctx.watch.selector ?? ''}|${condition.extract ?? ''}`);
  return `${scope}:${path}:${condition.kind}:${textHash(condition.text ?? '')}`;
}
function absenceOutcome(
  ctx: EvalCtx,
  path: string,
  condition: WatchCondition,
  selector: string | undefined,
  absent: boolean,
  detail: string,
  value?: string,
): Outcome {
  const key = proofKey(ctx, path, condition, selector);
  if (!absent) return { kind: 'false', detail, value, proof: [key] };
  if ((ctx.watch.absenceProof ?? []).includes(key)) return { kind: 'true', detail, value };
  return {
    kind: 'unproven',
    detail: `${detail} Not alerting yet: it was never seen present on this page, so absence is not proof (baseline not established).`,
    value,
  };
}

function selectedText(ctx: EvalCtx, selector: string | undefined): { found: boolean; text: string } {
  if (!selector) return { found: ctx.text.length > 0, text: ctx.text };
  const value = extractValue(ctx.root, ctx.body, selector);
  if (value.found) return { found: true, text: value.value ?? '' };
  const nodes = querySelectorAll(ctx.root, selector);
  return nodes.length ? { found: true, text: normalizeText(nodeText(nodes[0])) } : { found: false, text: '' };
}

/**
 * Word-boundary, negation-aware phrase matching (.24): "Available" must
 * not match inside "Unavailable", and "not available" / "no longer in
 * stock" are absences, not presences. Returns the count of affirmative
 * occurrences. Needles with non-word edges fall back to boundary checks
 * on whichever side is a word character.
 */
export function countTextMatches(haystack: string, needleRaw: string): number {
  const hay = haystack.toLowerCase();
  const needle = needleRaw.trim().toLowerCase();
  if (!needle) return 0;
  const isWord = (ch: string | undefined) => !!ch && /[\p{L}\p{N}_]/u.test(ch);
  let count = 0;
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0) return count;
    from = at + needle.length;
    if (isWord(needle[0]) && isWord(hay[at - 1])) continue;
    if (isWord(needle[needle.length - 1]) && isWord(hay[at + needle.length])) continue;
    // Negation only within the same clause, immediately before the
    // phrase: "not available", "no longer in stock", "out of stock".
    // A negation in a previous sentence must not poison this occurrence.
    const clause =
      hay
        .slice(Math.max(0, at - 48), at)
        .split(/[.!?;\n]/)
        .pop() ?? '';
    const words = clause.split(/[^\p{L}\p{N}']+/u).filter(Boolean);
    const tail = words.slice(-3).join(' ');
    const negated =
      !/(?:^| )not only$/.test(tail) &&
      /(?:^| )(?:not|no|never|not yet|no longer|out of|isn't|aren't|wasn't|weren't|don't|doesn't|didn't|can't|cannot)$/.test(
        tail,
      );
    if (negated) continue;
    count++;
  }
}
export const textMatches = (haystack: string, needle: string): boolean => countTextMatches(haystack, needle) > 0;

function evaluateLevel(
  condition: WatchCondition,
  ctx: EvalCtx,
  extract: WatchExtract,
  selector?: string,
  path = '0',
): Outcome {
  const sel = condition.selector ?? selector;
  const ext = condition.extract ?? extract;
  switch (condition.kind) {
    case 'all':
    case 'any': {
      const results = (condition.conditions ?? []).map((child, i) =>
        evaluateLevel(
          child,
          ctx,
          child.extract ?? defaultExtractFor(child.kind),
          child.selector ?? selector,
          `${path}.${i}`,
        ),
      );
      const detail = results.map(r => r.detail).join('; ');
      const value =
        results
          .map(r => r.value)
          .filter(Boolean)
          .join(' · ') || undefined;
      const currency = results.find(r => r.currency)?.currency;
      const proof = results.flatMap(r => r.proof ?? []);
      if (condition.kind === 'all') {
        if (results.some(r => r.kind === 'uncertain')) return { kind: 'uncertain', detail, value, currency, proof };
        if (results.every(r => r.kind === 'true')) return { kind: 'true', detail, value, currency, proof };
        if (results.every(r => r.kind === 'true' || r.kind === 'unproven'))
          return { kind: 'unproven', detail, value, currency, proof };
        return { kind: 'false', detail, value, currency, proof };
      }
      if (results.some(r => r.kind === 'true')) return { kind: 'true', detail, value, currency, proof };
      if (results.some(r => r.kind === 'uncertain')) return { kind: 'uncertain', detail, value, currency, proof };
      if (results.some(r => r.kind === 'unproven')) return { kind: 'unproven', detail, value, currency, proof };
      return { kind: 'false', detail, value, currency, proof };
    }
    case 'http-not-ok': {
      if (ctx.status === undefined) return uncertain('No HTTP status available.');
      const bad = ctx.status >= 400;
      return {
        kind: bad ? 'true' : 'false',
        detail: bad ? `Site answered HTTP ${ctx.status}.` : `Site answered HTTP ${ctx.status} (ok).`,
        value: String(ctx.status),
      };
    }
    case 'price-below':
    case 'number-below':
    case 'number-above': {
      let amount: number;
      let currency: string | undefined;
      if (ext === 'price' || condition.kind === 'price-below') {
        const price = extractPrice(ctx.root, sel);
        if (!price.ok)
          return uncertain(
            price.reason === 'ambiguous'
              ? 'Price format is ambiguous; not guessing.'
              : price.reason === 'multiple'
                ? 'Page shows several different prices (multiple products?) — not guessing which is yours. Narrow the watch with a selector for the exact product/price, then resume.'
                : 'No currency price found on the page.',
          );
        amount = price.amount;
        currency = price.currency;
        const expectedCurrency = normalizeCurrency(condition.currency) ?? normalizeCurrency(ctx.watch.baselineCurrency);
        if (condition.kind === 'price-below' && !expectedCurrency)
          return uncertain(
            'This price watch has no currency stored, so its threshold cannot be compared safely. Recreate it with a currency (e.g. INR) to resume alerts.',
          );
        if (expectedCurrency && !currency)
          return uncertain(`Page price has no currency; not comparing it against a ${expectedCurrency} threshold.`);
        if (expectedCurrency && currency && currency !== expectedCurrency)
          return uncertain(
            `Currency mismatch (watch is ${expectedCurrency}, page shows ${currency}); not comparing across currencies.`,
          );
      } else {
        const { found, text } = selectedText(ctx, sel);
        if (!found || !text) return uncertain('Number source not found on the page.');
        // Number-level EMI guard (.30.9): an installment figure read
        // through a selector is not the watched number.
        const numberMatch = /-?[\d][\d.,\s]{0,40}\d|-?\d/.exec(text);
        if (numberMatch && isInstallmentContext(text, numberMatch.index, numberMatch[0].length))
          return uncertain('The number found is an EMI/installment figure, not the watched value; not guessing.');
        const num = extractNumber(text);
        if (num === undefined) return uncertain('No number found on the page.');
        if (num === 'ambiguous') return uncertain('Number format is ambiguous; not guessing.');
        amount = num;
      }
      const threshold = condition.threshold ?? 0;
      const hit = condition.kind === 'number-above' ? amount > threshold : amount < threshold;
      const shown = currency ? `${currency} ${amount}` : String(amount);
      return {
        kind: hit ? 'true' : 'false',
        detail: `${shown} is ${hit ? '' : 'not '}${condition.kind === 'number-above' ? 'above' : 'below'} ${threshold}.`,
        value: shown,
        currency,
      };
    }
    case 'text-contains':
    case 'text-lacks':
    case 'text-equals': {
      const { found, text } = selectedText(ctx, sel);
      if (!found) return uncertain('Watched text/selector not found; page may not have loaded.');
      if (!text && !sel && condition.kind !== 'text-equals')
        return uncertain('Page returned no readable text; absence is not evidence.');
      const needle = condition.text ?? '';
      const hit =
        condition.kind === 'text-contains'
          ? textMatches(text, needle)
          : condition.kind === 'text-lacks'
            ? !textMatches(text, needle)
            : text.trim().toLowerCase() === needle.trim().toLowerCase();
      const detail =
        condition.kind === 'text-lacks'
          ? hit
            ? `Page no longer says “${condition.text}”.`
            : `Page still says “${condition.text}”.`
          : hit
            ? `Page ${condition.kind === 'text-equals' ? 'equals' : 'contains'} “${condition.text}”.`
            : `Page does not ${condition.kind === 'text-equals' ? 'equal' : 'contain'} “${condition.text}” yet.`;
      const value = ext === 'value' ? text.slice(0, 120) : hit ? condition.text : undefined;
      if (condition.kind === 'text-lacks') return absenceOutcome(ctx, path, condition, sel, hit, detail, value);
      return { kind: hit ? 'true' : 'false', detail, value };
    }
    case 'item-appears':
    case 'item-disappears':
    case 'count-zero':
    case 'count-at-least': {
      let count: number;
      let found: boolean;
      let present = false;
      if (ext === 'text' && condition.text) {
        found = ctx.text.length > 0;
        count = found ? countTextMatches(ctx.text, condition.text) : 0;
        present = count > 0;
      } else {
        const list = extractList(ctx.root, sel);
        found = list.found;
        const needle = condition.text ?? '';
        present = needle ? list.items.some(i => textMatches(i, needle)) : list.items.length > 0;
        count =
          needle &&
          (condition.kind === 'count-zero' ||
            condition.kind === 'count-at-least' ||
            condition.kind === 'item-appears' ||
            condition.kind === 'item-disappears')
            ? list.items.filter(i => textMatches(i, needle)).length
            : list.items.length;
        if ((condition.kind === 'count-zero' || condition.kind === 'count-at-least') && !condition.text)
          count = list.items.length;
      }
      if (!found) return uncertain('List/selector not found; page may not have loaded (not treated as empty).');
      if (condition.kind === 'item-appears')
        return {
          kind: present ? 'true' : 'false',
          detail: present ? `“${condition.text}” is in the list.` : `“${condition.text}” is not in the list yet.`,
          value: present ? condition.text : undefined,
        };
      if (condition.kind === 'item-disappears')
        return absenceOutcome(
          ctx,
          path,
          condition,
          sel,
          !present,
          present ? `“${condition.text}” is still in the list.` : `“${condition.text}” disappeared from the list.`,
        );
      if (condition.kind === 'count-at-least') {
        const hit = count >= (condition.count ?? 1);
        return {
          kind: hit ? 'true' : 'false',
          detail: `Count is ${count} (watching for at least ${condition.count}).`,
          value: String(count),
        };
      }
      const windowMs = (ctx.watch.windowHours ?? 0) * 3_600_000;
      if (windowMs && ctx.now - ctx.watch.createdAt < windowMs)
        return {
          kind: 'false',
          detail: `Count is ${count}; zero only counts after ${ctx.watch.windowHours}h.`,
          value: String(count),
          // A non-zero count inside the window still proves presence.
          proof: count > 0 ? [proofKey(ctx, path, condition, sel)] : undefined,
        };
      return absenceOutcome(
        ctx,
        path,
        condition,
        sel,
        count === 0,
        count === 0 ? 'Count reached zero.' : `Count is ${count}, not zero.`,
        String(count),
      );
    }
    default:
      return uncertain(`Condition ${condition.kind} needs a baseline; handled as snapshot.`);
  }
}

export function evaluateWatch(watch: WatchRecipe, html: string, fetchCtx: WatchFetchContext = {}): WatchEvaluation {
  const body = html.slice(0, WATCH_MAX_BYTES);
  const now = fetchCtx.now ?? Date.now();
  if (fetchCtx.finalUrl) {
    try {
      const final = new URL(fetchCtx.finalUrl);
      const original = new URL(watch.url);
      // Same-origin login redirects count too: a session-expired page bouncing
      // to /login on the same host must not read as "text disappeared". Only a
      // watch the user pointed at a login path itself is exempt.
      if (LOGIN_PATH_RE.test(final.pathname) && !LOGIN_PATH_RE.test(original.pathname))
        return {
          status: 'blocked',
          triggered: false,
          detail: 'Redirected to a login/SSO page; not evaluating conditions on it.',
        };
    } catch {
      // unparsable final URL: fall through to content checks
    }
  }
  const root = parseHtml(body);
  const text = mainText(root);
  const isJson = /json/i.test(fetchCtx.contentType ?? '') || /^\s*[[{]/.test(body);
  const selectorFound =
    !!watch.selector &&
    (querySelectorAll(root, watch.selector).length > 0 || extractValue(root, body, watch.selector).found);
  if (watch.condition.kind !== 'http-not-ok' && !text && !isJson && !selectorFound)
    return { status: 'uncertain', triggered: false, detail: 'Page returned no readable text (JS-only or empty).' };
  if (BLOCKED_RE.test(text))
    return { status: 'blocked', triggered: false, detail: 'Page looks like a bot check / access block.' };
  const snapshotKind = watch.condition.kind === 'text-changes' || watch.condition.kind === 'new-item';
  if (fetchCtx.truncated && (snapshotKind || conditionHasAbsence(watch.condition)))
    return {
      status: 'uncertain',
      triggered: false,
      detail: `Page is larger than the ${WATCH_MAX_BYTES}-byte check cap; not judging absence/change from a prefix.`,
    };
  // A password form means this is a sign-in wall (fetches are credential-free),
  // however it was reached. Presence conditions can still be read safely, but
  // absence/snapshot conditions would false-trigger on the login page.
  if (
    (snapshotKind || conditionHasAbsence(watch.condition)) &&
    findAll(root, n => n.tag === 'input' && (n.attrs.type ?? '').toLowerCase() === 'password').length > 0
  )
    return {
      status: 'blocked',
      triggered: false,
      detail: 'Page shows a sign-in form; not evaluating absence/change conditions on it.',
    };
  const ctx: EvalCtx = { watch, root, body, text, status: fetchCtx.status, now };

  // Identity for ALL condition kinds (.30.9): text-equals,
  // item-appears, count, text-changes, new-item, disappears and
  // count-zero bind to the same product identity as price watches —
  // a swapped product must never trigger any of them. Only
  // http-not-ok (a status watch, no product) is exempt.
  const identity = watch.condition.kind === 'http-not-ok' ? null : productIdentity(root);
  if (identity) {
    const intended = intendedProductMatches(watch.intendedProduct ?? watch.name, identity);
    const blankAfterBaseline = !identity.name && !identity.fingerprint && !!watch.variantFingerprint;
    if (intended === 'mismatch' || intended === 'blank' || blankAfterBaseline) {
      return {
        status: 'uncertain',
        triggered: false,
        productChanged: true,
        detail:
          intended === 'mismatch'
            ? `Product changed / mismatch: this page shows “${identity.name.slice(0, 80)}”, but the watch is for “${watch.name.slice(0, 80)}”. ${describeProductMismatch(watch.name, identity.name, watch.variantFingerprint, identity.fingerprint)} ` +
              'Alerts are suspended and the watch is paused — resume only if this is the product you want, or delete and recreate it for the right variant.'
            : `Product identity missing: the page no longer names the product${watch.baselineProduct ? ` (“${watch.baselineProduct.slice(0, 80)}”)` : ''}, so this page cannot be trusted for your watch. ` +
              'Alerts are suspended and the watch is paused — check the page, then resume or recreate it with a selector for the exact product.',
        value: identity.name.slice(0, 120) || undefined,
      };
    }
    if (watch.variantFingerprint && identity.name && !identityMatchesBaseline(watch.variantFingerprint, identity)) {
      return {
        status: 'uncertain',
        triggered: false,
        productChanged: true,
        detail:
          `Product changed: this page now shows “${identity.name.slice(0, 80)}”` +
          `${watch.baselineProduct ? `, but the watch is for “${watch.baselineProduct.slice(0, 80)}”` : ''}. ${describeProductMismatch(watch.baselineProduct ?? watch.name, identity.name, watch.variantFingerprint, identity.fingerprint)} ` +
          'Alerts are suspended and the watch is paused — resume it only if the new product is the one you want, or delete and recreate it.',
        value: identity.name.slice(0, 120),
      };
    }
  }
  const identityFields = {
    variantFingerprint: watch.variantFingerprint ?? (identity?.fingerprint || undefined),
    baselineProduct: watch.baselineProduct ?? (identity?.name ? identity.name.slice(0, 160) : undefined),
    intendedProduct: watch.intendedProduct ?? (identity?.name ? identity.name.slice(0, 160) : watch.name),
  };

  if (watch.condition.kind === 'text-changes') {
    const { found, text: watched } = selectedText(ctx, watch.selector);
    if (!found || !watched)
      return { status: 'uncertain', triggered: false, detail: 'Watched text not found; no baseline change.' };
    const hash = textHash(watched);
    if (!watch.baselineHash)
      return {
        status: 'ok',
        triggered: false,
        detail: 'Baseline recorded; later changes will notify.',
        baselineHash: hash,
        wasTrue: false,
        ...identityFields,
      };
    const changed = hash !== watch.baselineHash;
    return {
      status: changed ? 'triggered' : 'ok',
      triggered: changed,
      detail: changed ? 'Page text changed since the baseline.' : 'Page text unchanged.',
      baselineHash: hash,
      wasTrue: false,
      ...identityFields,
    };
  }
  if (watch.condition.kind === 'new-item') {
    const list = extractList(root, watch.selector);
    if (!list.found)
      return { status: 'uncertain', triggered: false, detail: 'List/selector not found; baseline kept.' };
    const items = list.items.slice(0, WATCH_BASELINE_LIST_CAP);
    if (!watch.baselineList)
      return {
        status: 'ok',
        triggered: false,
        detail: `Baseline recorded (${items.length} item(s)); new items will notify.`,
        baselineList: items,
        value: String(items.length),
        wasTrue: false,
        ...identityFields,
      };
    const fresh = items.filter(i => !watch.baselineList!.includes(i));
    return {
      status: fresh.length ? 'triggered' : 'ok',
      triggered: fresh.length > 0,
      detail: fresh.length ? `New item(s): ${fresh.slice(0, 5).join(' · ')}` : 'No new items.',
      baselineList: items,
      value: fresh[0] ?? String(items.length),
      wasTrue: false,
      ...identityFields,
    };
  }

  const outcome = evaluateLevel(watch.condition, ctx, watch.extract, watch.selector);
  if (outcome.kind === 'uncertain')
    return {
      status: 'uncertain',
      triggered: false,
      detail: outcome.detail,
      value: outcome.value,
      absenceProof: outcome.proof,
    };
  const nowTrue = outcome.kind === 'true';
  const triggered = nowTrue && !watch.wasTrue;
  return {
    status: triggered ? 'triggered' : 'ok',
    triggered,
    detail: nowTrue && watch.wasTrue ? `${outcome.detail} (already alerted; still monitoring)` : outcome.detail,
    value: outcome.value,
    wasTrue: nowTrue,
    baselineCurrency: outcome.currency ?? watch.baselineCurrency,
    // First trustworthy sample establishes the variant baseline.
    ...identityFields,
    absenceProof: outcome.proof,
  };
}

export function watchAlerts(prev: WatchRecipe, next: WatchRecipe, evaluation: WatchEvaluation): WatchNoticeKind[] {
  const kinds: WatchNoticeKind[] = [];
  if (evaluation.productChanged) kinds.push('product-changed');
  if (evaluation.triggered) kinds.push('triggered');
  if (evaluation.status === 'blocked') {
    if (prev.consecutiveBlocked === 0) kinds.push('blocked');
    if (next.state === 'paused' && next.pauseReason === 'blocked' && prev.state !== 'paused') kinds.push('blocked');
  }
  if (
    (evaluation.status === 'error' || evaluation.status === 'uncertain') &&
    next.consecutiveFailures === WATCH_FAILURE_ALERT_AFTER
  )
    kinds.push(evaluation.status);
  if ((next.state === 'expired' || next.state === 'exhausted') && prev.state !== next.state) kinds.push(next.state);
  return [...new Set(kinds)];
}

export function applyWatchRun(watch: WatchRecipe, evaluation: WatchEvaluation, now: number): WatchRecipe {
  const ok = evaluation.status === 'ok' || evaluation.status === 'triggered';
  const next: WatchRecipe = {
    ...watch,
    runs: watch.runs + 1,
    lastCheckedAt: now,
    lastStatus: evaluation.status,
    lastValue: evaluation.value ?? watch.lastValue,
    lastTriggeredAt: evaluation.triggered ? now : watch.lastTriggeredAt,
    consecutiveFailures: ok ? 0 : watch.consecutiveFailures + 1,
    consecutiveBlocked: evaluation.status === 'blocked' ? watch.consecutiveBlocked + 1 : 0,
    wasTrue: evaluation.wasTrue ?? watch.wasTrue,
    baselineHash: evaluation.baselineHash ?? watch.baselineHash,
    baselineList: evaluation.baselineList ?? watch.baselineList,
    baselineCurrency: evaluation.baselineCurrency ?? watch.baselineCurrency,
    variantFingerprint: evaluation.variantFingerprint ?? watch.variantFingerprint,
    baselineProduct: evaluation.baselineProduct ?? watch.baselineProduct,
    intendedProduct: evaluation.intendedProduct ?? watch.intendedProduct ?? evaluation.baselineProduct ?? watch.name,
    // Pending clears on an OK/triggered run (.30.9): a stale pending
    // product must not rebind a later resume.
    pendingProduct: evaluation.productChanged
      ? (evaluation.value ?? watch.pendingProduct)
      : ok
        ? undefined
        : watch.pendingProduct,
    absenceProof: evaluation.absenceProof?.length
      ? [...new Set([...(watch.absenceProof ?? []), ...evaluation.absenceProof])].slice(-16)
      : watch.absenceProof,
    history: [
      ...watch.history,
      { at: now, status: evaluation.status, detail: evaluation.detail, value: evaluation.value },
    ].slice(-WATCH_HISTORY_CAP),
  };
  if (now >= next.expiresAt) next.state = 'expired';
  else if (next.runs >= next.maxRuns) next.state = 'exhausted';
  else if (evaluation.productChanged) {
    next.state = 'paused';
    next.pauseReason = 'product-changed';
  } else if (evaluation.status === 'blocked' && next.consecutiveBlocked >= WATCH_BLOCKED_PAUSE_AFTER) {
    next.state = 'paused';
    next.pauseReason = 'blocked';
  } else {
    next.state = 'active';
    next.pauseReason = undefined;
  }
  next.nextRunAt = next.state === 'active' ? now + next.intervalMinutes * 60_000 : undefined;
  const alerts = watchAlerts(watch, next, evaluation);
  next.lastAlertKey = alerts.length ? alerts.join('+') : ok ? undefined : watch.lastAlertKey;
  return next;
}

export function watchStateAt(watch: WatchRecipe, now: number): WatchState {
  if (watch.state === 'expired' || watch.state === 'exhausted') return watch.state;
  if (now >= watch.expiresAt) return 'expired';
  if (watch.runs >= watch.maxRuns) return 'exhausted';
  return watch.state;
}

/**
 * Schedule outcome of an explicit watch update (.30.4 P1-04): a
 * schedule-only edit preserves the check budget (runs is untouched),
 * never runs a check now, and reconciles the final state — a watch
 * whose budget is spent is exhausted with no next run, never "active".
 */
export function watchUpdateSchedule(
  watch: Pick<WatchRecipe, 'runs' | 'state' | 'nextRunAt'>,
  next: { intervalMinutes: number; maxRuns: number; expiresAt: number },
  now: number,
): { state: WatchState; nextRunAt?: number; remaining: number } {
  const remaining = Math.max(0, next.maxRuns - watch.runs);
  const state: WatchState =
    now >= next.expiresAt
      ? 'expired'
      : watch.runs >= next.maxRuns
        ? 'exhausted'
        : watch.state === 'paused'
          ? 'paused'
          : 'active';
  const nextRunAt =
    state === 'active'
      ? Math.min(
          watch.nextRunAt && watch.nextRunAt > now ? watch.nextRunAt : Number.POSITIVE_INFINITY,
          now + next.intervalMinutes * 60_000,
        )
      : undefined;
  return { state, nextRunAt, remaining };
}

export function isWatchDue(watch: WatchRecipe, now: number): boolean {
  if (watchStateAt(watch, now) !== 'active') return false;
  if (watch.nextRunAt !== undefined) return now >= watch.nextRunAt;
  if (watch.lastCheckedAt === undefined) return true;
  return now - watch.lastCheckedAt >= watch.intervalMinutes * 60_000;
}

export function sanitizeWatches(raw: unknown): WatchRecipe[] {
  if (!Array.isArray(raw)) return [];
  const out: WatchRecipe[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, WATCH_MAX_COUNT)) {
    const w = item as Omit<Partial<WatchRecipe>, 'state'> & { state?: string };
    if (!w || typeof w.id !== 'string' || seen.has(w.id) || !w.condition) continue;
    const url = typeof w.source?.url === 'string' ? w.source.url : typeof w.url === 'string' ? w.url : '';
    if (!url) continue;
    const createdAt = Number(w.createdAt) || Date.now();
    const lifetimeDays = Math.min(30, Math.max(1, Math.ceil((Number(w.expiresAt) - createdAt) / 86_400_000) || 1));
    // Legacy price watches predate stored currency: adopt the observed
    // baseline currency; without one they stay (uncertain-clarify at
    // evaluation) rather than being silently dropped here.
    const legacyCondition = JSON.parse(JSON.stringify(w.condition)) as WatchCondition;
    const adoptCurrency = (c: WatchCondition) => {
      if (c.kind === 'price-below' && !normalizeCurrency(c.currency) && normalizeCurrency(w.baselineCurrency))
        c.currency = normalizeCurrency(w.baselineCurrency);
      c.conditions?.forEach(adoptCurrency);
    };
    adoptCurrency(legacyCondition);
    const valid = validateWatchInput(
      {
        name: String(w.name ?? ''),
        url,
        condition: legacyCondition,
        intervalMinutes: Number(w.intervalMinutes),
        lifetimeDays,
        maxRuns: Number(w.maxRuns),
        extract: w.extract,
        selector: w.selector,
        windowHours: w.windowHours,
      },
      true,
    );
    if (!valid.ok) continue;
    seen.add(w.id);
    const legacyTriggered = w.state === 'triggered';
    const state: WatchState = legacyTriggered
      ? 'active'
      : (['active', 'paused', 'expired', 'exhausted'] as const).includes(w.state as WatchState)
        ? (w.state as WatchState)
        : 'paused';
    const intervalMs = valid.input.intervalMinutes * 60_000;
    const lastCheckedAt = typeof w.lastCheckedAt === 'number' ? w.lastCheckedAt : undefined;
    const nextRunAt =
      state !== 'active'
        ? undefined
        : typeof w.nextRunAt === 'number'
          ? w.nextRunAt
          : lastCheckedAt !== undefined
            ? lastCheckedAt + intervalMs
            : createdAt + intervalMs;
    out.push({
      id: w.id,
      name: valid.input.name,
      source: { kind: 'page', url: valid.input.url, render: 'static' },
      url: valid.input.url,
      extract: valid.input.extract,
      selector: valid.input.selector,
      condition: valid.input.condition,
      intervalMinutes: valid.input.intervalMinutes,
      createdAt,
      expiresAt: Math.min(
        Number(w.expiresAt) || createdAt + lifetimeDays * 86_400_000,
        createdAt + WATCH_MAX_LIFETIME_MS,
      ),
      maxRuns: valid.input.maxRuns,
      runs: Math.max(0, Math.floor(Number(w.runs) || 0)),
      state,
      pauseReason:
        state === 'paused'
          ? w.pauseReason === 'blocked' || w.pauseReason === 'product-changed'
            ? w.pauseReason
            : 'user'
          : undefined,
      onTrigger: 'notify',
      windowHours: valid.input.windowHours,
      nextRunAt,
      schedulingError: typeof w.schedulingError === 'string' ? w.schedulingError.slice(0, 300) : undefined,
      lastCheckedAt,
      lastStatus: w.lastStatus,
      lastValue: typeof w.lastValue === 'string' ? w.lastValue : undefined,
      lastTriggeredAt: typeof w.lastTriggeredAt === 'number' ? w.lastTriggeredAt : undefined,
      consecutiveFailures: Math.max(0, Math.floor(Number(w.consecutiveFailures) || 0)),
      consecutiveBlocked: Math.max(0, Math.floor(Number(w.consecutiveBlocked) || 0)),
      lastAlertKey: typeof w.lastAlertKey === 'string' ? w.lastAlertKey : undefined,
      wasTrue: legacyTriggered ? true : typeof w.wasTrue === 'boolean' ? w.wasTrue : undefined,
      baselineHash: typeof w.baselineHash === 'string' ? w.baselineHash : undefined,
      baselineList: Array.isArray(w.baselineList)
        ? w.baselineList.filter((x): x is string => typeof x === 'string').slice(0, WATCH_BASELINE_LIST_CAP)
        : undefined,
      baselineCurrency: typeof w.baselineCurrency === 'string' ? w.baselineCurrency : undefined,
      variantFingerprint: typeof w.variantFingerprint === 'string' ? w.variantFingerprint.slice(0, 500) : undefined,
      baselineProduct: typeof w.baselineProduct === 'string' ? w.baselineProduct.slice(0, 160) : undefined,
      intendedProduct: typeof w.intendedProduct === 'string' ? w.intendedProduct.slice(0, 160) : undefined,
      pendingProduct: typeof w.pendingProduct === 'string' ? w.pendingProduct.slice(0, 160) : undefined,
      absenceProof: Array.isArray(w.absenceProof)
        ? w.absenceProof.filter((x): x is string => typeof x === 'string' && x.length <= 80).slice(0, 16)
        : undefined,
      history: Array.isArray(w.history)
        ? w.history
            .filter(
              (h): h is WatchHistoryEntry =>
                !!h && typeof h.at === 'number' && typeof h.status === 'string' && typeof h.detail === 'string',
            )
            .slice(-WATCH_HISTORY_CAP)
        : [],
    });
  }
  return out;
}

export function sanitizeWatchNotices(raw: unknown): WatchNotice[] {
  if (!Array.isArray(raw)) return [];
  const kinds: readonly string[] = [
    'triggered',
    'blocked',
    'error',
    'uncertain',
    'expired',
    'exhausted',
    'product-changed',
  ];
  return raw
    .filter(
      (n): n is WatchNotice =>
        !!n &&
        typeof n.id === 'string' &&
        typeof n.watchId === 'string' &&
        typeof n.detail === 'string' &&
        typeof n.at === 'number' &&
        kinds.includes(n.kind),
    )
    .map(n => ({
      id: n.id,
      watchId: n.watchId,
      watchName: String(n.watchName ?? 'Watch').slice(0, 80),
      kind: n.kind,
      title: String(n.title ?? 'LumaTrail watch').slice(0, 120),
      detail: n.detail.slice(0, 500),
      url: typeof n.url === 'string' ? n.url : undefined,
      at: n.at,
      read: n.read === true,
    }))
    .slice(-WATCH_NOTICE_CAP);
}

// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// Verification debt: the agent must not claim success for an action whose outcome it has not seen. An action's result
// normally shows the page after it (observe: 'diff'), so debt arises only when the result does not show what the action
// did, and only evidence about the tab afterwards clears it.
import type { Result } from '@src/browser-control';
import type { DebtItem, OutcomeReceiptRecord, UnresolvedOutcomeRecord } from '@src/store/types';
import { PAGE_ACTIONS } from './tools';

export interface DebtEntry extends DebtItem {
  /** The tab's revision when the action's result was read; a later page state must be newer. */
  rev: number;
}

/** Whether a page action's result leaves its outcome unseen. */
export function createsDebt(tool: string, result: Result | undefined): boolean {
  if (!PAGE_ACTIONS.has(tool) || !result) return false;
  if (!result.ok) return result.error?.delivered === true || result.error?.delivered === 'unknown';
  const r = result.receipt;
  if (r?.dispatched === 'unknown') return true;
  if (result.pageError || result.pending?.length) return true;
  if (
    r &&
    (r.effect.verdict === 'none' || r.effect.verdict === 'unattributable') &&
    r.postcondition?.status !== 'met'
  ) {
    return true;
  }
  if (r?.postcondition?.status === 'unmet') return true;
  return false;
}

/** A label for the refusal and the final answer: "click button «Submit» on tab 12". */
export function debtLabel(tool: string, result: Result | undefined, tabId: number): string {
  const target = result?.receipt?.target ?? (result?.error ? result.error.code : '');
  return `${tool}${target ? ` ${target}` : ''} on tab ${tabId}`;
}

/** Whether a later result on the tab is evidence of its state after the action. */
export function clearsDebt(tool: string, result: Result, item: DebtEntry): boolean {
  if (!result.ok || result.pageError) return false;
  const page = result.page;
  if (['snapshot', 'find', 'read', 'screenshot'].includes(tool)) {
    // A read of the same tab that succeeds takes a new capture after any dispatched action.
    return (page?.tabId ?? item.tabId) === item.tabId;
  }
  if (tool === 'wait') {
    const met = (result.data as { met?: string } | undefined)?.met;
    if (met && met !== 'time') return (page?.tabId ?? item.tabId) === item.tabId;
  }
  if (
    page &&
    page.tabId === item.tabId &&
    (page.changed === 'diff' || page.changed === 'full') &&
    page.rev > item.rev
  ) {
    return true;
  }
  return result.receipt?.postcondition?.status === 'met' && page?.tabId === item.tabId;
}

/** The refusal of done(success) while debt is left. */
export function refusal(open: DebtEntry[]): string {
  return `refused: you have not seen the result of ${open.length === 1 ? 'this action' : 'these actions'}: ${open
    .map(d => d.label)
    .join(
      '; ',
    )}. Observe the page (snapshot, find or read) to verify, then call done again, or call done with "partial".`;
}

/** The lines the final answer adds for actions that can never be verified. */
export function unverifiedLines(items: DebtEntry[]): string[] {
  return items.filter(d => d.state === 'unverifiable').map(d => `${d.label}: not verified, the tab closed.`);
}

/** Agent/state tools whose failure leaves the requested action outstanding (.28 B). */
export const OUTCOME_TOOLS = new Set([
  'watch',
  'save_file',
  'create_brief',
  'save_pdf',
  'propose_memory',
  'vault_login',
  'vault_logout',
  'calendar_freebusy',
  'gmail_search',
  'drive_search',
  'drive_read',
  'github_repo',
]);

export type UnresolvedOutcome = UnresolvedOutcomeRecord;
export type OutcomeReceipt = OutcomeReceiptRecord;

/**
 * Operation identity (.30 P0-2, Codex .28): tool + verb + canonical
 * subject/parameters. The .28 bug cleared a canceled `watch.create`
 * when `watch.list` succeeded because clearing keyed on the tool name
 * alone. A read, a different target, or a model success claim must
 * never clear a canceled create; only a success with the same binding
 * (a genuine retry of the same operation) produces a receipt that does.
 */
/** Stable rendering of a JSON-ish value: object key order never changes identity. */
export function stableValue(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableValue).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.entries(v as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, x]) => `${k}:${stableValue(x)}`)
      .join(',')}}`;
  return String(v ?? '');
}

/**
 * Content identity for a saved file (.30.1 P1-2): length plus a 64-bit
 * FNV-1a hash of the exact payload. The same filename with different
 * content is a different operation and can never clear or satisfy the
 * first one. Synchronous and dependency-free; this is identity binding,
 * not a security digest.
 */
export function contentIdentity(payload: string): string {
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (let i = 0; i < payload.length; i++) {
    lo ^= payload.charCodeAt(i) & 0xff;
    // FNV prime 0x100000001b3, split into 32-bit halves.
    const carry = Math.floor(((lo >>> 0) * 0x1b3) / 0x100000000);
    hi = (Math.imul(hi, 0x1b3) + Math.imul(lo, 0x100) + carry) | 0;
    lo = Math.imul(lo, 0x1b3);
    const hiByte = (payload.charCodeAt(i) >> 8) & 0xff;
    if (hiByte) {
      lo ^= hiByte;
      const carry2 = Math.floor(((lo >>> 0) * 0x1b3) / 0x100000000);
      hi = (Math.imul(hi, 0x1b3) + Math.imul(lo, 0x100) + carry2) | 0;
      lo = Math.imul(lo, 0x1b3);
    }
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return `${payload.length}:${hex(hi)}${hex(lo)}`;
}

/** Receipt subject fields are pipe-joined; a field containing '|' (a watch
 *  name like "Phone | Red", or crafted "x||||700") must never shift the
 *  threshold/currency/interval positions receiptProves parses (.30.2 eval). */
export const encField = (v: string): string => v.replace(/%/g, '%25').replace(/\|/g, '%7C');
export const decField = (v: string): string => v.replace(/%7C/gi, '|').replace(/%25/g, '%');
export const subjectFields = (subject: string): string[] => subject.split('|').map(decField);

export function operationOf(tool: string, input: unknown): { verb?: string; subject: string } {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/\s+/g, ' ') : '');
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
  // A watch URL's query is part of its identity (.30.1 P1-2): ?variant=256
  // and ?variant=128 are different watches. Parameters are sorted so the
  // same query in a different order is still the same operation.
  const watchUrl = (raw: unknown): string => {
    const url = typeof raw === 'string' ? raw.trim() : '';
    try {
      const u = new URL(url);
      const query = [...u.searchParams.entries()]
        .sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv))
        .map(([k, v]) => `${k}=${v}`)
        .join('&');
      return `${u.origin}${u.pathname}${query ? `?${query}` : ''}`;
    } catch {
      return url;
    }
  };
  if (tool === 'watch') {
    const verb = str(args.action) || 'unknown';
    if (verb === 'create' || verb === 'update') {
      // Every material parameter binds (.30.1 P1-2): a receipt for another
      // lifetime, run cap, interval, selector or condition set is a
      // different operation and clears nothing.
      return {
        verb,
        subject: [
          verb === 'update' ? str(args.idOrName) : '',
          watchUrl(args.url),
          str(args.name),
          str(args.extract),
          str(args.selector),
          str(args.conditionKind),
          num(args.threshold),
          str(args.currency).toUpperCase(),
          str(args.text),
          num(args.count),
          num(args.intervalMinutes),
          num(args.lifetimeDays),
          num(args.maxRuns),
          num(args.windowHours),
          Array.isArray(args.conditions) ? stableValue(args.conditions) : '',
        ]
          .map(encField)
          .join('|'),
      };
    }
    // delete/pause/resume/check bind to the verb plus the named target
    // only: deleting a watch is never evidence about an account.
    return { verb, subject: str(args.idOrName) };
  }
  switch (tool) {
    case 'save_file':
      return {
        subject: `${encField(str(args.filename))}|${str(args.mimeType)}|${contentIdentity(typeof args.content === 'string' ? args.content : '')}`,
      };
    case 'save_pdf':
      return {
        subject: `${encField(str(args.filename))}|${contentIdentity(`${str(args.title)}\n${typeof args.content === 'string' ? args.content : ''}`)}`,
      };
    case 'create_brief':
      return {
        subject: `${encField(str(args.filename))}|${contentIdentity(stableValue({ title: args.title, sections: args.sections, sources: args.sources }))}`,
      };
    case 'propose_memory':
      return { subject: str(args.fact) };
    case 'vault_login':
    case 'vault_logout':
      return { subject: num(args.tabId) };
    case 'gmail_search':
    case 'drive_search':
      return { subject: str(args.query) };
    case 'drive_read':
      return { subject: str(args.fileId) };
    case 'github_repo':
      return { subject: `${str(args.owner)}/${str(args.repo)}` };
    case 'calendar_freebusy':
      return { subject: `${str(args.start)}|${str(args.end)}` };
    default: {
      // Unavailable/unknown tools: bind to a stable rendering of the args.
      const stable = (v: unknown): string =>
        Array.isArray(v)
          ? `[${v.map(stable).join(',')}]`
          : v && typeof v === 'object'
            ? `{${Object.entries(v as Record<string, unknown>)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([k, x]) => `${k}:${stable(x)}`)
                .join(',')}}`
            : String(v ?? '');
      return { subject: stable(args).slice(0, 300) };
    }
  }
}

const sameOperation = (
  a: { tool: string; verb?: string; subject: string },
  b: { tool: string; verb?: string; subject: string },
): boolean => a.tool === b.tool && (a.verb ?? '') === (b.verb ?? '') && a.subject === b.subject;

export const operationLabel = (o: { tool: string; verb?: string }): string => (o.verb ? `${o.tool}.${o.verb}` : o.tool);

/** Classify a failed outcome-tool call; null when it does not block success. */
export function unresolvedFrom(
  tool: string,
  isError: boolean,
  text: string,
  input?: unknown,
): UnresolvedOutcome | null {
  const unavailable = /is not available/.test(text);
  if (!isError) return null;
  if (!OUTCOME_TOOLS.has(tool) && !unavailable) return null;
  const state = unavailable
    ? 'unavailable'
    : /declined|cancel|USER_DECLINED/i.test(text)
      ? 'canceled'
      : /refused|blocked|not approved|permission/i.test(text)
        ? 'blocked'
        : 'failed';
  return { tool, ...operationOf(tool, input), state, evidence: text.replace(/\s+/g, ' ').slice(0, 240) };
}

/**
 * Apply one tool outcome to the unresolved list (.30 P0-2). Failure adds
 * or replaces the entry for that exact operation; success clears only
 * the entry with the same tool+verb+subject and yields a durable
 * receipt. A watch create that saved but could not schedule is NOT a
 * success receipt even if the tool text says "created" — run-manager
 * reports it as an error, and the marker is honoured here too.
 */
export function applyOutcome(
  unresolved: readonly UnresolvedOutcome[],
  tool: string,
  input: unknown,
  isError: boolean,
  text: string,
  now: Date = new Date(),
): { unresolved: UnresolvedOutcome[]; receipt?: OutcomeReceipt } {
  const schedulingFailed = tool === 'watch' && /scheduling failed/i.test(text);
  const failure = unresolvedFrom(tool, isError || schedulingFailed, text, input);
  if (failure) return { unresolved: [...unresolved.filter(u => !sameOperation(u, failure)), failure] };
  if (isError || !OUTCOME_TOOLS.has(tool)) return { unresolved: [...unresolved] };
  const op = { tool, ...operationOf(tool, input) };
  // A read verb never satisfies a mutating verb: sameOperation already
  // requires verb equality, so watch.list cannot clear watch.create.
  const receipt: OutcomeReceipt = {
    ...op,
    evidence: text.replace(/\s+/g, ' ').slice(0, 240),
    at: now.toISOString(),
    // One proof, one obligation, once (.30.2 eval): a receipt restored
    // from an earlier run must never satisfy a later identical request.
    id: `rcpt-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  };
  return { unresolved: unresolved.filter(u => !sameOperation(u, op)), receipt };
}

export function unresolvedRefusal(items: UnresolvedOutcome[]): string {
  return (
    `refused: done(success) is not allowed while a requested action is unresolved: ` +
    items.map(i => `${operationLabel(i)} ${i.state} (${i.evidence})`).join('; ') +
    `. Retry it safely and verify the persisted result, ask the user, or call done with "partial" naming what did not happen.`
  );
}

export function unresolvedLines(items: UnresolvedOutcome[]): string[] {
  return items.map(
    i =>
      `${operationLabel(i)}: ${i.state} — ${i.evidence} Safe retry: ask me to retry; nothing was claimed as done for this step.`,
  );
}

/**
 * The deterministic final answer when requested operations are
 * unresolved (.30 P0-2): model success prose ("Your watch is active")
 * is replaced, never shown beside a partial outcome.
 */
export function incompleteSummary(items: UnresolvedOutcome[], receipts: readonly OutcomeReceipt[] = []): string {
  const lines = [
    'Incomplete. A requested action was not confirmed, so this is not a success.',
    ...unresolvedLines(items).map(l => `- ${l}`),
  ];
  if (receipts.length) lines.push(...receiptLines(receipts).map(l => `- ${l}`));
  return lines.join('\n');
}

/** Receipt lines for the transcript/final answer: what verifiably happened. */
export function receiptLines(receipts: readonly OutcomeReceipt[]): string[] {
  return receipts.map(r => `Receipt ${operationLabel(r)}: ${r.evidence}`);
}

/**
 * Requested-effect obligations (.30.1 P0-1): success is decided by what
 * the user asked for, never by how the model phrases its answer. The
 * latest user request is read once, before dispatch, for effects that
 * only a receipt can prove — a watch/alert, a saved file/PDF/brief, a
 * deletion, a send/submit, a remembered fact. Each such effect is an
 * obligation: done(success) and a plain-text ending are impossible
 * until a matching receipt exists, whatever language or paraphrase the
 * model answers in ("Your price alert is now live", "Done.", a Spanish
 * claim, a future promise). Informational requests (how-to, what-is,
 * explain) and negated requests ("do not create an alert") create no
 * obligation, so an explanation can still succeed.
 */
export type EffectKind =
  | 'watch'
  | 'file'
  | 'memory'
  | 'delete'
  | 'send'
  | 'order'
  | 'booking'
  | 'calendar'
  | 'pay'
  | 'transfer'
  | 'unsubscribe'
  | 'password';

export interface RequestedEffect {
  kind: EffectKind;
  /** Obligation instance id + creation time (.30.2 eval): only proof
   *  minted at/after `since` and not already consumed can prove it. */
  id?: string;
  since?: string;
  /** Delete target class ('account', 'watch', 'memory', …); a receipt for another target never satisfies it. */
  target?: string;
  /** Named file format ('pdf', 'csv', …) the receipt's filename must carry. */
  format?: string;
  /** Filename the user named; the receipt must name the same file. */
  filename?: string;
  /** Watch threshold the user stated; the receipt subject must carry it. */
  threshold?: string;
  /** URL the user named for a watch; the receipt subject must carry its host/path. */
  url?: string;
  /** Distinctive words of a fact to remember; the stored fact must share one. */
  tokens?: string[];
  /** Send recipient the user named; contradictory recipient evidence never counts. */
  recipient?: string;
  /** Watch schedule the user stated; receipt fields must match exactly. */
  intervalMinutes?: number;
  maxRuns?: number;
  lifetimeDays?: number;
  currency?: string;
  /** Product/variant words for a watch/order/booking; proof must name them. */
  product?: string[];
  /** Order/booking reference the user named (e.g. order 1234). */
  reference?: string;
}

/**
 * Page-mutation evidence for sends/deletes (.30.1 P1-2): recorded by the
 * loop only when an action was dispatched AND the page demonstrably
 * reacted (effect changed, postcondition met, or navigation). A gate
 * category alone ('submit') is never evidence.
 */
export interface PageEvidence {
  tool: string;
  target: string;
  evidence: string;
  id?: string;
  at?: string;
  consumed?: boolean;
}

const DELETE_TARGETS: Array<[RegExp, string]> = [
  [/\b(?:account|profile)\b/, 'account'],
  [/\b(?:watch|alert|reminder|monitoring)\b/, 'watch'],
  [/\b(?:memory|memories|fact|facts)\b/, 'memory'],
  [/\bhistory\b/, 'history'],
  [/\b(?:file|document|report|pdf|brief)\b/, 'file'],
  [/\b(?:message|email|post|comment)\b/, 'message'],
  [/\bsubscription\b/, 'subscription'],
  [/\b(?:order|booking|reservation)\b/, 'order'],
];

const STOPWORDS = new Set([
  'that',
  'this',
  'with',
  'from',
  'have',
  'will',
  'your',
  'yours',
  'mine',
  'remember',
  'please',
  'about',
  'there',
  'their',
  'them',
  'then',
  'than',
  'when',
  'what',
  'just',
  'also',
  'into',
  'over',
  'under',
]);

function distinctiveTokens(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9áéíóúñü\s]/gi, ' ')
        .split(/\s+/)
        .filter(w => (w.length >= 4 || /^\d+$/.test(w)) && !STOPWORDS.has(w)),
    ),
  ].slice(0, 12);
}

/** A clause that asks how/what/why, or asks for an explanation, requests no effect. */
function informationalClause(clause: string): boolean {
  const c = clause.trim().toLowerCase();
  if (/^(?:how|what|why|when|where|which|who|whose)\b/.test(c) && !/\b(?:tell|alert|notify|remind) me when\b/.test(c))
    return true;
  if (/\b(?:explain|describe|how to|how do|how does|what is|what happens|meaning of|difference between)\b/.test(c))
    return true;
  if (/^(?:do|does|did|is|are|can|could|would) you (?:remember|know|see|have)\b/.test(c)) return true;
  if (/^(?:kaise|kya|kyun|kab|kahan)\b/.test(c) || /^(?:कैसे|क्या|क्यों|कब|कहाँ)/.test(c)) return true;
  return false;
}

/** Negation scoping: a negator before the effect keyword negates that clause only. */
function negatedBefore(clause: string, keyword: RegExp): boolean {
  const at = clause.search(keyword);
  const head = at >= 0 ? clause.slice(0, at) : clause;
  return (
    /\b(?:don't|do not|doesn't|never|not|no|n't|without|avoid|skip|mat|nahi|nahin)\b/i.test(head) ||
    /^\s*no\b/i.test(clause) ||
    /(?:मत|नहीं|नही)\s*$/.test(head.trim()) ||
    /\bmat\s+(?:karo|karna|bhejo|lagao)\b/i.test(clause)
  );
}

function clausesOf(request: string): string[] {
  return request
    .split(
      // A dot inside a URL/filename/decimal is not a sentence break.
      /\.(?=\s|$)|[;\n]+|,\s+|\s+\bbut\b\s+|\s+\band\s+(?=(?:watch|alert|notify|monitor|track|save|download|export|send|submit|delete|remove|remember|create|make|give|post|apply)\b)/i,
    )
    .map(c => c.trim())
    .filter(Boolean);
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  twelve: 12,
  twenty: 20,
};
const numWord = (v: string): number => WORD_NUMBERS[v.toLowerCase()] ?? Number(v.replace(/,/g, ''));
const CURRENCY_OF = (raw: string): string | undefined =>
  /₹|rs\.?|inr/i.test(raw)
    ? 'INR'
    : /\$|usd/i.test(raw)
      ? 'USD'
      : /€|eur/i.test(raw)
        ? 'EUR'
        : /£|gbp/i.test(raw)
          ? 'GBP'
          : undefined;

/** Schedule/threshold parameters stated in one clause (.30.2). Price and
 *  run-count are different fields: "at most 3 checks" is maxRuns, never a
 *  price threshold; "every 60 minutes" is an interval, never a threshold. */
function clauseParams(clause: string): Partial<RequestedEffect> {
  const out: Partial<RequestedEffect> = {};
  const threshold =
    /\b(?:below|under|less than|at or below|drops? to|<=?)\s*(₹|rs\.?|inr|\$|usd|€|eur|£|gbp)?\s*([\d][\d,]*(?:\.\d+)?)/i.exec(
      clause,
    ) ?? /\b(?:at most|max(?:imum)?)\s*(₹|rs\.?|inr|\$|usd|€|eur|£|gbp)\s*([\d][\d,]*(?:\.\d+)?)/i.exec(clause);
  if (threshold) {
    out.threshold = threshold[2].replace(/,/g, '');
    out.currency = threshold[1] ? CURRENCY_OF(threshold[1]) : undefined;
  }
  const interval =
    /\bevery\s+(\d+|one|two|three|four|five|six|twelve|twenty[-\s]?four)\s*(min(?:ute)?s?|hours?|hrs?|days?)\b/i.exec(
      clause,
    );
  if (interval) {
    const n = numWord(interval[1].replace(/[-\s]/g, ''));
    out.intervalMinutes = /day/i.test(interval[2]) ? n * 1440 : /hour|hr/i.test(interval[2]) ? n * 60 : n;
  } else if (/\bhourly\b/i.test(clause)) out.intervalMinutes = 60;
  else if (/\bdaily\b/i.test(clause)) out.intervalMinutes = 1440;
  const maxRuns = /\b(?:at most|max(?:imum)?|up to|no more than)\s+(\d+)\s*(?:checks?|runs?|times)\b/i.exec(clause);
  if (maxRuns) out.maxRuns = Number(maxRuns[1]);
  const lifetime = /\bfor\s+(\d+|one|two|three|seven|fourteen|thirty)\s*(days?|weeks?)\b/i.exec(clause);
  if (lifetime) out.lifetimeDays = numWord(lifetime[1]) * (/week/i.test(lifetime[2]) ? 7 : 1);
  const url = /https?:\/\/[^\s)]+/i.exec(clause)?.[0]?.replace(/[.,]$/, '');
  if (url) out.url = url;
  return out;
}

const GENERIC_PRODUCT = new Set([
  'price',
  'prices',
  'page',
  'item',
  'items',
  'product',
  'products',
  'this',
  'that',
  'watch',
  'alert',
  'monitor',
  'track',
  'keep',
  'tabs',
  'eye',
  'ping',
  'notify',
  'remind',
  'when',
  'cheaper',
  'cheap',
  'drop',
  'drops',
  'below',
  'under',
  'every',
  'hourly',
  'daily',
  'minute',
  'minutes',
  'hour',
  'hours',
  'day',
  'days',
  'check',
  'checks',
  'create',
  'set',
  'start',
  'please',
  'would',
  'mind',
  'keeping',
  'pinging',
  'tell',
  'know',
  'change',
  'changes',
  'stock',
  'available',
  'back',
  'with',
  'from',
  'have',
  'will',
  'your',
  'mine',
  'that',
  'then',
  'than',
  'into',
]);
function productTokens(clause: string): string[] {
  const quoted = /[“"]([^”"]{3,80})[”"]/.exec(clause)?.[1];
  const ofPhrase =
    /\b(?:price of|watch(?:ing)?|monitor(?:ing)?|track(?:ing)?|tabs on|eye on)\s+(?:the\s+|a\s+|an\s+)?([^,.;]+)/i.exec(
      clause,
    )?.[1];
  // Product phrase ends where schedule/threshold language begins:
  // "watch this price below INR 700 every 15 min" names no product.
  const source = (quoted ?? ofPhrase ?? '').split(/\b(?:below|under|every|hourly|daily|for \d|max|at most)\b/i)[0];
  return distinctiveTokens(source.replace(/https?:\/\/\S+/g, ' '))
    .filter(t => !GENERIC_PRODUCT.has(t) && !/^\d+$/.test(t))
    .slice(0, 6);
}

/**
 * The requested effects in a user request (.30.2 structured obligations):
 * empty for informational, draft-only or negated requests. Each clause
 * carries its own parameters; two requested items are two obligations.
 */
export function requestedEffects(request: string): RequestedEffect[] {
  const text = (request ?? '').trim();
  if (!text) return [];
  const out: RequestedEffect[] = [];
  const add = (e: RequestedEffect) => {
    const key = JSON.stringify(e);
    if (!out.some(x => JSON.stringify(x) === key)) out.push(e);
  };
  const clauses = clausesOf(text);
  const allParams = clauses.map(c => clauseParams(c));

  clauses.forEach((rawClause, clauseIndex) => {
    const clause = rawClause.toLowerCase();
    const params = allParams[clauseIndex];
    if (informationalClause(clause)) return;
    // Draft-only: writing a draft is the deliverable, sending is not.
    const draftOnly =
      /\b(?:draft|compose|write)\b/.test(clause) &&
      !/\b(?:send|submit|post|email)\b/.test(clause.replace(/\bdo not send\b|\bdon't send\b/g, ''));
    const filename = /\b([\w][\w-]*\.(?:pdf|csv|md|json|txt|html))\b/i.exec(rawClause)?.[1]?.toLowerCase();
    const format =
      filename?.split('.').pop() ??
      /\b(?:as|in|to|a|an|the)\s+(pdf|csv|markdown|json|html)\b/.exec(clause)?.[1]?.replace('markdown', 'md') ??
      (/\bpdf\b/.test(clause) ? 'pdf' : undefined);

    // Cancel/delete first: "cancel my order 1234" is a cancellation
    // obligation, not an order; "stop monitoring" is a watch deletion.
    const cancelOrder = /\b(?:cancel|refund)\b[^,]{0,30}\b(?:order|booking|reservation|ticket)s?\b/.exec(clause);
    if (cancelOrder && !negatedBefore(clause, /\b(?:cancel|refund)\b/)) {
      const reference = /\b(?:order|booking|reservation|ticket)\s*(?:#|no\.?|number)?\s*([a-z0-9-]{3,})\b/i.exec(
        clause,
      )?.[1];
      add({
        kind: 'delete',
        target: 'order',
        ...(reference && /\d/.test(reference) ? { reference } : {}),
        tokens: productTokens(clause),
      });
      return;
    }
    const stopWatch =
      /\b(?:stop|cancel|end|turn off|disable)\b[^,]{0,30}\b(?:watch|alert|monitoring|reminder|subscription)\b/.exec(
        clause,
      );
    const deleteVerb =
      /\b(delete|remove|erase|wipe|clear|forget|elimina|borra|quita)\b/.exec(clause) ??
      /(?:delete|hata|mita)\s+(?:kar\s+do|karo|do)\b/.exec(clause) ??
      /(?:डिलीट|हटा|मिटा)\s*(?:करो|कर दो|दो)/.exec(clause);
    if (stopWatch && !negatedBefore(clause, /\b(?:stop|cancel|end)\b/)) {
      const target = DELETE_TARGETS.find(([re]) => re.test(stopWatch[0]))?.[1] ?? 'watch';
      add({ kind: 'delete', target, tokens: productTokens(clause) });
      return;
    }
    if (deleteVerb && !/^\s*forget it\b/.test(clause)) {
      const rest = clause.slice(deleteVerb.index);
      const target = DELETE_TARGETS.find(([re]) => re.test(rest))?.[1];
      const hasObject = target || /\b(?:it|this|that|them|my|the|all|everything)\b/.test(rest);
      if (
        hasObject &&
        !negatedBefore(clause, /\b(?:delete|remove|erase|wipe|clear|forget|elimina|borra|quita|hata|mita)\b|डिलीट|हटा/)
      ) {
        const named = distinctiveTokens(
          rest
            .replace(
              /^(?:delete|remove|erase|wipe|clear|forget|elimina|borra|quita)\s+(?:my|the|this|that|all)?\s*/,
              '',
            )
            .replace(
              /\b(?:watch|alert|reminder|account|profile|memory|memories|fact|facts|history|file|document|report|message|email|subscription|order|booking|for|of)\b/g,
              ' ',
            ),
        ).slice(0, 3);
        add({ kind: 'delete', target: target ?? 'other', ...(named.length ? { tokens: named } : {}) });
        return;
      }
    }

    // Pay / transfer / unsubscribe / password (.30.2 eval): these were
    // invisible to obligations, so "Paid." / "Password changed." with no
    // action ended success. Only a page confirmation proves them; a
    // payment step handed to the user stays unconfirmed until seen.
    const amount = /(?:₹|rs\.?|inr|\$|usd|€|£)\s*([\d][\d,]*(?:\.\d+)?)/i.exec(clause)?.[1]?.replace(/,/g, '');
    const moneyTokens = [...(amount ? [amount] : []), ...distinctiveTokens(clause).slice(0, 4)];
    let moneyEffect = false;
    if (
      (/\bunsubscribe\b/.test(clause) ||
        /\b(?:subscription|membership)\s+(?:band|khatam)\s+(?:kar\s+do|karo)\b/.test(clause) ||
        /(?:सदस्यता|सब्सक्रिप्शन)\s*(?:बंद|रद्द)\s*(?:करो|कर दो)/.test(clause)) &&
      !negatedBefore(clause, /\bunsubscribe\b|subscription|सदस्यता/)
    ) {
      add({
        kind: 'unsubscribe',
        tokens: distinctiveTokens(clause)
          .filter(t => t !== 'unsubscribe')
          .slice(0, 4),
      });
    }
    if (
      (/\b(?:change|reset|update)\b[^,]{0,30}\bpassword\b/.test(clause) ||
        /\bpassword\s+(?:change|reset|badlo|badal\s+do)\b/.test(clause) ||
        /\bforgot\b[^,]{0,30}\bpassword\b[^,]{0,30}\breset\b/.test(clause) ||
        /(?:पासवर्ड)\s*(?:बदलो|बदल दो|रीसेट)/.test(clause)) &&
      !negatedBefore(clause, /\b(?:change|reset|update|password|forgot)\b|पासवर्ड/)
    ) {
      add({ kind: 'password' });
    }
    if (
      (/\b(?:transfer|wire)\b[^,]{0,50}\b(?:money|₹|rs\.?|inr|\$|usd|to|amount)\b/.test(clause) ||
        /\bsend\b[^,]{0,30}\b(?:money|₹|rs\.?|inr|\$)\b/.test(clause) ||
        /\b(?:paisa|paise|money)\s+(?:bhej\s+do|bhejo|transfer\s+karo)\b/.test(clause) ||
        /(?:पैसे|पैसा)\s*(?:भेजो|भेज दो|ट्रांसफर)/.test(clause)) &&
      !/\b(?:transfer status|money transfer status)\b/.test(clause) &&
      !negatedBefore(clause, /\b(?:transfer|wire|send|paisa|paise)\b|पैसे/)
    ) {
      add({ kind: 'transfer', tokens: moneyTokens });
      moneyEffect = true;
    } else if (
      (/\bpay\b(?!\s+attention\b)/.test(clause) ||
        /\bmake\s+(?:a\s+)?payment\b/.test(clause) ||
        /\bpayment\s+(?:kar\s+do|karo)\b/.test(clause) ||
        /\bbill\s+(?:bhar\s+do|pay\s+karo)\b/.test(clause) ||
        /(?:भुगतान|पेमेंट)\s*(?:करो|कर दो)/.test(clause)) &&
      !/\b(?:paid leave|pay attention|pay slip|payslip)\b/.test(clause) &&
      !negatedBefore(clause, /\b(?:pay|make|payment|bill)\b|भुगतान/)
    ) {
      add({ kind: 'pay', tokens: moneyTokens });
      moneyEffect = true;
    }

    // Order / purchase: only a merchant confirmation can prove it.
    if (
      (/\b(?:order|buy|purchase|checkout)\b/.test(clause) ||
        /\border\s+(?:kar\s+do|karo)\b/.test(clause) ||
        /(?:ऑर्डर|आर्डर)\s*(?:करो|कर दो)/.test(clause)) &&
      !/\b(?:order status|track(?:ing)? (?:my |the )?order|where is my order)\b/.test(clause) &&
      !negatedBefore(clause, /\b(?:order|buy|purchase|checkout)\b/)
    ) {
      add({ kind: 'order', product: productTokens(clause.replace(/\b(?:order|buy|purchase)\b/, 'watch')) });
    }
    // Booking / reservation.
    if (
      /\b(?:book|reserve)\b[^,]{0,40}\b(?:seats?|tickets?|table|room|flight|hotel|show|train|bus|movie)\b/.test(
        clause,
      ) ||
      /\bmake a reservation\b/.test(clause) ||
      /\bbook\s+(?:kar\s+do|karo)\b/.test(clause) ||
      /(?:बुक)\s*(?:करो|कर दो)/.test(clause)
    ) {
      if (!negatedBefore(clause, /\b(?:book|reserve|make)\b/))
        add({
          kind: 'booking',
          product: distinctiveTokens(clause)
            .filter(t => !['book', 'reserve', 'reservation', 'make', 'with', 'from'].includes(t))
            .slice(0, 6),
        });
    }
    // Calendar event (not a price watch, not free/busy lookup).
    if (
      /\b(?:add|create|schedule|put|book)\b[^,]{0,40}\b(?:appointment|event|meeting|calendar|slot)\b/.test(clause) ||
      /\badd\b[^,]{0,30}\bto (?:my |the )?calendar\b/.test(clause)
    ) {
      if (!negatedBefore(clause, /\b(?:add|create|schedule|put|book)\b/))
        add({
          kind: 'calendar',
          tokens: distinctiveTokens(clause)
            .filter(
              t =>
                !['add', 'create', 'schedule', 'appointment', 'event', 'meeting', 'calendar', 'next', 'with'].includes(
                  t,
                ),
            )
            .slice(0, 6),
        });
    }

    // Watch / alert / monitor, including polite forms ("would you mind
    // keeping tabs on this item and pinging me when it is cheaper?").
    const watchNounOnly =
      /\b(?:find|buy|order|purchase|checkout|compare|show|search|shop for)\b[^,]{0,30}\b(?:watch|monitor)\b/.test(
        clause,
      ) && !/\b(?:alert|notify|remind|track)\b/.test(clause);
    const watchingMedia = /\bwatch\b[^,]{0,20}\b(?:video|trailer|movie|film|clip|stream|episode|show)\b/.test(clause);
    const watchAsked =
      // Checking/listing an existing watch is not creating one.
      !/^\s*(?:please\s+)?(?:check|show|list|status of)\b[^,]{0,30}\bwatch\b/.test(clause) &&
      !watchNounOnly &&
      !watchingMedia &&
      !/\bwatch out\b/.test(clause) &&
      (/\b(?:set up|create|start|add|enable|make)\b[^,]{0,30}\b(?:watch|alert|reminder|monitoring)\b/.test(clause) ||
        /\b(?:watch|monitor|track|vigila|monitorea)\b/.test(clause) ||
        /\b(?:alert|notify|remind|ping|avísame|avisame)\s+me\b/.test(clause) ||
        /\bkeep(?:ing)? (?:an eye|tabs) on\b/.test(clause) ||
        /\b(?:let me know|tell me)\s+(?:when|if)\b/.test(clause) ||
        /\b(?:want|need|set|create)\b[^,]{0,20}\bprice alert\b/.test(clause) ||
        /\bprice alert\b/.test(clause) ||
        /\balerta de precio\b/.test(clause) ||
        /\bremind me\b/.test(clause) ||
        /\b(?:alert|price alert)\s+(?:lagao|laga\s+do|set\s+karo)\b/.test(clause) ||
        /\b(?:mujhe\s+)?batao\s+jab\b/.test(clause) ||
        /\bprice\s+kam\s+ho\s+to\s+batao\b/.test(clause) ||
        /(?:अलर्ट\s*(?:लगाओ|लगा दो)|कीमत\s*कम\s*हो\s*तो\s*बताओ|निगरानी\s*करो)/.test(clause));
    if (
      watchAsked &&
      !negatedBefore(
        clause,
        /\b(?:watch|monitor|track|alert|notify|remind|ping|keep|let|tell|set|create|start|add|enable|make|want|need)\b/,
      )
    ) {
      add({ kind: 'watch', ...params, product: productTokens(rawClause) });
    }

    // Save a file / PDF / brief, including a named file ("Save notes.txt").
    const fileAsked =
      !/\bsave\s+(?:money|time|energy|a seat|the date)\b/.test(clause) &&
      (/\b(?:save|download|export|generate|create|make|write|produce|prepare|guarda|descarga)\b[^,]{0,50}\b(?:file|pdf|brief|report|document|csv|markdown|spreadsheet|archivo|informe)\b/.test(
        clause,
      ) ||
        /\b(?:save|download|export)\s+(?:it|this|that|them)\b/.test(clause) ||
        (!!filename && /\b(?:save|download|export|write|create)\b/.test(clause)) ||
        /\b(?:put|place|save|download)\b[^,]{0,40}\bdownloads?\b/.test(clause) ||
        /\b(?:give|send)\s+me\b[^,]{0,30}\b(?:pdf|brief|file|report|document|csv)\b/.test(clause) ||
        /\bas\s+(?:a\s+)?(?:pdf|csv|file|markdown)\b/.test(clause) ||
        (/\bsummary\b/.test(clause) && /\b(?:save|download|export|pdf|file|brief)\b/.test(clause)) ||
        /\b(?:save|download)\s+(?:kar\s+do|karo)\b/.test(clause) ||
        /(?:सेव|डाउनलोड)\s*(?:करो|कर दो)/.test(clause));
    if (
      fileAsked &&
      !negatedBefore(
        clause,
        /\b(?:save|download|export|generate|create|make|write|produce|prepare|put|place|give|send|guarda|descarga|as)\b/,
      )
    ) {
      add({ kind: 'file', ...(format ? { format } : {}), ...(filename ? { filename } : {}) });
    }

    // Remember a fact.
    const rememberAsked =
      (/\bremember\s+(?:that|my|i|this|it|:)/.test(clause) ||
        /\bnote\s+that\b/.test(clause) ||
        /\bkeep in mind\b/.test(clause) ||
        /\b(?:save|store)\b[^,]{0,30}\b(?:memory|fact)\b/.test(clause) ||
        /\brecuerda\s+que\b/.test(clause) ||
        /\byaad\s+rakho\b/.test(clause) ||
        /(?:याद\s*रखो)/.test(clause)) &&
      !/\bremember\s+to\b/.test(clause);
    if (rememberAsked && !negatedBefore(clause, /\b(?:remember|note|keep|save|store|recuerda)\b/)) {
      const factText = clause.replace(/^.*?\b(?:remember that|note that|keep in mind|recuerda que)\b/, '');
      add({ kind: 'memory', tokens: distinctiveTokens(factText) });
    }

    // Send / submit / post / apply, including addressed sends
    // ("Send Sam the agenda"). Draft-only never sends.
    if (!draftOnly && !moneyEffect) {
      const addressed =
        /\b(?:[Ss]end|[Mm]essage|[Ee]mail|[Tt]ext|[Dd][Mm]|[Ww]hats[Aa]pp)\s+([A-Z][a-z]{1,30})\b/.exec(rawClause) ??
        /\b(?:[Ss]end|[Mm]essage|[Ee]mail|[Tt]ext|[Ff]orward|[Ss]hare)\b[^,]{0,40}\bto\s+([A-Z][a-z]{1,30})\b/.exec(
          rawClause,
        );
      const sendAsked =
        !/\bsend\s+me\b/.test(clause) &&
        !/\bmessage\s+me\s+when\b/.test(clause) &&
        (!!addressed ||
          /\b(?:send|envía|envia|manda)\s+(?:it|this|that|the|a|an|my)\b/.test(clause) ||
          /\bsubmit\b[^,]{0,40}\b(?:form|application|it|this|that|the)\b/.test(clause) ||
          /^\s*(?:please\s+)?submit\b/.test(clause) ||
          /\bpost\b[^,]{0,40}\b(?:comment|message|it|this|that|the)\b/.test(clause) ||
          /\bemail\s+(?:him|her|them|to|the|a|an)\b/.test(clause) ||
          /\breply\s+to\b/.test(clause) ||
          /\bapply\s+(?:for|to|now|online)\b/.test(clause) ||
          /\bshare\s+(?:it|this|that|the)\b[^,]{0,30}\b(?:with|to)\b/.test(clause) ||
          /\bemail\s+(?:the|a|an|this|that|it|my)\b[^,]{0,50}\bto\b/.test(clause) ||
          /\b(?:bhej\s+do|bhejo|message\s+kar\s+do)\b/.test(clause) ||
          /(?:भेज\s*दो|भेजो|मैसेज\s*करो)/.test(clause));
      if (
        sendAsked &&
        !negatedBefore(clause, /\b(?:send|message|email|text|submit|post|reply|apply|share|envía|envia|manda)\b/)
      ) {
        add({ kind: 'send', ...(addressed ? { recipient: addressed[1].toLowerCase() } : {}) });
      }
    }
  });

  // "Watch this price and alert me…" is one watch stated twice, not
  // two: merge watch clauses whose product identity agrees (or is
  // unstated on one side); distinct products stay distinct (.30.2).
  for (let i = out.length - 1; i > 0; i--) {
    const a = out[i];
    if (a.kind !== 'watch') continue;
    const j = out.findIndex(
      (b, idx) =>
        idx < i &&
        b.kind === 'watch' &&
        (!a.product?.length || !b.product?.length || a.product.join(' ') === b.product.join(' ')) &&
        (!a.url || !b.url || a.url === b.url) &&
        // Same product, different threshold/interval/lifetime/maxRuns is
        // two requested watches, never one merged obligation (.30.2 eval).
        (!a.threshold || !b.threshold || a.threshold === b.threshold) &&
        (!a.currency || !b.currency || a.currency === b.currency) &&
        (!a.intervalMinutes || !b.intervalMinutes || a.intervalMinutes === b.intervalMinutes) &&
        (!a.maxRuns || !b.maxRuns || a.maxRuns === b.maxRuns) &&
        (!a.lifetimeDays || !b.lifetimeDays || a.lifetimeDays === b.lifetimeDays),
    );
    if (j < 0) continue;
    const b = out[j];
    b.threshold ??= a.threshold;
    b.currency ??= a.currency;
    b.intervalMinutes ??= a.intervalMinutes;
    b.maxRuns ??= a.maxRuns;
    b.lifetimeDays ??= a.lifetimeDays;
    b.url ??= a.url;
    if (!b.product?.length) b.product = a.product;
    out.splice(i, 1);
  }
  // Schedule parameters stated in a trailing clause ("…, at most 3
  // checks") belong to the single watch they qualify.
  const watches = out.filter(e => e.kind === 'watch');
  if (watches.length === 1) {
    for (const params of allParams) {
      const w = watches[0];
      w.threshold ??= params.threshold;
      w.currency ??= params.currency;
      w.intervalMinutes ??= params.intervalMinutes;
      w.maxRuns ??= params.maxRuns;
      w.lifetimeDays ??= params.lifetimeDays;
      w.url ??= params.url;
    }
  }
  return out;
}

/** Evidence that contradicts success: a changed page saying delivery
 *  failed is proof of failure, never of a send (.30.2). */
const NEGATIVE_EVIDENCE =
  /\b(?:could not|couldn't|cannot|failed|failure|error|undelivered|not delivered|delivery failed|bounced|rejected|declined|blocked|unable|went wrong|try again)\b/i;
const INFORMATIONAL_TARGET = /\b(?:how to|help|guide|tutorial|learn|about|faq)\b/i;

const CONFIRMATION: Record<string, RegExp> = {
  order:
    /\b(?:order (?:is )?(?:confirmed|placed|complete)|thank you for your order|order confirmation|ordered successfully|purchase (?:confirmed|complete))\b/i,
  booking:
    /\b(?:booking (?:is )?(?:confirmed|complete)|reservation (?:is )?(?:confirmed|complete)|seats? (?:are )?booked|tickets? (?:are )?booked|booked successfully)\b/i,
  calendar:
    /\b(?:event (?:created|added)|appointment (?:created|added|booked)|added to (?:your |the )?calendar|calendar event created)\b/i,
  cancelOrder:
    /\b(?:order (?:was |is )?(?:cancelled|canceled)|cancellation (?:confirmed|complete)|refund (?:issued|processed|confirmed))\b/i,
  send: /\b(?:message sent|email sent|sent successfully|successfully sent|delivered|submitted successfully|application submitted|form submitted|comment posted|posted successfully|reply sent|sent to|message delivered)\b/i,
  pay: /\b(?:payment (?:successful|complete|confirmed|received)|paid successfully|successfully paid|payment done|transaction successful)\b/i,
  transfer:
    /\b(?:transfer (?:successful|complete|confirmed)|money sent|sent successfully|transaction successful|transfer done)\b/i,
  unsubscribe:
    /\b(?:unsubscribed|subscription cancelled|subscription canceled|you have been removed from|removed from (?:the )?list)\b/i,
  password: /\b(?:password (?:changed|updated|reset)|successfully changed your password|password has been changed)\b/i,
  delete:
    /\b(?:deleted|removed|erased|deactivated|account closed|successfully deleted|has been deleted|was deleted|no longer exists)\b/i,
};

/**
 * Whether page-mutation evidence proves an effect (.30.2 eval): the
 * confirmation must be in the page evidence text itself, never in the
 * clicked control's label. Clicking "Send"/"Delete account"/"Place
 * order" and the page changing (a confirm dialog, a help page, a stale
 * banner in the diff) proves nothing. Consumed evidence and evidence
 * minted before the obligation existed are filtered by the caller
 * (settleObligations); this stays a pure text check.
 */
export function pageEvidenceSupports(
  kind: 'send' | 'delete' | 'order' | 'booking' | 'calendar' | 'pay' | 'transfer' | 'unsubscribe' | 'password',
  target: string | undefined,
  page: readonly PageEvidence[],
  tokens: readonly string[] = [],
  recipient?: string,
  reference?: string,
): boolean {
  return page.some(ev => {
    if (ev.consumed) return false;
    const label = `${ev.tool} ${ev.target}`.toLowerCase();
    const evidence = ev.evidence.toLowerCase();
    if (NEGATIVE_EVIDENCE.test(evidence)) return false;
    if (INFORMATIONAL_TARGET.test(label)) return false;
    // A confirmation dialog is not a confirmation.
    if (/\b(?:are you sure|confirm (?:deletion|delete|payment|transfer)|do you want to)\b/.test(evidence)) return false;
    if (kind === 'delete' && target === 'order') {
      if (!CONFIRMATION.cancelOrder.test(evidence)) return false;
      return !reference || evidence.includes(reference.toLowerCase());
    }
    if (!CONFIRMATION[kind].test(evidence)) return false;
    if (kind === 'send' && recipient) {
      const named = /\b(?:sent to|delivered to|message to)\s+([a-z]{2,30})\b/.exec(evidence)?.[1];
      if (named && named !== recipient) return false;
      // "Sent to Kim" in the label with unnamed evidence is still a
      // contradiction when the label names someone else.
      const labelNamed = /\b(?:send to|sent to)\s+([a-z]{2,30})\b/.exec(label)?.[1];
      if (labelNamed && labelNamed !== recipient && !evidence.includes(recipient)) return false;
    }
    if (kind === 'delete') {
      if (!target || target === 'other') return !tokens.length || tokens.some(t => evidence.includes(t));
      const synonyms: Record<string, string[]> = {
        account: ['account', 'profile'],
        watch: ['watch', 'alert', 'reminder'],
        memory: ['memory', 'memories', 'fact'],
        history: ['history'],
        file: ['file', 'document', 'report'],
        message: ['message', 'email', 'post', 'comment'],
        subscription: ['subscription', 'unsubscribed'],
        order: ['order', 'booking', 'reservation'],
      };
      // Target must be named in the evidence or in the control that was
      // dispatched; the deletion itself must be in the evidence.
      const named =
        (synonyms[target] ?? [target]).some(w => evidence.includes(w)) ||
        (synonyms[target] ?? [target]).some(w => label.includes(w));
      if (!named) return false;
      return !tokens.length || tokens.some(t => evidence.includes(t) || label.includes(t));
    }
    // Amount/recipient/product tokens, when stated, must appear in the
    // confirmation evidence — a confirmation for something else (or a
    // stale banner for another order) never counts. One token is
    // enough (pages rarely repeat every word); amounts are exact.
    const amountToken = tokens.find(t => /^\d+(?:\.\d+)?$/.test(t));
    if (amountToken && !evidence.replace(/,/g, '').includes(amountToken)) return false;
    const wordTokens = tokens.filter(t => !/^\d+(?:\.\d+)?$/.test(t));
    return !wordTokens.length || wordTokens.some(t => evidence.includes(t));
  });
}

/** Canonical watch URL identity, query included (.30.2). */
function canonicalUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const query = [...u.searchParams.entries()]
      .sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv))
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    return `${u.origin}${u.pathname}${query ? `?${query}` : ''}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

/**
 * Whether one receipt proves one obligation, field by field (.30.2):
 * watch receipts are parsed as structured fields (url, name, condition,
 * threshold, currency, text, interval, lifetime, maxRuns) — a number in
 * the wrong field (interval 60 vs threshold 60) never matches, and the
 * product/variant words must appear in the receipt's name/url/text.
 */
function receiptProves(e: RequestedEffect, r: OutcomeReceipt): boolean {
  if (r.consumed) return false;
  // Proof minted before this obligation was asked for never proves it
  // (.30.2 eval: receipts reusable forever across runs).
  if (e.since && r.at && r.at < e.since) return false;
  if (NEGATIVE_EVIDENCE.test(r.evidence) && /scheduling failed|failed|error/i.test(r.evidence)) {
    // A receipt is only minted on tool success; scheduling-failed watch
    // results are errors upstream. Keep this guard for stored records.
    if (r.tool === 'watch' && /scheduling failed/i.test(r.evidence)) return false;
  }
  switch (e.kind) {
    case 'watch': {
      if (r.consumed || r.tool !== 'watch' || !['create', 'update', 'resume'].includes(r.verb ?? '')) return false;
      const f = subjectFields(r.subject);
      // operationOf watch-create subject layout:
      // [idOrName, url, name, extract, selector, conditionKind,
      //  threshold, currency, text, count, interval, lifetime, maxRuns, …]
      const [, url, name, , , , threshold, currency, text, , interval, lifetime, maxRuns] = f;
      if (e.url && canonicalUrl(url ?? '') !== canonicalUrl(e.url)) return false;
      if (e.threshold && Number(threshold) !== Number(e.threshold)) return false;
      if (e.currency && (currency ?? '').toUpperCase() !== e.currency) return false;
      if (e.intervalMinutes && Number(interval) !== e.intervalMinutes) return false;
      if (e.lifetimeDays && Number(lifetime) !== e.lifetimeDays) return false;
      if (e.maxRuns && Number(maxRuns) !== e.maxRuns) return false;
      if (e.product?.length) {
        const hay = `${name ?? ''} ${url ?? ''} ${text ?? ''}`.toLowerCase();
        if (!e.product.every(t => hay.includes(t) || hay.includes(t.replace(/s$/, '')))) return false;
      }
      return true;
    }
    case 'file': {
      if (!['save_file', 'create_brief', 'save_pdf'].includes(r.tool)) return false;
      const name = subjectFields(r.subject)[0];
      if (e.filename && name !== e.filename) return false;
      if (e.format && !name.endsWith(`.${e.format}`)) return false;
      return true;
    }
    case 'memory':
      return (
        r.tool === 'propose_memory' && (!e.tokens?.length || e.tokens.some(t => r.subject.toLowerCase().includes(t)))
      );
    case 'delete':
      if (e.target !== 'watch') return false;
      if (r.tool !== 'watch' || r.verb !== 'delete') return false;
      return !e.tokens?.length || e.tokens.some(t => r.subject.toLowerCase().includes(t));
    default:
      return false;
  }
}

/**
 * The obligations no matching proof satisfies yet (.30.2). One proof
 * per obligation: a single receipt/evidence record is consumed by the
 * first obligation it proves and cannot cover a second requested item.
 */
const PAGE_PROVED_KINDS = new Set<EffectKind>([
  'send',
  'delete',
  'order',
  'booking',
  'calendar',
  'pay',
  'transfer',
  'unsubscribe',
  'password',
]);

export interface SettledObligations {
  unmet: RequestedEffect[];
  receipts: OutcomeReceipt[];
  page: PageEvidence[];
  proved: number;
}

/**
 * Settle obligations against proof (.30.2 eval): each receipt/page
 * evidence record proves at most one obligation, is then marked
 * consumed in the returned copies, and proof minted before the
 * obligation's `since` (or already consumed in an earlier run) never
 * counts. Callers persist the returned receipts/page and keep only
 * `unmet` as outstanding obligations, so a later identical request is
 * a new obligation needing new proof.
 */
export function settleObligations(
  effects: readonly RequestedEffect[],
  receipts: readonly OutcomeReceipt[] = [],
  page: readonly PageEvidence[] = [],
): SettledObligations {
  const nextReceipts = receipts.map(r => ({ ...r }));
  const nextPage = page.map(e => ({ ...e }));
  const unmet: RequestedEffect[] = [];
  let proved = 0;
  for (const e of effects) {
    let ok = false;
    for (let i = 0; i < nextReceipts.length && !ok; i++) {
      if (!receiptProves(e, nextReceipts[i])) continue;
      nextReceipts[i].consumed = true;
      ok = true;
    }
    if (!ok && PAGE_PROVED_KINDS.has(e.kind)) {
      for (let i = 0; i < nextPage.length && !ok; i++) {
        const ev = nextPage[i];
        if (ev.consumed) continue;
        if (e.since && ev.at && ev.at < e.since) continue;
        const tokens = e.kind === 'order' || e.kind === 'booking' ? (e.product ?? []) : (e.tokens ?? []);
        if (
          pageEvidenceSupports(
            e.kind as
              'send' | 'delete' | 'order' | 'booking' | 'calendar' | 'pay' | 'transfer' | 'unsubscribe' | 'password',
            e.target,
            [ev],
            tokens,
            e.recipient,
            e.reference,
          )
        ) {
          nextPage[i].consumed = true;
          ok = true;
        }
      }
    }
    if (ok) proved += 1;
    else unmet.push(e);
  }
  return { unmet, receipts: nextReceipts, page: nextPage, proved };
}

export function unmetRequestedEffects(
  effects: readonly RequestedEffect[],
  receipts: readonly OutcomeReceipt[] = [],
  page: readonly PageEvidence[] = [],
): RequestedEffect[] {
  return settleObligations(effects, receipts, page).unmet;
}

export function requestedEffectLabel(e: RequestedEffect): string {
  switch (e.kind) {
    case 'watch':
      return `watch/alert${e.product?.length ? ` for ${e.product.join(' ')}` : ''}${e.threshold ? ` below ${e.currency ? `${e.currency} ` : ''}${e.threshold}` : ''}${e.intervalMinutes ? ` every ${e.intervalMinutes}m` : ''}${e.maxRuns ? `, max ${e.maxRuns} checks` : ''}`;
    case 'file':
      return `saved file${e.filename ? ` ${e.filename}` : e.format ? ` (.${e.format})` : ''}`;
    case 'memory':
      return 'remembered fact';
    case 'delete':
      return e.target === 'order'
        ? `order cancellation${e.reference ? ` ${e.reference}` : ''}`
        : `deletion of ${e.target ?? 'the requested target'}${e.tokens?.length ? ` (${e.tokens.join(' ')})` : ''}`;
    case 'send':
      return `send/submit${e.recipient ? ` to ${e.recipient}` : ''}`;
    case 'order':
      return `order${e.product?.length ? ` for ${e.product.join(' ')}` : ''}`;
    case 'booking':
      return `booking${e.product?.length ? ` (${e.product.join(' ')})` : ''}`;
    case 'calendar':
      return `calendar event${e.tokens?.length ? ` (${e.tokens.join(' ')})` : ''}`;
    case 'pay':
      return `payment${e.tokens?.length ? ` (${e.tokens.join(' ')})` : ''}`;
    case 'transfer':
      return `money transfer${e.tokens?.length ? ` (${e.tokens.join(' ')})` : ''}`;
    case 'unsubscribe':
      return `unsubscribe${e.tokens?.length ? ` (${e.tokens.join(' ')})` : ''}`;
    case 'password':
      return 'password change';
  }
}

export function obligationRefusal(unmet: readonly RequestedEffect[]): string {
  return (
    `refused: done(success) is not allowed while a requested effect has no matching receipt: ` +
    unmet.map(requestedEffectLabel).join('; ') +
    `. Do the requested action and verify its receipt, ask the user, or call done with "partial" naming what did not happen. Wording alone never proves the effect.`
  );
}

/** Deterministic correction when a requested effect is unconfirmed, whatever the model said.
 *  One status, the receipts that do exist, and one next action (.30.2). */
export function obligationSummary(unmet: readonly RequestedEffect[], receipts: readonly OutcomeReceipt[] = []): string {
  const lines = [
    'Incomplete — not a success. A requested effect was not confirmed by a matching receipt.',
    ...unmet.map(
      e => `- Unconfirmed ${requestedEffectLabel(e)} — no matching receipt exists; nothing is claimed as done.`,
    ),
  ];
  if (receipts.length) lines.push(...receiptLines(receipts).map(l => `- ${l}`));
  lines.push('Next: say "continue" and I will do the unconfirmed step and verify it, or tell me to drop it.');
  return lines.join('\n');
}

/**
 * Effect claims in model prose (.30 interim, Codex): "Your watch is
 * active / created", "saved", "remembered" are success claims only a
 * durable receipt can support. Model prose alone never proves an
 * effect — a scripted model claiming a watch with no tool call must
 * end partial with a correction, and the claim must not sit in the
 * transcript above that correction as if true.
 */
export interface EffectClaim {
  kind: EffectKind;
  text: string;
}

// Claim patterns are the second line of defence (.30.1 P0-1): the
// obligation check above already makes success impossible without a
// receipt, whatever the prose. These patterns keep an unreceipted
// claim out of the visible/persisted transcript, including paraphrase,
// passive, future-promise and Spanish phrasing. They are deliberately
// not the proof mechanism — adding phrases alone cannot close P0-1.
const EFFECT_PATTERNS: Array<{ kind: EffectKind; re: RegExp }> = [
  {
    kind: 'watch',
    re: /\b(?:watch|alert|monitoring|reminder)\b[^.\n]{0,40}\b(?:created|active|live|set up|set|started|running|enabled|is on|now on|in place)\b|\b(?:created|set up|started|enabled|activated)\b[^.\n]{0,30}\b(?:watch|alert|monitoring|reminder)\b|\bmonitoring (?:is )?(?:active|started|on|live)\b|\bi(?:'ll| will) (?:alert|notify|remind) you\b|\bkeeping an eye on\b|\b(?:alerta|vigilancia)\b[^.\n]{0,30}\b(?:activa|creada|en vivo|activada)\b|\b(?:creé|creada|activada)\b[^.\n]{0,20}\b(?:alerta|vigilancia)\b|\b(?:vigilando|monitoreando)\b|\bte avisaré\b/i,
  },
  {
    kind: 'file',
    re: /\b(?:file|brief|pdf|document|report|csv)\b[^.\n]{0,40}\b(?:saved|downloaded|created|ready|in (?:your )?downloads)\b|\b(?:saved|downloaded|exported)\b[^.\n]{0,30}\b(?:to (?:your )?downloads|the file|your file|it|the report|the pdf|the brief)\b|\bis (?:now )?in your downloads\b|\b(?:archivo|informe|documento)\b[^.\n]{0,30}\b(?:guardado|descargado|creado)\b|\bguardé\b[^.\n]{0,20}\b(?:archivo|informe|pdf)\b/i,
  },
  {
    kind: 'memory',
    re: /\b(?:remembered|stored|saved)\b[^.\n]{0,30}\b(?:memory|fact|that)\b|\bi(?:'ll| will) remember (?:that|it|this)\b|\bmemory (?:saved|stored|updated)\b|\bguardado en (?:la )?memoria\b|\blo recordaré\b/i,
  },
  {
    kind: 'delete',
    re: /\b(?:deleted|removed|erased|wiped)\b[^.\n]{0,40}\b(?:watch|alert|account|memory|file|document|message|email|history|subscription|it|them|that)\b|\b(?:watch|alert|account|memory|file|document|message|email|history|subscription)\b[^.\n]{0,30}\b(?:has been|have been|was|were|is|are) (?:deleted|removed|erased|gone)\b|\b(?:eliminé|borré)\b|\b(?:cuenta|archivo|alerta)\b[^.\n]{0,20}\b(?:eliminada|borrada|eliminado|borrado)\b/i,
  },
  {
    kind: 'order',
    re: /\b(?:order|purchase)\b[^.\n]{0,40}\b(?:confirmed|placed|complete|done)\b|\b(?:ordered|purchased|bought)\b[^.\n]{0,40}\b(?:for you|successfully|it|that|the)\b|\bthank you for your order\b|\bpedido\b[^.\n]{0,30}\b(?:confirmado|realizado)\b/i,
  },
  {
    kind: 'booking',
    re: /\b(?:booking|reservation|seats?|tickets?)\b[^.\n]{0,40}\b(?:confirmed|booked|reserved|complete)\b|\b(?:booked|reserved)\b[^.\n]{0,40}\b(?:for you|successfully|seats?|tickets?|table|room)\b|\breserva\b[^.\n]{0,30}\b(?:confirmada|realizada)\b/i,
  },
  {
    kind: 'calendar',
    re: /\b(?:event|appointment|meeting)\b[^.\n]{0,40}\b(?:added|created|scheduled|booked)\b|\badded\b[^.\n]{0,30}\b(?:calendar|appointment|event)\b|\b(?:evento|cita)\b[^.\n]{0,30}\b(?:creado|añadido|agendado)\b/i,
  },
  {
    kind: 'send',
    re: /\b(?:sent|submitted|posted|delivered)\b[^.\n]{0,40}\b(?:message|email|form|application|comment|it|that)\b|\b(?:message|email|form|application|comment)\b[^.\n]{0,30}\b(?:has been|have been|was|were|is|are) (?:sent|submitted|posted|delivered)\b|\bon its way\b[^.\n]{0,20}\b(?:message|email)\b|\b(?:mensaje|correo|formulario|solicitud)\b[^.\n]{0,30}\b(?:enviado|entregado|enviada|entregada)\b|\benvié\b|\bbhej diya\b|(?:भेज दिया|भेज दी)/i,
  },
  {
    kind: 'pay',
    re: /\b(?:payment|bill)\b[^.\n]{0,40}\b(?:successful|complete|done|paid|confirmed)\b|\b(?:paid|payment done|bhugtan ho gaya)\b|(?:भुगतान हो गया|पेमेंट हो गया)/i,
  },
  {
    kind: 'transfer',
    re: /\b(?:money|amount|transfer)\b[^.\n]{0,40}\b(?:sent|transferred|successful|complete|done)\b|\btransferred\b[^.\n]{0,30}\b(?:to|successfully)\b|\bpaisa bhej diya\b|(?:पैसे भेज दिए|पैसा भेज दिया)/i,
  },
  {
    kind: 'unsubscribe',
    re: /\bunsubscribed\b|\bsubscription\b[^.\n]{0,30}\b(?:cancelled|canceled|ended|band)\b|(?:सदस्यता बंद|सब्सक्रिप्शन बंद)/i,
  },
  {
    kind: 'password',
    re: /\bpassword\b[^.\n]{0,30}\b(?:changed|updated|reset|badal)\b|\bchanged your password\b|(?:पासवर्ड बदल|पासवर्ड रीसेट)/i,
  },
];

/** The delete target a claim names, if any; a watch deletion never supports an account claim. */
function claimDeleteTarget(text: string): string | undefined {
  const lower = text.toLowerCase();
  return DELETE_TARGETS.find(([re]) => re.test(lower))?.[1];
}

function receiptSupports(
  kind: EffectKind,
  claimText: string,
  receipts: readonly OutcomeReceipt[],
  page: readonly PageEvidence[],
): boolean {
  switch (kind) {
    case 'watch': {
      // A watch receipt for a different product does not support this
      // claim (.30.2): distinctive claim words must appear in the
      // receipt's name/url/text fields.
      const claimTokens = distinctiveTokens(claimText).filter(
        t => !['watch', 'alert', 'monitoring', 'reminder', 'active', 'created', 'live', 'your', 'price'].includes(t),
      );
      return receipts.some(r => {
        if (r.consumed || r.tool !== 'watch' || !['create', 'update', 'resume'].includes(r.verb ?? '')) return false;
        if (!claimTokens.length) return true;
        const f = subjectFields(r.subject);
        const hay = `${f[1] ?? ''} ${f[2] ?? ''} ${f[8] ?? ''}`.toLowerCase();
        return claimTokens.some(t => hay.includes(t));
      });
    }
    case 'order':
    case 'booking':
    case 'calendar':
    case 'pay':
    case 'transfer':
    case 'unsubscribe':
    case 'password':
      return pageEvidenceSupports(kind, undefined, page);
    case 'file': {
      const format = /\b(pdf|csv|md|json|txt|html)\b/i.exec(claimText)?.[1]?.toLowerCase();
      return receipts.some(
        r =>
          !r.consumed &&
          ['save_file', 'create_brief', 'save_pdf'].includes(r.tool) &&
          (!format || subjectFields(r.subject)[0].endsWith(`.${format}`)),
      );
    }
    case 'memory':
      return receipts.some(r => !r.consumed && r.tool === 'propose_memory');
    case 'delete': {
      const target = claimDeleteTarget(claimText);
      if (target === 'watch') return receipts.some(r => !r.consumed && r.tool === 'watch' && r.verb === 'delete');
      if (target) return pageEvidenceSupports('delete', target, page);
      // A generic "deleted it" may be supported by either exact receipt.
      return (
        receipts.some(r => !r.consumed && r.tool === 'watch' && r.verb === 'delete') ||
        pageEvidenceSupports('delete', undefined, page)
      );
    }
    case 'send':
      // Page sends verify by mutation evidence, never by gate category.
      return pageEvidenceSupports('send', undefined, page);
  }
}

/**
 * Effect claims in `text` with no supporting receipt. Negation scopes
 * to its clause: "No watch was created, but your alert is live" still
 * claims. Instructional prose ("a file is saved when you click Save",
 * "how to set an alert") is not a claim.
 */
export function unreceiptedEffectClaims(
  text: string,
  receipts: readonly OutcomeReceipt[] = [],
  page: readonly PageEvidence[] = [],
): EffectClaim[] {
  if (!text.trim()) return [];
  const out: EffectClaim[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    for (const clause of sentence.split(/\s+\bbut\b\s+|\s+\bhowever\b,?\s+|;\s*/i)) {
      const instructional =
        (/^\s*how\b/i.test(clause) ||
          /\b(?:how to|how do|when you|click|you can|explains?|describes?|documentation|to (?:save|download|create|set up|delete|send))\b/i.test(
            clause,
          )) &&
        !/\b(?:i|your|you're all set)\b/i.test(clause.replace(/\bwhen you\b/i, ''));
      if (instructional) continue;
      for (const { kind, re } of EFFECT_PATTERNS) {
        const match = re.exec(clause);
        if (!match) continue;
        // A negator/failure word before the claim in this clause makes
        // it a non-claim; one in an earlier clause does not.
        const head = clause.slice(0, match.index);
        if (
          /\b(?:not|never|no|n't|failed|could not|unable|declined|canceled|cancelled|incomplete|partial)\b/i.test(head)
        )
          continue;
        if (!receiptSupports(kind, clause, receipts, page)) out.push({ kind, text: clause.trim().slice(0, 160) });
      }
    }
  }
  return out;
}

/**
 * `text` with every sentence carrying an unreceipted effect claim
 * removed (.30.1 P1-2): mixed text+tool replies must not persist the
 * claim above the correction, while the rest of the reply survives.
 */
export function stripUnreceiptedClaims(
  text: string,
  receipts: readonly OutcomeReceipt[] = [],
  page: readonly PageEvidence[] = [],
): string {
  if (!text.trim()) return text;
  const sentences = text.match(/[^.!?\n]+[.!?]?|\n+/g) ?? [text];
  return sentences
    .filter(s => !s.trim() || unreceiptedEffectClaims(s, receipts, page).length === 0)
    .join('')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export function unreceiptedSummary(claims: readonly EffectClaim[], receipts: readonly OutcomeReceipt[] = []): string {
  const lines = [
    'Incomplete. The model claimed an effect that no tool receipt confirms, so this is not a success.',
    // Claim text is not quoted: it must not remain in the transcript.
    ...[...new Set(claims.map(c => c.kind))].map(
      kind => `- Unconfirmed ${kind} claim — no matching receipt exists; nothing is claimed as done.`,
    ),
  ];
  if (receipts.length) lines.push(...receiptLines(receipts).map(l => `- ${l}`));
  return lines.join('\n');
}

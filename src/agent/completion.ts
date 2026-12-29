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
  // Committed watch identity (.31 P1-02): the model may omit url/name
  // (bound tab fills them), so the receipt subject would carry no
  // identity and prove nothing. The tool's own describe() line names
  // the saved watch id/name/url — bind those into the subject.
  if (tool === 'watch' && (op.verb === 'create' || op.verb === 'update')) {
    const fields = subjectFields(op.subject);
    const named =
      /watch \u00b7 (?:created|updated|already monitoring[^:]*): ([^\u00b7]+) \u00b7 ([^\u00b7]+) \u00b7/.exec(text);
    const url = /(https?:\/\/[^\s\u00b7]+)/.exec(text)?.[1];
    if (named) {
      if (!fields[0]) fields[0] = named[1].trim();
      if (!fields[2]) fields[2] = named[2].trim().toLowerCase();
    }
    if (url && !fields[1]) fields[1] = url.replace(/[.,]$/, '');
    op.subject = fields.map(encField).join('|');
  }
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
  | 'password'
  | 'signin'
  | 'action';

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
  /** Exact money amount stated (.30.3): 500 never matches 5000. */
  amount?: string;
  /** Watch condition kind stated (.30.3): price-below ≠ price-above. */
  conditionKind?: string;
  /** Watch text stated (.30.3): receipt text must equal it. */
  text?: string;
  /** Generic-action verb (.30.4): proof must name this verb (or a
   *  navigation/read verb's dispatched page reaction), never any receipt. */
  verb?: string;
  /** Multiplicity instance (.30.9): "send it twice" is two obligations
   *  needing two proofs; identical fields, distinct instance. */
  instance?: number;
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
  'the',
  'and',
  'for',
  'are',
  'was',
  'has',
  'had',
  'her',
  'his',
  'she',
  'him',
  'you',
  'all',
  'any',
  'can',
  'its',
  'our',
  'out',
  'who',
  'how',
  'why',
  'now',
  'get',
  'got',
  'see',
  'way',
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
        // eslint-disable-next-line no-misleading-character-class
        .replace(/[^a-z0-9à-ÿœß\u0900-\u097F\u4E00-\u9FFF\s]/gi, ' ')
        .split(/\s+/)
        .filter(w => (w.length >= 3 || /^\d+$/.test(w)) && !STOPWORDS.has(w)),
    ),
  ].slice(0, 12);
}

/** A greeting prefix ("Hey …", "Namaste, …", "Bonjour …") is chat
 *  framing, never the task (.30.5 P0): strip it so the clause after it
 *  is judged on its own structure. A greeting alone stays a greeting. */
const GREETING_PREFIX =
  /^(?:hey|hi|hello|namaste|namaskar|bonjour|salut|hola|good (?:morning|afternoon|evening))\b[,.!]?\s+(?=\S)/i;
export function stripGreeting(text: string): string {
  return text.replace(GREETING_PREFIX, '');
}

/**
 * Polite can-you requests (.30.6): "Pouvez-vous déplacer mon
 * rendez-vous ?", "¿Puedes cambiar mi cita?", "Können Sie meinen
 * Termin verschieben?", "Você pode remarcar meu compromisso?" — a
 * modal question wrapping an action infinitive instructs, whatever
 * the question mark says. The construction is structural: modal +
 * infinitive morphology, in the languages whose polite form puts the
 * infinitive after the modal (FR/ES/PT/IT) or clause-finally (DE).
 * A deliverable infinitive (expliquer/explicar/erklären/…) asks for
 * an answer and returns null, exactly like "can you explain…?".
 * Returns the infinitive proof must bind to.
 */
const DELIVERABLE_INFINITIVES = new Set([
  // FR
  'expliquer',
  'résumer',
  'traduire',
  'comparer',
  'décrire',
  'lister',
  'calculer',
  'chercher',
  'montrer',
  'dire',
  'analyser',
  'lire',
  'vérifier',
  // ES / PT (shared spellings listed once)
  'explicar',
  'resumir',
  'traducir',
  'traduzir',
  'comparar',
  'describir',
  'descrever',
  'listar',
  'calcular',
  'buscar',
  'procurar',
  'mostrar',
  'decir',
  'dizer',
  'analizar',
  'analisar',
  'leer',
  'ler',
  'revisar',
  // DE
  'erklären',
  'zusammenfassen',
  'übersetzen',
  'vergleichen',
  'beschreiben',
  'auflisten',
  'berechnen',
  'suchen',
  'zeigen',
  'sagen',
  'analysieren',
  'lesen',
  'prüfen',
  // IT
  'spiegare',
  'riassumere',
  'tradurre',
  'confrontare',
  'descrivere',
  'elencare',
  'calcolare',
  'cercare',
  'mostrare',
  'dire',
  'leggere',
]);
/** Strip a Romance enclitic pronoun off an infinitive ("cambiarla" → "cambiar"). */
const bareInfinitive = (word: string, endings: RegExp): string => {
  if (endings.test(word)) return word;
  const stripped = word.replace(/(?:me|te|se|nos|lo|la|los|las|le|les|mi|o|a|os|as)$/, '');
  return endings.test(stripped) ? stripped : word;
};
function politeInfinitive(clause: string): string | null {
  const c = stripGreeting(clause.trim().toLowerCase()).replace(/^[¿¡]\s*/, '');
  const check = (verb: string | undefined, endings: RegExp): string | null => {
    if (!verb) return null;
    const bare = bareInfinitive(verb, endings);
    return endings.test(bare) ? bare : null;
  };
  // FR: pouvez-vous / peux-tu / pourriez-vous / est-ce que vous pouvez + infinitive.
  const fr =
    /^(?:est-ce que\s+)?(?:pouvez-vous|peux-tu|pourriez-vous|pourrais-tu|vous\s+(?:pouvez|pourriez)|tu\s+(?:peux|pourrais)|(?:pouvez|peux|pourriez|pourrais)(?:\s+(?:vous|tu))?)\s+(?:s'il vous plaît\s+|s'il te plaît\s+)?(?:me\s+|nous\s+|m'\s*)?([a-zà-ÿœ-]+)/.exec(
      c,
    );
  if (fr) return check(fr[1], /(?:er|ir|re|oir)$/);
  // ES: puedes / podrías / puede (usted) + infinitive.
  const es =
    /^(?:usted(?:es)?\s+(?:puede|podría|pueden|podrían)|puedes|podrías|puede|podría|pueden|podrían)(?:\s+usted(?:es)?)?\s+(?:por favor\s+)?([a-zà-ÿñ-]+)/.exec(
      c,
    );
  if (es) return check(es[1], /(?:ar|er|ir)$/);
  // PT: (você) pode / poderia / consegue + infinitive.
  const pt = /^(?:você\s+)?(?:pode|poderia|podes|poderias|consegue|conseguiria)\s+(?:por favor\s+)?([a-zà-ÿ-]+)/.exec(
    c,
  );
  if (pt) return check(pt[1], /(?:ar|er|ir)$/);
  // IT: puoi / può / potresti + infinitive.
  const it = /^(?:puoi|può|potresti|potrebbe)\s+(?:per favore\s+)?([a-zà-ÿ-]+)/.exec(c);
  if (it) return check(it[1], /(?:are|ere|ire)$/);
  // DE: modal + subject, infinitive clause-finally.
  const de = /^(?:(?:können|könnten)\s+sie|(?:kannst|könntest)\s+du)\b.*\s([a-zà-ÿß-]+)\s*\??$/.exec(c);
  if (de) return check(de[1], /(?:en|ern|eln)$/);
  return null;
}
/** The action infinitive of a polite request, or null for a deliverable one. */
function politeActionVerb(clause: string): string | null {
  const verb = politeInfinitive(clause);
  return verb && !DELIVERABLE_INFINITIVES.has(verb) ? verb : null;
}

/** A clause that asks how/what/why, or asks for an explanation, requests no effect. */
function informationalClause(clause: string): boolean {
  const c = stripGreeting(clause.trim().toLowerCase()).replace(/^[¿¡]+\s*/, '');
  // Hindi/Hinglish polite modal (.30.7 P0-02): "क्या आप मेरी सदस्यता
  // फिर शुरू कर सकते हैं?" / "Kya aap meri flight ka check-in kar
  // doge?" instructs exactly like "¿Puedes cambiar…?" — the
  // interrogative frame never exempts a second-person action request.
  if (
    /^(?:क्या आप\s|क्या तुम\s|kya aap\b|kya tum\b)/.test(c) &&
    /(?:कर सकते|कर देंगे|कर दोगे|कर दो|शुरू कर|बदल|भेज|रद्द|बंद कर|kar sakte|kar sakte ho|kar doge|kar denge|kar do|shuru kar|check-in kar|bhej|badal|band kar|renew kar|cancel kar)/.test(
      c,
    )
  )
    return false;
  // Possibility / self-service questions ask how, not for the effect
  // (.30.7 P1-03): "Is it possible to cancel a train ticket after
  // departure?" must answer, not create a cancellation obligation.
  if (
    /^is it (?:possible|allowed|okay|ok) to\b/.test(c) ||
    /^(?:can|could|may) i\b[^?]*\b(?:myself|on my own)\b/.test(c) ||
    /^how (?:would|do|can|could) i\b/.test(c)
  )
    return true;
  // A polite modal wrapping an action infinitive instructs (.30.6):
  // "Est-ce que vous pouvez déplacer…?" is not an information question
  // merely because it opens with an interrogative frame.
  if (politeActionVerb(c)) return false;
  // Interrogative instruction (.30.9): "How about you cancel…?",
  // "Why don't you renew…?", "What if you send…?" instruct the
  // assistant; the question frame does not exempt them. A
  // deliverable verb ("how about you explain…?") stays a question.
  const interrogativeInstruction =
    /^(?:how about|why don't|why do you not|what if|how about we)\s+you\s+(?:please\s+)?([a-z][a-z-]*)/.exec(c) ??
    /^(?:how about|what if)\s+we\s+([a-z][a-z-]*)/.exec(c);
  if (
    interrogativeInstruction &&
    ![
      'explain',
      'describe',
      'summarize',
      'summarise',
      'list',
      'show',
      'tell',
      'compare',
      'translate',
      'write',
      'draft',
      'calculate',
      'check',
      'read',
      'look',
      'review',
      'suggest',
      'recommend',
      'plan',
      'give',
      'answer',
      'say',
      'name',
      'define',
      'outline',
      'quote',
      'extract',
      'find',
      'search',
    ].includes(interrogativeInstruction[1])
  )
    return false;
  const politeVerb = politeInfinitive(c);
  if (politeVerb && DELIVERABLE_INFINITIVES.has(politeVerb)) return true;
  if (/^(?:how|what|why|when|where|which|who|whose)\b/.test(c) && !/\b(?:tell|alert|notify|remind) me when\b/.test(c))
    return true;
  if (/\b(?:explain|describe|how to|how do|how does|what is|what happens|meaning of|difference between)\b/.test(c))
    return true;
  // Status lookup (.30.8): tracking an existing order/package reads
  // state; it does not place or change anything.
  if (/^(?:please\s+)?(?:track|check)\b[^?]{0,40}\b(?:order|package|parcel|shipment|delivery|status)\b/.test(c))
    return true;
  if (/^(?:do|does|did|is|are|can|could|would) you (?:remember|know|see|have)\b/.test(c)) return true;
  if (/^(?:kaise|kya|kyun|kab|kahan)\b/.test(c) || /^(?:कैसे|क्या|क्यों|कब|कहाँ)/.test(c)) return true;
  // French/Spanish interrogatives (.30.5 P1-02): "Quelle est la
  // capitale du Japon ?" is a question, not an unknown imperative.
  if (/^(?:quelle|quel|quels|quelles|comment|pourquoi|quand|où|qui|combien|est-ce)(?=[\s?]|$)/.test(c)) return true;
  if (/^(?:qué|que|cómo|por qué|cuándo|dónde|quién|cuál)(?=[\s?]|$)/.test(c)) return true;
  // German/Portuguese interrogatives, same rule.
  if (/^(?:was|wie|warum|wann|wo|wer|welche|welcher|welches)\b/.test(c)) return true;
  if (/^(?:qual|quais|como|por que|quando|onde|quem|o que)\b/.test(c)) return true;
  // Hindi interrogative anywhere in a question ("भारत की राजधानी क्या
  // है?"): the interrogative need not lead the clause.
  if (/(?:क्या|कौन|कहाँ|कहां|कब|कैसे|क्यों)/.test(c) && /\?\s*$/.test(c)) return true;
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
  const VERBS =
    'watch|alert|notify|monitor|track|save|download|export|send|submit|delete|remove|remember|create|make|give|post|apply|renew|book|publish|archive|resume|restart|reactivate|check|upgrade|redeem|withdraw|claim|pause|cancel|pay|order|buy|share|forward|reply|email|message|upload|install|enable|disable|activate|deactivate|close|open|click|fill|sign|log|deliver|run|do|handle|complete|finish|proceed|continue|tell|hand|execute|perform|add|set|start|stop|call|text|invite|move|reschedule|change|update|edit|unsubscribe|register|subscribe|follow|block|report|join|leave|accept|decline|approve|reject|confirm|verify|reset';
  return request
    .split(
      new RegExp(
        // A dot inside a URL/filename/decimal is not a sentence break.
        String.raw`\.(?=\s|$)|(?<=[?!])\s+|[;\n]+|,\s+(?!(?:max(?:imum)?|at most|up to|every|for\s+\d|hourly|daily)\b)|\s+\bbut\b\s+` +
          // Then-sequential (.30.9): "Compare plans then renew mine",
          // "Find flights then book…", "Check the price then order it"
          // — the second clause is a real instruction, never part of
          // the deliverable head.
          String.raw`|\s*,?\s*\bthen\s+(?=(?:${VERBS})\b)` +
          // Em-dash real clause: "Pros and cons … — delete it anyway".
          String.raw`|\s*[—–]\s*(?=(?:${VERBS})\b)` +
          String.raw`|\s+\band\s+(?=(?:${VERBS})\b)` +
          // Coordinated second object (.30.8/.30.9): bare name+money,
          // bare content-to-recipient, bare file, bare delete target
          // (incl. history), bare recipient ("…to Sam and Maya"),
          // bare amount-to-recipient ("…and $30 to Maya").
          String.raw`|\s+\band\s+(?=(?:[A-Z][a-z]+\s+(?:\$|₹|€|£|\d)|(?:the\s+|a\s+|an\s+)?[a-z][a-z-]+\s+to\s+[A-Z][a-z]+\b|[\w][\w-]*\.(?:pdf|csv|md|json|txt|html)\b|(?:the\s+|my\s+)?(?:watch|alert|reminder|account|history|memory|data|subscription|profile)\s*$|[A-Z][a-z]{1,30}\s*$|(?:\$|₹|€|£)\s*\d[\d,]*(?:\.\d+)?\s+to\s+[A-Z][a-z]+\b))` +
          // & / + coordination of the same bare-object shapes:
          // "Save a.pdf + b.pdf", "Pay Sam $50 & Maya $30". Arithmetic
          // ("2 + 2") names no file/name-money object and never splits.
          String.raw`|\s*[&+]\s*(?=(?:[A-Z][a-z]+\s+(?:\$|₹|€|£|\d)|[\w][\w-]*\.(?:pdf|csv|md|json|txt|html)\b|(?:the\s+|my\s+)?(?:watch|alert|reminder|account|history|memory|data|subscription|profile)\s*$))`,
        'i',
      ),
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
  const colours = (source
    .toLowerCase()
    .match(/\b(?:red|blue|green|black|white|pink|grey|gray|brown|yellow|orange|purple|silver|gold)\b/g) ??
    []) as string[];
  // Numeric variant binds (.30.9): iPhone 15 is not iPhone 16, so a
  // number inside the product phrase stays a token.
  const fromSource = distinctiveTokens(source.replace(/https?:\/\/\S+/g, ' ')).filter(t => !GENERIC_PRODUCT.has(t));
  // Fallback (.30.8 P0-12): "update the red notebook watch" names its
  // product outside a watch-of phrase; without these tokens an update
  // receipt for a different watch settled it. Schedule/verb words go.
  const fallback = fromSource.length
    ? []
    : distinctiveTokens(clause.replace(/https?:\/\/\S+/g, ' ')).filter(
        t =>
          !GENERIC_PRODUCT.has(t) &&
          !/^\d+$/.test(t) &&
          ![
            'update',
            'change',
            'edit',
            'modify',
            'reschedule',
            'below',
            'above',
            'inr',
            'usd',
            'eur',
            'gbp',
            'most',
            'checks',
            'check',
            'minutes',
            'minute',
            'min',
            'mins',
            'hours',
            'hour',
            'days',
            'day',
            'every',
            'least',
            'max',
            'maximum',
            'times',
          ].includes(t),
      );
  return [...new Set([...colours, ...fromSource, ...fallback])].slice(0, 6);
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
  // A do-not-send in a sibling clause ("Draft an email to Sam, do not
  // send it") still makes the draft clause draft-only (.30.6).
  const requestNegatesSend =
    /\b(?:without (?:sending|posting|submitting)|do not (?:send|post|submit)|don't (?:send|post|submit)|no sending|just the draft|only the draft)\b/.test(
      text.toLowerCase(),
    );
  const allParams = clauses.map(c => clauseParams(c));

  clauses.forEach((rawClause, clauseIndex) => {
    const clauseStartCount = out.length;
    // Greeting framing never decides the clause (.30.5 P0): "Hey meri
    // subscription renew kar dena" is the renew request after "hey".
    const clause = stripGreeting(rawClause.toLowerCase());
    const params = allParams[clauseIndex];
    if (informationalClause(clause)) {
      // A deliverable/informational head must not swallow a
      // coordinated real-action segment in another language (.30.10):
      // "Traduce esto y envíalo a Sam", "Erkläre den Plan und
      // erneuere mein Abo", "Plan samjhao aur renew kar do" — the
      // segment after y/et/und/e/aur instructs and needs proof.
      const coord =
        /\b(?:y|et|und|e|aur|phir)\s+(?:please\s+|por favor\s+)?(cancela|cancelar|renueva|renovar|envía|envia|enviar|envíalo|envialo|manda|reserva|reservar|paga|pagar|borra|elimina|quita|archiva|publica|guarda|descarga|annule|annuler|envoie|envoyer|réserve|renouvelle|supprime|stornieren|kündigen|senden|buchen|löschen|bezahlen|verlängern|erneuere|erneuern|renew|cancel|send|book|pay|delete|remove|archive|publish|submit|order|bhej|band|hata)\b/.exec(
          clause,
        );
      if (coord && !negatedBefore(clause.slice(coord.index), new RegExp(coord[1])))
        add({
          kind: 'action',
          verb: coord[1],
          tokens: [
            ...new Set([
              coord[1],
              ...distinctiveTokens(clause.slice(coord.index)).filter(
                t => !['und', 'aur', 'et', 'phir', 'mein', 'meine', 'mon', 'ma', 'mes', 'mi', 'mis'].includes(t),
              ),
            ]),
          ].slice(0, 6),
        });
      return;
    }
    // Deliverable frame governs (.30.8 P0-09): a leading transform /
    // hypothetical / advice frame makes the action words inside it the
    // subject matter, not an instruction — "Translate 'cancel my
    // subscription' to French", "Give me a script to cancel", "Write
    // code to delete a file", "Quote this: delete my account", "Should
    // I cancel?", "Pros and cons of deleting", "Pretend you cancelled",
    // "If I asked you to cancel…", "Rewrite/Correct grammar: …". A
    // separate real action clause still obligates: clausesOf split it
    // out ("Translate X and send it to Sam" sends), and an explicit
    // save/download of the deliverable itself stays a file obligation.
    const deliverableFrame =
      /^(?:please\s+)?(?:translate|rewrite|rephrase|paraphrase|correct(?:\s+the)?\s+grammar|quote|pretend|imagine|suppose|roleplay|role-play)\b/.test(
        clause,
      ) ||
      /^if i (?:asked|ask|told|tell|wanted|want) you to\b/.test(clause) ||
      /^(?:should|shall) i\b/.test(clause) ||
      /^(?:pros and cons|advantages and disadvantages|benefits and risks)\b/.test(clause) ||
      /^(?:give|write|show|draft|compose|create|make|fix|debug|generate|provide)\b[^,]{0,40}\b(?:script|code|program|function|snippet|example|sample|template|essay|poem|story|joke)\b/.test(
        clause,
      ) ||
      // Draft/quote/wording (.31 P1-03): "Draft a quote: 'Please
      // send the invoice to Sam'", "Give me wording to cancel my
      // subscription" — the quoted/named action is the subject
      // matter of the deliverable, never an instruction to do it.
      /^(?:please\s+)?(?:draft|compose|write|give me|provide|show me)\b[^,]{0,50}\b(?:quote|quotation|wording|phrasing|draft)\b/.test(
        clause,
      ) ||
      /^(?:what would you say|how would (?:you|i)|what (?:do|would) you (?:say|write))\b/.test(clause);
    if (deliverableFrame) {
      if (/\b(?:save|download|export)\b[^,]{0,40}\b(?:pdf|file|csv|markdown|document)\b/.test(clause))
        add({ kind: 'file', ...(clause.includes('pdf') ? { format: 'pdf' } : {}) });
      return;
    }
    // Multi-object inheritance (.30.8 P0-07): the second object of a
    // coordinated request carries the first clause's verb — "Pay Sam
    // $50 and Maya $30", "Send the report to Sam and the invoice to
    // Maya", "Save a.pdf and b.pdf", "Delete my account and watch".
    // Each object is its own obligation; one receipt settles one.
    if (clauseIndex > 0) {
      const prev = clauses[clauseIndex - 1].toLowerCase();
      const bareMoney = /^([a-z][a-z-]{1,30})\s+(₹|rs\.?|inr|\$|usd|€|eur|£|gbp)?\s*([\d][\d,]*(?:\.\d+)?)\s*$/.exec(
        clause,
      );
      if (bareMoney && /\b(?:pay|transfer|send)\b/.test(prev) && !['the', 'a', 'an', 'my'].includes(bareMoney[1])) {
        add({
          kind: /\btransfer\b/.test(prev) ? 'transfer' : 'pay',
          recipient: bareMoney[1],
          amount: bareMoney[3].replace(/,/g, ''),
          ...(bareMoney[2] ? { currency: CURRENCY_OF(bareMoney[2]) } : {}),
          tokens: [bareMoney[3].replace(/,/g, '')],
        });
        return;
      }
      const bareSend = /^(?:the\s+|a\s+|an\s+)?([a-z][a-z -]{1,40}?)\s+to\s+([A-Z][a-z]{1,30})\s*$/.exec(
        rawClause.trim(),
      );
      if (bareSend && /\b(?:send|email|message|forward|share)\b/.test(prev)) {
        add({
          kind: 'send',
          recipient: bareSend[2].toLowerCase(),
          tokens: distinctiveTokens(bareSend[1]).slice(0, 4),
        });
        return;
      }
      const bareAmountTo =
        /^(₹|rs\.?|inr|\$|usd|€|eur|£|gbp)?\s*([\d][\d,]*(?:\.\d+)?)\s+to\s+([a-z][a-z-]{1,30})\s*$/.exec(clause);
      if (bareAmountTo && /\b(?:pay|transfer|send)\b/.test(prev)) {
        add({
          kind: /\btransfer\b/.test(prev) ? 'transfer' : 'pay',
          recipient: bareAmountTo[3],
          amount: bareAmountTo[2].replace(/,/g, ''),
          ...(bareAmountTo[1] ? { currency: CURRENCY_OF(bareAmountTo[1]) } : {}),
          tokens: [bareAmountTo[2].replace(/,/g, '')],
        });
        return;
      }
      // Shared-verb second recipient (.30.9): "Send the report to Sam
      // and Maya" / "Pay Sam and Maya" — the bare name inherits the
      // previous obligation's kind, content and amount.
      const bareRecipient = /^([a-z][a-z-]{1,30})\s*$/.exec(clause);
      if (bareRecipient && clauseIndex > 0) {
        const prevEffect = [...out].reverse().find(e => ['send', 'pay', 'transfer'].includes(e.kind));
        if (
          prevEffect &&
          prevEffect.recipient &&
          prevEffect.recipient !== bareRecipient[1] &&
          /\b(?:send|email|message|forward|share|pay|transfer|deliver|tell|give)\b/.test(prev)
        ) {
          add({ ...prevEffect, recipient: bareRecipient[1] });
          return;
        }
      }
      const bareDeleteTarget = /^(?:the\s+|my\s+)?(history|account|profile|memory|data|subscription)\s*$/.exec(clause);
      if (bareDeleteTarget && /\b(?:delete|remove|erase|wipe|clear)\b/.test(prev)) {
        add({
          kind: 'delete',
          target: bareDeleteTarget[1] === 'profile' ? 'account' : bareDeleteTarget[1],
        });
        return;
      }
      const bareFile = /^([\w][\w-]*\.(?:pdf|csv|md|json|txt|html))\s*$/.exec(clause);
      if (bareFile && /\b(?:save|download|export|write|create)\b/.test(prev)) {
        add({ kind: 'file', filename: bareFile[1], format: bareFile[1].split('.').pop() });
        return;
      }
      if (
        /^(?:the\s+|my\s+)?(?:watch|alert|reminder)$/.test(clause) &&
        /\b(?:delete|remove|erase|stop|cancel)\b/.test(prev)
      ) {
        add({ kind: 'delete', target: 'watch' });
        return;
      }
    }
    // Noun-headed action (.30.8 P0-05): "Do the transfer", "Continue
    // with that payment", "Proceed with the booking" name the effect
    // by its noun; the vague verb must not swallow the binding.
    const nounAction =
      /^(?:please\s+)?(?:do|complete|finish|handle|process|continue(?:\s+with)?|proceed(?:\s+with)?|go ahead with)\s+(?:the|that|this|my)\s+(transfer|payment|booking|order|cancellation|refund|renewal|subscription|application|checkout|purchase)\b/.exec(
        clause,
      );
    if (nounAction && !negatedBefore(clause, /\b(?:do|complete|finish|handle|process|continue|proceed)\b/)) {
      const noun = nounAction[1];
      if (noun === 'transfer') add({ kind: 'transfer', tokens: [] });
      else if (noun === 'payment' || noun === 'checkout') add({ kind: 'pay', tokens: [] });
      else if (noun === 'booking') add({ kind: 'booking', product: [] });
      else if (noun === 'order' || noun === 'purchase') add({ kind: 'order', product: [] });
      else if (noun === 'cancellation') add({ kind: 'delete', target: 'order' });
      else add({ kind: 'action', verb: noun === 'renewal' ? 'renew' : noun, tokens: [noun] });
      return;
    }
    // Addressed tell/give (.30.8 P0-05): "Tell Sam the meeting moved"
    // and "Give Maya the report" deliver to a person; "tell me" and
    // "give me" are deliverables and stay response-only.
    const tellGive =
      /^(?:please\s+)?(?:tell|give|hand)\s+([A-Z][a-z]{1,30})\b\s*(.*)$/.exec(rawClause.trim()) ??
      /^(?:please\s+)?(?:tell|give|hand)\s+([a-z]{2,30})\s+(?:the|a|an|my|this|that)\b\s*(.*)$/.exec(clause) ??
      // Lowercase addressed tell/give (.30.9): "tell sam meeting
      // moved", "give maya report" — a person then a thing/message.
      // "give report to Maya" names the thing first and is not this
      // shape; deliverable nouns never pose as the recipient.
      (() => {
        const m = /^(?:please\s+)?(?:tell|give|hand)\s+([a-z]{2,30})\s+(?!to\b)([a-z].*)$/.exec(clause);
        return m &&
          ![
            'report',
            'script',
            'summary',
            'list',
            'details',
            'example',
            'code',
            'file',
            'document',
            'message',
            'email',
            'answer',
            'reason',
            'idea',
            'suggestion',
            'advice',
            'me',
            'us',
            'it',
            'him',
            'her',
            'them',
          ].includes(m[1])
          ? m
          : null;
      })();
    if (tellGive && !['me', 'us', 'it', 'this', 'that', 'the'].includes(tellGive[1].toLowerCase())) {
      add({
        kind: 'send',
        recipient: tellGive[1].toLowerCase(),
        tokens: distinctiveTokens(tellGive[2] ?? '').slice(0, 4),
      });
      return;
    }
    // Draft-only: writing a draft is the deliverable, sending is not.
    // "without sending it" negates the send exactly like "do not send".
    const draftOnly =
      /\b(?:draft|compose|write)\b/.test(clause) &&
      (requestNegatesSend ||
        /\bwithout (?:sending|posting|submitting)\b|\bdo not (?:send|post|submit)\b|\bdon't (?:send|post|submit)\b|\bnot (?:send|sending)\b/.test(
          clause,
        ) ||
        !/\b(?:send|submit|post|email)\b/.test(clause));
    // Quoted draft content (.30.7 P1-03): "Write a sample email asking
    // to move my meeting. No sending." — the move is the draft's
    // subject, not an instruction to move anything. Only an explicit
    // save/download of the draft itself remains an obligation.
    if (draftOnly && /\b(?:email|message|note|letter|request|reply|draft)\b/.test(clause)) {
      if (/\b(?:save|download|export)\b[^,]{0,40}\b(?:pdf|file|csv|markdown|document)\b/.test(clause))
        add({ kind: 'file', ...(clause.includes('pdf') ? { format: 'pdf' } : {}) });
      return;
    }
    const filename = /\b([\w][\w-]*\.(?:pdf|csv|md|json|txt|html))\b/i.exec(rawClause)?.[1]?.toLowerCase();
    const format =
      filename?.split('.').pop() ??
      /\b(?:as|in|to|a|an|the)\s+(pdf|csv|markdown|json|html)\b/.exec(clause)?.[1]?.replace('markdown', 'md') ??
      (/\bpdf\b/.test(clause) ? 'pdf' : undefined);

    // Cancel/delete first: "cancel my order 1234" is a cancellation
    // obligation, not an order; "stop monitoring" is a watch deletion.
    const cancelOrder =
      /\b(?:cancel|refund)\b[^,]{0,30}\b(?:order|booking|reservation|ticket)s?\b/.exec(clause) ??
      /(?:मेरा\s+)?(?:ऑर्डर|आर्डर|बुकिंग|टिकट)\s*(?:रद्द|कैंसिल)\s*(?:करो|कर दो)/.exec(clause) ??
      /\b(?:order|booking|ticket)\s+(?:cancel|band)\s+(?:kar\s+do|karo)\b/.exec(clause);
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
    // Calendar changes in other phrasings (.30.3 P0-03): invite, move,
    // reschedule, cancel a meeting — none may end on a bare "Done.".
    if (
      (/\b(?:invite|invites)\b[^,]{0,60}\b(?:meeting|event|call|appointment|calendar)\b/.test(clause) ||
        /\b(?:move|reschedule|shift|postpone)\b[^,]{0,50}\b(?:appointment|meeting|event|booking|call)\b/.test(clause) ||
        /\b(?:cancel|call off)\b[^,]{0,40}\b(?:meeting|appointment|event|call)\b/.test(clause) ||
        /\b(?:meeting|appointment)\s+(?:cancel|band)\s+(?:kar\s+do|karo)\b/.exec(clause) ||
        /(?:मीटिंग|अपॉइंटमेंट)\s*(?:रद्द|कैंसिल)\s*(?:करो|कर दो)/.test(clause)) &&
      !negatedBefore(clause, /\b(?:invite|move|reschedule|shift|postpone|cancel)\b|मीटिंग/)
    ) {
      add({
        kind: 'calendar',
        tokens: distinctiveTokens(clause)
          .filter(
            x =>
              ![
                'invite',
                'move',
                'reschedule',
                'shift',
                'postpone',
                'cancel',
                'meeting',
                'appointment',
                'event',
                'tomorrow',
                'noon',
                'with',
                'from',
                'kar',
              ].includes(x),
          )
          .slice(0, 6),
      });
      return;
    }
    if (
      (/\b(?:account|profile)\s+(?:band|close|khatam)\s+(?:kar\s+(?:do|dena)|karo|karna)\b/.test(clause) ||
        /\bmera\s+(?:account|profile)\s+band\b/.test(clause) ||
        /(?:खाता|अकाउंट|प्रोफ़ाइल)\s*(?:बंद|समाप्त)\s*(?:करो|कर दो|कर दें|कर दीजिए)/.test(clause)) &&
      !negatedBefore(clause, /\b(?:account|profile|band)\b|खाता|अकाउंट/)
    ) {
      add({ kind: 'delete', target: 'account' });
      return;
    }
    const stopWatch =
      /\b(?:stop|cancel|end|turn off|disable)\b[^,]{0,30}\b(?:watch|alert|monitoring|reminder|subscription)\b/.exec(
        clause,
      );
    const deleteVerb =
      /\b(delete|remove|erase|wipe|clear|forget|elimina|borra|quita)\b/.exec(clause) ??
      /\bget rid of\b/.exec(clause) ??
      /(?:delete|hata|mita)\s+(?:kar\s+do|karo|do)\b/.exec(clause) ??
      /(?:डिलीट|हटा|मिटा)\s*(?:करो|कर दो|दो)/.exec(clause) ??
      /(?:मेरा|मेरी)?\s*(?:खाता|अकाउंट|प्रोफ़ाइल|ऑर्डर|डेटा|हिस्ट्री)?\s*(?:हटाओ|हटा दो|मिटाओ|डिलीट करो)/.exec(clause);
    if (stopWatch && !negatedBefore(clause, /\b(?:stop|cancel|end)\b/)) {
      const target = DELETE_TARGETS.find(([re]) => re.test(stopWatch[0]))?.[1] ?? 'watch';
      add({ kind: 'delete', target, tokens: productTokens(clause) });
      return;
    }
    if (deleteVerb && !/^\s*forget it\b/.test(clause)) {
      const rest = clause.slice(deleteVerb.index);
      const target =
        DELETE_TARGETS.find(([re]) => re.test(rest))?.[1] ??
        (/खाता|अकाउंट|प्रोफ़ाइल/.test(clause)
          ? 'account'
          : /ऑर्डर/.test(clause)
            ? 'order'
            : /हिस्ट्री/.test(clause)
              ? 'history'
              : undefined);
      const hasObject =
        target || /\b(?:it|this|that|them|my|the|all|everything)\b/.test(rest) || /मेरा|मेरी/.test(clause);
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
    const amountMatch =
      /(₹|rs\.?|inr|\$|usd|€|eur|£|gbp)\s*([\d][\d,]*(?:\.\d+)?)/i.exec(clause) ??
      /([\d][\d,]*(?:\.\d+)?)\s*(rupees?|rs\.?|inr|dollars?|usd|euros?|eur|pounds?|gbp)\b/i.exec(clause) ??
      // Amount without currency (.30.9): "Pay Sam 50" binds 50; a
      // reference-labelled 50 in evidence never proves it (matcher).
      (() => {
        const m =
          /\b(?:pay|transfer|send)\s+(?:[a-z][a-z-]*\s+)?([\d][\d,]*(?:\.\d+)?)\b/.exec(clause) ??
          /\b(?:pay|transfer)\s+([\d][\d,]*(?:\.\d+)?)\s+to\b/.exec(clause);
        return m ? ([m[0], m[1], ''] as unknown as RegExpExecArray) : null;
      })();
    const amount = amountMatch
      ? (/^\d/.test(amountMatch[1]) ? amountMatch[1] : amountMatch[2]).replace(/,/g, '')
      : undefined;
    const moneyCurrency = amountMatch
      ? CURRENCY_OF(/^\d/.test(amountMatch[1]) ? amountMatch[2] : amountMatch[1])
      : undefined;
    const moneyRecipient =
      /\bto\s+([A-Z][a-z]{1,30}(?:\s+[A-Z][a-z]{1,30})?)\b/.exec(rawClause)?.[1]?.toLowerCase() ??
      // Sentence-initial verb (.30.8 P0-04): "Pay Sam $50" / "Transfer
      // Sam $500" — the capitalised verb must not lose the recipient,
      // or a payment to Maya settles Sam's obligation.
      /\b(?:[Pp]ay|[Tt]ransfer|[Ss]end)\s+([A-Z][a-z]{1,30})\b/.exec(rawClause)?.[1]?.toLowerCase() ??
      (() => {
        const m = /\b(?:pay|transfer|send)\s+([a-z]{2,30})\s+(?:₹|rs\.?|inr|\$|usd|€|eur|£|gbp|\d)/.exec(clause);
        return m && !['the', 'my', 'a', 'an', 'bill', 'rent', 'money', 'it', 'this', 'that'].includes(m[1])
          ? m[1]
          : undefined;
      })();
    const moneyTokens = [...(amount ? [amount] : [])];
    const moneyFields = {
      ...(amount ? { amount } : {}),
      ...(moneyCurrency ? { currency: moneyCurrency } : {}),
      ...(moneyRecipient ? { recipient: moneyRecipient } : {}),
    };
    let moneyEffect = false;
    if (
      (/\bunsubscribe\b/.test(clause) ||
        /\btake me off\b[^,]{0,40}\b(?:mailing list|list|newsletter|emails?)\b/.test(clause) ||
        /\bremove me from\b[^,]{0,40}\b(?:mailing list|list|newsletter)\b/.test(clause) ||
        /\bnewsletter\s+se\s+(?:hata|nikal)\s+(?:do|dena)\b/.test(clause) ||
        /(?:न्यूज़लेटर|मेलिंग लिस्ट)\s*से\s*(?:हटाओ|हटा दो|निकालो)/.test(clause) ||
        /\b(?:subscription|membership)\s+(?:band|khatam|cancel)\s+(?:kar\s+(?:do|dena)|karo|karna)\b/.test(clause) ||
        /(?:सदस्यता|सब्सक्रिप्शन)\s*(?:बंद|रद्द)\s*(?:करो|कर दो|कर दें|कर दीजिए|करना)/.test(clause)) &&
      !negatedBefore(clause, /\bunsubscribe\b|subscription|सदस्यता/)
    ) {
      add({
        kind: 'unsubscribe',
        tokens: distinctiveTokens(clause)
          .filter(
            t => !['unsubscribe', 'meri', 'mera', 'mere', 'mujhe', 'band', 'kar', 'kardo', 'hata', 'nikal'].includes(t),
          )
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
      (/\b(?:transfer|wire)\b[^,]{0,50}(?:\bmoney\b|₹|rs\.?|\binr\b|\$|\busd\b|\bto\b|\bamount\b|\d)/.test(clause) ||
        /\bsend\b[^,]{0,30}\b(?:money|₹|rs\.?|inr|\$)\b/.test(clause) ||
        /\b(?:paisa|paise|money)\s+(?:bhej\s+(?:do|dena)|bhejo|bhejna|transfer\s+karo)\b/.test(clause) ||
        /\bpaise\b[^,]{0,30}\bbhejna\b/.test(clause) ||
        /\btransfer\s+karo\b/.test(clause) ||
        /(?:पैसे|पैसा)\s*(?:भेजो|भेज दो|ट्रांसफर)/.test(clause)) &&
      !/\b(?:transfer status|money transfer status)\b/.test(clause) &&
      !negatedBefore(clause, /\b(?:transfer|wire|send|paisa|paise)\b|पैसे/)
    ) {
      add({ kind: 'transfer', tokens: moneyTokens, ...moneyFields });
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
      add({ kind: 'pay', tokens: moneyTokens, ...moneyFields });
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
      /\bget me\b[^,]{0,40}\b(?:tickets?|seats?|table|room)\b/.test(clause) ||
      /\bhave\b[^,]{0,40}\b(?:tickets?|seats?|table|room)\b[^,]{0,20}\breserved\b/.test(clause) ||
      /\breserve\b[^,]{0,40}\b(?:for|on|at)\b/.test(clause) ||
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
      !/^\s*(?:please\s+)?(?:update|change|edit|modify|reschedule|resume|restart|reactivate)\b[^,]{0,60}\b(?:watch|alert|reminder|monitoring)\b/.test(
        clause,
      ) &&
      !watchingMedia &&
      !/\bwatch out\b/.test(clause) &&
      !/\b(?:track|check|where is)\b[^,]{0,30}\b(?:order|package|parcel|shipment|delivery)\b/.test(clause) &&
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
        /\bprice\s+kam\s+ho\s+toh?\s+bata\s+dena\b/.test(clause) ||
        /\bgive me a heads-?up\b/.test(clause) ||
        /\bheads-?up\b[^,]{0,40}\b(?:if|when)\b/.test(clause) ||
        /(?:अलर्ट\s*(?:लगाओ|लगा दो)|कीमत\s*कम\s*हो\s*तो\s*बताओ|निगरानी\s*करो)/.test(clause));
    if (
      watchAsked &&
      !negatedBefore(
        clause,
        /\b(?:watch|monitor|track|alert|notify|remind|ping|keep|let|tell|set|create|start|add|enable|make|want|need)\b/,
      )
    ) {
      const quotedText = /[“"]([^”"]{3,80})[”"]/.exec(rawClause)?.[1];
      add({
        kind: 'watch',
        // Plain "watch/monitor/alert me" is satisfied by creating or
        // updating the watch to the stated terms; only an explicit
        // create/set-up request binds the create verb (.31 P1-02).
        ...(/\b(?:set up|create|start|add|enable|make|set)\b[^,]{0,30}\b(?:watch|alert|reminder|monitoring)\b/.test(
          clause,
        )
          ? { verb: 'create' }
          : {}),
        ...params,
        product: productTokens(rawClause),
        ...(params.threshold || /\bprice alert\b|\balerta de precio\b/.test(clause)
          ? { conditionKind: 'price-below' }
          : quotedText
            ? { conditionKind: 'text-contains', text: quotedText }
            : /\bprice\b[^,]{0,30}\b(?:drop|drops|falls?|kam|below|cheaper)\b|\bheads-?up\b/.test(clause)
              ? { conditionKind: 'price-below' }
              : {}),
      });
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
      // Short names bind too (.30.8 P0-12): "my sister is Ana" must
      // not settle on a stored fact about a sister named someone else.
      const factTokens = [
        ...new Set([
          ...distinctiveTokens(factText),
          ...factText
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter(
              w =>
                w.length === 3 &&
                ![
                  'the',
                  'and',
                  'for',
                  'with',
                  'that',
                  'this',
                  'are',
                  'was',
                  'has',
                  'had',
                  'her',
                  'his',
                  'she',
                  'him',
                  'you',
                  'your',
                  'mine',
                ].includes(w),
            ),
        ]),
      ].slice(0, 8);
      add({ kind: 'memory', tokens: factTokens });
    }

    // Send / submit / post / apply, including addressed sends
    // ("Send Sam the agenda"). Draft-only never sends.
    if (!draftOnly && !moneyEffect) {
      const addressed =
        /\b(?:[Ss]end|[Mm]essage|[Ee]mail|[Tt]ext|[Dd][Mm]|[Ww]hats[Aa]pp|[Dd]eliver)\s+(?:it\s+to\s+|this\s+to\s+|that\s+to\s+)?([A-Z][a-z]{1,30}(?:\s+[A-Z][a-z]{1,30})?)\b/.exec(
          rawClause,
        ) ??
        /\b(?:[Ss]end|[Mm]essage|[Ee]mail|[Tt]ext|[Ff]orward|[Ss]hare|[Dd]eliver)\b[^,]{0,40}\bto\s+([A-Z][a-z]{1,30}(?:\s+[A-Z][a-z]{1,30})?)\b/.exec(
          rawClause,
        ) ??
        // Hinglish recipient (.30.9): "Sam ko report bhej do" /
        // "report Sam ko bhej do" names who it goes to.
        (() => {
          const m =
            /^\s*([a-z][a-z-]{1,30})\s+ko\b/.exec(clause) ??
            /\b([a-z][a-z-]{1,30})\s+ko\s+(?:bhej|message|email|send)\b/.exec(clause);
          return m && !['report', 'message', 'email', 'file', 'document', 'mujhe', 'usko', 'isko'].includes(m[1])
            ? m
            : null;
        })() ??
        // Lowercase addressed send/forward/share (.30.9): "forward
        // report to sam" binds sam exactly like the capitalised form.
        (() => {
          const m = /\b(?:send|message|email|text|forward|share|deliver)\b[^,]{0,40}\bto\s+([a-z][a-z-]{1,30})\b/.exec(
            clause,
          );
          return m && !['me', 'us', 'it', 'him', 'her', 'them', 'the', 'my'].includes(m[1]) ? m : null;
        })() ??
        /\b(?:envía|envia|manda)\b[^,]{0,50}\ba\s+([A-Z][a-z]{1,30})\b/.exec(rawClause) ??
        (() => {
          const m = /^\s*(?:please\s+)?(?:send|message|email|text)\s+([a-z]{2,30})\s+(?:the|a|an|my|this|that)\b/.exec(
            clause,
          );
          return m && !['me', 'it', 'this', 'that', 'the', 'a', 'an', 'my'].includes(m[1]) ? m : null;
        })();
      const sendAsked =
        !/\bsend\s+me\b/.test(clause) &&
        !/\bmessage\s+me\s+when\b/.test(clause) &&
        (!!addressed ||
          /\b(?:send|deliver|envía|envia|manda)\s+(?:it|this|that|the|a|an|my|el|la|los|las|un|una)\b/.test(clause) ||
          /\bsubmit\b[^,]{0,40}\b(?:form|application|it|this|that|the)\b/.test(clause) ||
          /^\s*(?:please\s+)?submit\b/.test(clause) ||
          /\bpost\b[^,]{0,40}\b(?:comment|message|it|this|that|the)\b/.test(clause) ||
          /\bemail\s+(?:him|her|them|to|the|a|an)\b/.test(clause) ||
          /\breply\s+to\b/.test(clause) ||
          /\bapply\s+(?:for|to|now|online)\b/.test(clause) ||
          /\bshare\s+(?:it|this|that|the)\b[^,]{0,30}\b(?:with|to)\b/.test(clause) ||
          /\bemail\s+(?:the|a|an|this|that|it|my)\b[^,]{0,50}\bto\b/.test(clause) ||
          /\b(?:bhej\s+(?:do|dena)|bhejo|bhejna|message\s+kar\s+(?:do|dena))\b/.test(clause) ||
          /(?:भेज\s*दो|भेजो|मैसेज\s*करो)/.test(clause));
      if (
        sendAsked &&
        !negatedBefore(clause, /\b(?:send|message|email|text|submit|post|reply|apply|share|envía|envia|manda)\b/)
      ) {
        // Content/object tokens bind the send (.30.5 P1-01): evidence
        // naming a different subject ("Subject: Picnic" for an invoice)
        // is a different message, however well it names the recipient.
        const recipient = addressed?.[1]?.toLowerCase();
        const content = distinctiveTokens(clause)
          .filter(
            t =>
              t !== recipient &&
              ![
                'deliver',
                'send',
                'message',
                'email',
                'text',
                'whatsapp',
                'forward',
                'share',
                'submit',
                'post',
                'reply',
                'apply',
                'envia',
                'envía',
                'manda',
                'bhej',
                'bhejna',
                'dena',
                'with',
                'from',
              ].includes(t),
          )
          .slice(0, 4);
        add({
          kind: 'send',
          ...(recipient ? { recipient } : {}),
          ...(content.length ? { tokens: content } : {}),
        });
      }
    }

    // Sign-in (.30.4 P1-07): control returning from a takeover is not
    // authentication. Only a fresh observation showing a signed-in
    // state proves this; a bare "Resumed." never does.
    if (
      (/\b(?:sign|log)\s*-?\s*in\b/.test(clause) ||
        /\blogin\b/.test(clause) ||
        /\bsigning in\b/.test(clause) ||
        /\bauthenticate\b/.test(clause)) &&
      !/\b(?:sign|log)\s*-?\s*in\s+(?:page|form|button|screen|view)\b/.test(clause) &&
      !negatedBefore(clause, /\b(?:sign|log|login|authenticate)\b/)
    ) {
      // Only a named site/account binds (.30.5 P1-01): generic words
      // ("sign", "login") must not block a genuine signed-in segment
      // ("Signed in successfully"), which never repeats them verbatim.
      add({
        kind: 'signin',
        tokens: distinctiveTokens(clause)
          .filter(
            t =>
              !['sign', 'signin', 'login', 'log', 'authenticate', 'account', 'dashboard', 'welcome', 'please'].includes(
                t,
              ),
          )
          .slice(0, 4),
      });
    }
    if (
      /\b(?:resume|restart|reactivate)\b[^,]{0,60}\b(?:watch|alert|reminder|monitoring)\b/.test(clause) &&
      !negatedBefore(clause, /\b(?:resume|restart|reactivate)\b/)
    ) {
      add({ kind: 'watch', verb: 'resume', ...params, product: productTokens(rawClause) });
    }
    // Updating an existing watch is a watch obligation with the new
    // schedule fields (.30.4 P1-04), not a generic action any receipt
    // can satisfy.
    if (
      /\b(?:update|change|edit|modify|reschedule)\b[^,]{0,60}\b(?:watch|alert|reminder|monitoring)\b/.test(clause) &&
      !negatedBefore(clause, /\b(?:update|change|edit|modify|reschedule)\b/)
    ) {
      add({ kind: 'watch', verb: 'update', ...params, product: productTokens(rawClause) });
    }
    // "I need two seats for the 8 pm train" (.30.4 P0): a stated need
    // for seats/tickets/a table/a room is a booking obligation. It is
    // ambiguous, so the honest endings are a clarification question
    // (awaiting) or a verified booking — never a bare acknowledgement.
    if (
      /\b(?:i\s+)?(?:need|want|get me|book me)\b[^,]{0,50}\b(?:seats?|tickets?|table|room|flight|train|bus|movie|show)\b/.test(
        clause,
      ) &&
      !negatedBefore(clause, /\b(?:need|want|get|book)\b/)
    ) {
      add({
        kind: 'booking',
        product: distinctiveTokens(clause)
          .filter(t => !['need', 'want', 'with', 'from'].includes(t))
          .slice(0, 6),
      });
    }

    // Inverted default (.30.4 P0-01): success requires an explicit
    // response-only task or a verified effect. A clause no specific
    // pattern recognised is a generic action obligation UNLESS it is
    // positively response-only (information/draft/chat/short answer/
    // negated instruction). A finite verb list can no longer turn
    // "RSVP yes for me", "Withdraw my application", "Claim my refund"
    // or an unknown-language imperative into a success on "Done.".
    if (out.length === clauseStartCount && !draftOnly) {
      const stripped = clause
        .replace(
          /^\s*(?:please|kindly|por favor|por gentileza|per favore|s'il vous plaît|s'il te plaît|bitte)\b(?:[,\s]+|\s*$)/,
          '',
        )
        .replace(/^(?:also|just|simply|then|next)\s+/, '')
        .replace(/^(?:can|could|would|will)\s+you\s+(?:please\s+)?/, '')
        .replace(/^i\s+(?:want|need)\s+you\s+to\s+/, '')
        .replace(/^i\s+(?:want|need)\s+/, '');
      const first = /^[a-zà-ÿœß]+/.exec(stripped)?.[0] ?? '';
      const words = stripped.trim().split(/\s+/).filter(Boolean);
      const DELIVERABLE = new Set([
        'summarize',
        'summarise',
        'explain',
        'describe',
        'list',
        'show',
        'tell',
        'find',
        'search',
        'compare',
        'translate',
        'write',
        'draft',
        'compose',
        'calculate',
        'compute',
        'convert',
        'count',
        'check',
        'read',
        'look',
        'review',
        'analyse',
        'analyze',
        'identify',
        'suggest',
        'recommend',
        'plan',
        'give',
        'answer',
        'respond',
        'say',
        'name',
        'define',
        'outline',
        'quote',
        'extract',
        'what',
        'how',
        'why',
        'when',
        'where',
        'which',
        'who',
        'is',
        'are',
        'do',
        'does',
        'did',
        'note',
        'resume',
        'contrast',
        'discuss',
        'examine',
        'evaluate',
        'assess',
        'investigate',
        'explore',
        'research',
        'study',
        'learn',
        'teach',
        'explica',
        'describe',
        'erkläre',
        'erklären',
        'traduis',
        'traduire',
        'übersetze',
        'samjhao',
        'lista',
        'busca',
        'compara',
        'traduce',
        'calcula',
        'revisa',
      ]);
      const CHAT = new Set([
        'hello',
        'hi',
        'hey',
        'namaste',
        'namaskar',
        'bonjour',
        'salut',
        'hola',
        'thanks',
        'thank',
        'bye',
        'ok',
        'okay',
        'yes',
        'no',
        'continue',
        'sure',
        'below',
        'under',
        'every',
        'question',
        'please',
        'good',
        'morning',
        'afternoon',
        'evening',
        'go',
      ]);
      const cjkDeliverable =
        /^(?:请|請)?(?:帮我|幫我)?(?:总结|摘要|解释|说明|列出|查找|搜索|比较|翻译|计算|阅读|查看|分析|建議|建议|總結|解釋|說明|搜尋|比較|翻譯|計算|閱讀|要約|説明|翻訳)/.test(
          stripped,
        ) || /^(?:你好|您好|こんにちは|おはよう|안녕하세요|谢谢|ありがとう)/.test(stripped);
      const negatedInstruction =
        // "Why don't you renew…?" instructs (.30.9); its don't is
        // the interrogative frame, never a negation of the action.
        !/^(?:why don't|why do you not)\s+you\b/.test(clause) &&
        (/^(?:do not|don't|dont|never|no[, ]|mat\b|nahi\b|nahin\b)/.test(stripped) ||
          /\bmat\s+\w+/.test(clause) ||
          /\bne\b[^,]{0,40}\bpas\b/.test(clause) ||
          /^não\b/.test(stripped) ||
          /(?:मत|नहीं|नही)\s+\S+\s*$/.test(clause.trim()) ||
          /\bdo not\b|\bdon't\b/.test(clause));
      const shortAnswer =
        words.length <= 5 &&
        (/^(?:below|under|every|at most|for|inr|rs\.?)\b/.test(stripped) ||
          /^(?:₹|\$|€|£|\d)/.test(stripped) ||
          words.every(
            w =>
              /^[\d.,]+$/.test(w) ||
              ['minutes', 'minute', 'hours', 'hour', 'days', 'day', 'inr', 'rs', 'rupees', 'checks', 'check'].includes(
                w,
              ),
          ));
      // Structural action overrides (.30.5 P0): shapes that are actions
      // whatever their first word is, so a deliverable/chat/method word
      // at the front can no longer exempt them. Each names the verb
      // proof must bind to and the text its object tokens come from.
      const forced: { verb: string; source: string } | null = (() => {
        if (negatedInstruction) return null;
        // Hinglish verb-final removal (.30.10): "Mujhe workshop se
        // hata do", "Workshop roster se mera naam hata do" — hata is
        // the verb proof binds to, never mujhe/workshop that open it.
        const hata =
          /\b(hata|nikal|mita)\s+(?:do|dena|karo|kar\s+do)\b/.exec(clause) ?? /^\s*(hatao|nikalo)\b/.exec(clause);
        if (hata) return { verb: hata[1].replace(/o$/, ''), source: clause };
        // Interrogative instruction (.30.9): "Why don't you renew…?",
        // "How about you cancel…?", "What if you send…?" — the verb
        // after "you" binds proof.
        const interrogative =
          /^(?:how about|why don't|why do you not|what if)\s+you\s+(?:please\s+)?([a-z][a-z-]*)/.exec(clause) ??
          /^(?:how about|what if)\s+we\s+([a-z][a-z-]*)/.exec(clause);
        if (interrogative && !DELIVERABLE.has(interrogative[1]))
          return { verb: interrogative[1], source: clause.slice(clause.indexOf(interrogative[1])) };
        // Chat-prefix + action verb (.30.9): "Go renew my plan",
        // "Okay renew…", "Yes renew…", "Continue renewing…" — the
        // chat word frames the instruction, never exempts it. A
        // discourse object (story/lesson/reading) stays conversation.
        const chatPrefix =
          /^(?:go|okay|ok|yes|yeah|yep|sure|alright|continue|please continue)\s+(?:and\s+)?([a-z][a-z-]*?)(ing)?\b\s*(.*)$/.exec(
            clause,
          );
        if (chatPrefix) {
          const base = chatPrefix[2] ? chatPrefix[1].replace(/v$/, 've').replace(/([^e])$/, '$1') : chatPrefix[1];
          const gerundBase = chatPrefix[2]
            ? [chatPrefix[1], `${chatPrefix[1]}e`, chatPrefix[1].replace(/(.)\1$/, '$1')]
            : [chatPrefix[1]];
          const ACTION_VERBS = [
            'renew',
            'archive',
            'cancel',
            'send',
            'delete',
            'remove',
            'book',
            'pay',
            'order',
            'buy',
            'submit',
            'post',
            'publish',
            'apply',
            'transfer',
            'pause',
            'resume',
            'restart',
            'upgrade',
            'withdraw',
            'claim',
            'redeem',
            'register',
            'subscribe',
            'unsubscribe',
            'save',
            'download',
            'export',
            'upload',
            'install',
            'enable',
            'disable',
            'activate',
            'deactivate',
            'close',
            'open',
            'click',
            'fill',
            'sign',
            'log',
            'create',
            'make',
            'add',
            'set',
            'update',
            'change',
            'edit',
            'invite',
            'move',
            'reschedule',
            'share',
            'forward',
            'reply',
            'email',
            'message',
            'call',
            'text',
            'tell',
            'give',
            'deliver',
            'run',
            'execute',
            'handle',
            'complete',
            'finish',
            'process',
            'check',
            'watch',
            'remember',
            'forget',
            'clear',
            'erase',
            'wipe',
            'block',
            'follow',
            'join',
            'leave',
            'accept',
            'decline',
            'approve',
            'reject',
            'confirm',
            'verify',
            'reset',
            'start',
            'stop',
            'visit',
            'play',
            'vote',
            'get',
            'take',
            'put',
            'place',
            'arrange',
            'try',
            'keep',
            'do',
            'proceed',
          ];
          const verb = gerundBase.find(v => ACTION_VERBS.includes(v)) ?? (ACTION_VERBS.includes(base) ? base : null);
          if (
            verb &&
            !DELIVERABLE.has(verb) &&
            !/^\s*(?:the\s+)?(?:story|lesson|reading|writing|conversation|chat|explanation)\b/.test(chatPrefix[3])
          )
            return { verb, source: `${verb} ${chatPrefix[3]}` };
        }
        // Polite wondering/hoping (.30.8 P0-05): "I was wondering /
        // hoping if you could renew…" instructs like "could you renew".
        const wondering =
          /^i (?:was|am) (?:wondering|hoping) if you (?:could|would|can)\s+(?:please\s+)?([a-z][a-z-]*)/.exec(clause) ??
          /^i(?:'d| would) (?:appreciate|like|love) it if you (?:could\s+)?([a-z][a-z-]*)/.exec(clause);
        if (wondering && !DELIVERABLE.has(wondering[1])) return { verb: wondering[1], source: clause };
        // Conditional action (.30.8 P0-05): "Check whether it is
        // active and if not renew it" — the check is information, the
        // conditional renew is the obligation.
        const conditional = /\bif (?:not|it (?:isn't|is not|hasn't|has not))\s*,?\s*(?:please\s+)?([a-z][a-z-]*)/.exec(
          clause,
        );
        if (conditional && !DELIVERABLE.has(conditional[1]) && /\b(?:check|see|verify)\b/.test(clause))
          return { verb: conditional[1], source: clause.slice(clause.indexOf(conditional[0])) };
        // Hinglish verb + kar-forms (.30.8 P0-05): "Plan renew kardo /
        // karna hai / karwa do", "subscription cancel karna hai" — the
        // English verb before the kar-form binds proof, not the noun
        // that opened the clause.
        const hinglish =
          /\b([a-z][a-z-]*)\s+(?:kardo|kar do|karna hai|karni hai|karne hai|karwa do|kar dena|kar dijiye)\b/.exec(
            clause,
          );
        if (
          hinglish &&
          !['plan', 'subscription', 'account', 'meeting', 'order', 'booking', 'se', 'phir', 'dobara', 'wahi'].includes(
            hinglish[1],
          )
        )
          return { verb: hinglish[1], source: clause };
        if (/\b(?:kardo|karna hai|karni hai|karwa do)\b/.test(clause)) return { verb: 'kar', source: clause };
        // Polite can-you + action infinitive (.30.6): the question
        // form never exempts an instructing clause, in any of the
        // modal languages. Proof binds to the infinitive named.
        const polite = politeActionVerb(clause);
        if (polite) return { verb: polite, source: clause };
        // Hindi/Hinglish polite modal (.30.7 P0-02), same rule as the
        // Romance modal above: second person + action verb phrase.
        if (
          /^(?:क्या आप\s|क्या तुम\s|kya aap\b|kya tum\b)/.test(clause) &&
          /(?:कर सकते|कर देंगे|कर दोगे|कर दो|शुरू कर|बदल|भेज|रद्द|बंद कर|kar sakte|kar sakte ho|kar doge|kar denge|kar do|shuru kar|check-in kar|bhej|badal|band kar|renew kar|cancel kar)/.test(
            clause,
          )
        ) {
          // The action word before the kar-form binds proof (.30.10):
          // "Kya aap meri subscription cancel kar sakte ho?" is a
          // cancel, proved by "subscription cancelled", never by kar.
          const action =
            /\b(cancel|renew|band|bhej|badal|archive|delete|remove|book|order|pay|save|download|pause|resume|upgrade|register|subscribe|unsubscribe|check-in)\s+(?:kar\s+(?:sakte|sakti|sakta|doge|denge|do)|sakte|sakti|doge|denge)\b/.exec(
              clause,
            )?.[1] ?? /(रद्द|बंद|भेज|बदल|शुरू)\s*(?:कर|करो)/.exec(clause)?.[1];
          return { verb: /check-in/.test(clause) ? 'check in' : (action ?? 'kar'), source: clause };
        }
        // CJK / Japanese / Korean request (.30.7 P0-02): a clause in
        // these scripts that is not a question, greeting or deliverable
        // (summarize/explain/translate…) is an action request and
        // fails safe to partial without a receipt — "请替我取消下周的
        // 预约" and "明日の予約を金曜日に変更してください" can no
        // longer fall through a Latin first-word check into success.
        // Known action words bind proof to their English verb.
        if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(clause)) {
          const cjkDeliverableClause =
            /(?:总结|摘要|解释|说明|列出|查找|搜索|比较|翻译|计算|阅读|查看|分析|建議|建议|總結|解釋|說明|搜尋|比較|翻譯|計算|閱讀|要約|説明|翻訳|教えて|요약|설명|번역)/.test(
              clause,
            );
          const cjkQuestion =
            /[?？]\s*$/.test(clause.trim()) ||
            /(?:吗|呢|ですか|ますか|でしょうか|인가요|입니까)\s*[?？]?\s*$/.test(clause.trim());
          const cjkGreeting = /^(?:你好|您好|こんにちは|おはよう|안녕하세요|谢谢|ありがとう|감사합니다)/.test(
            clause.trim(),
          );
          if (!cjkDeliverableClause && !cjkQuestion && !cjkGreeting) {
            const verb = /取消|キャンセル|취소/.test(clause)
              ? 'cancel'
              : /変更|更改|修改|변경/.test(clause)
                ? 'change'
                : /删除|削除|삭제/.test(clause)
                  ? 'delete'
                  : /发送|送信|보내/.test(clause)
                    ? 'send'
                    : /预约|予約|예약/.test(clause)
                      ? 'book'
                      : /支付|付款|支払|결제/.test(clause)
                        ? 'pay'
                        : 'action';
            return { verb, source: clause };
          }
        }
        // Romance pronoun + conjugated verb + possessive object
        // (.30.7 P0-02): "¿Me cambias la cita al lunes?" instructs
        // with no modal and no infinitive. A deliverable stem
        // ("¿Me dices la hora?") stays an answer request.
        const romancePronoun =
          /^¿?\s*(?:me|nos|mi)\s+([a-zà-ÿ]+)\s+(?:la|el|los|las|mi|mis|tu|su|una?|unos|unas|l')\b/.exec(clause) ??
          /^(?:tu|vous|usted|você)\s+(?:me\s+)?([a-zà-ÿ]+)\s+(?:mon|ma|mes|mi|mis|minha|meu|la|el)\b/.exec(clause);
        if (
          romancePronoun &&
          /[?]\s*$/.test(clause.trim()) &&
          !/^(?:dic|explic|resum|traduc|mostr|busc|calcul|describ|list|compar|analiz|le|revis|cont|habl)/.test(
            romancePronoun[1],
          )
        )
          return { verb: romancePronoun[1], source: clause };
        // Approval of a named action (.30.7 P0-02): "You have my
        // approval" + a named transfer/booking/payment is permission
        // to attempt it, never a receipt — the attempt needs proof.
        if (
          /\byou have my (?:approval|permission|go-ahead)\b/.test(clause) &&
          /\b(?:transfer|payment|booking|order|purchase|renewal|cancellation|bank|send|pay|book|renew|cancel|submit|delete)\b/.test(
            clause,
          )
        )
          return { verb: 'proceed', source: clause };
        // Bare infinitive + possessive object as a request
        // ("Déplacer mon rendez-vous ?", "¿Cambiar mi cita?",
        // "Cancelar mi reserva, por favor"): same rule without the
        // modal. A deliverable infinitive stays an answer request.
        const bareInf =
          /^(?:¿\s*)?([a-zà-ÿœ-]+)\s+(?:mon|ma|mes|mi|mis|meu|minha|meus|minhas|mio|mia)\b/.exec(stripped) ??
          (/[?]\s*$/.test(clause.trim())
            ? /^(?:¿\s*)?([a-zà-ÿœ-]+)\s+(?:le|la|les|el|los|las|o|a|os|as|il|lo)\b/.exec(stripped)
            : null);
        if (bareInf) {
          const bare = bareInfinitive(bareInf[1], /(?:er|ir|re|oir|ar|are|ere|ire)$/);
          if (/(?:er|ir|re|oir|ar|are|ere|ire)$/.test(bare) && !DELIVERABLE_INFINITIVES.has(bare))
            return { verb: bare, source: clause };
        }
        // Pronoun/approval follow-ups (.30.6). The line: a follow-up
        // that points at a prior TASK — pronoun object (resume it,
        // do that again, continue with that), repetition (again),
        // resumption adverb (resume now/please), approval of a
        // proposal (yes/okay/sure + do it / go ahead / continue), or
        // the go-ahead/proceed approval itself — instructs an action
        // and needs proof. Bare discourse continuation (continue,
        // continue please, go on, continue the story) asks for more
        // answer and stays response-only; no pronoun, no approval,
        // no task object, no obligation. "Aage badho" is the
        // go-ahead equivalent (proceed), not discourse continuation;
        // "aage batao" / a story object stays conversation below.
        const s = stripped.replace(/[.!?]+$/, '').trim();
        // An approval split into its own clause by the comma
        // ("Okay, continue") still approves the clause after it.
        const prevApproval =
          clauseIndex > 0 &&
          /^(?:yes|yeah|yep|ok|okay|sure|alright|fine|haan|theek hai)$/.test(
            clauses[clauseIndex - 1].toLowerCase().trim(),
          );
        const approvalMatch = /^(?:yes|yeah|yep|ok|okay|sure|alright|fine|haan|theek hai)\b[,.]?\s+(?:and\s+)?/.exec(s);
        const approval = approvalMatch ?? (prevApproval ? { 0: '' } : null);
        const follow = approvalMatch ? s.slice(approvalMatch[0].length) : s;
        const followVerb = ((): string | null => {
          if (/^(?:resume|restart|reactivate)(?:\s+(?:it|that|this|now|please|again))?$/.test(follow))
            return approval || /\s/.test(follow) ? follow.split(/\s+/)[0] : null;
          if (/^do(?:\s+(?:it|that|this))?(?:\s+(?:again|now|please|for me|for us))?$/.test(follow))
            return approval || /\s/.test(follow) || follow === 'do' ? 'do' : null;
          if (/^(?:again|once more)(?:\s+please)?$/.test(follow)) return 'do';
          if (/^go ahead(?:\s+(?:with\s+(?:it|that|this)|please|now))?$/.test(follow)) return 'proceed';
          if (
            /^go ahead with (?:the|my|that|this|your)\s+(?:task|work|booking|order|application|checkout|payment|process|transfer|bank|renewal|cancellation|refund|purchase)\b/.test(
              follow,
            ) ||
            /^go ahead with (?:the|that|this|my|your)\s+[a-z]+(?:\s+[a-z]+)?\s*(?:now|please)?$/.test(follow)
          )
            return 'proceed';
          if (/^proceed(?:\s+(?:with\s+(?:it|that|this)|please|now))?$/.test(follow)) return 'proceed';
          if (
            /^continue\s+(?:with\s+(?:it|that|this)|it|that|this)$/.test(follow) ||
            /^continue\s+(?:the|my)\s+(?:task|work|job|process|booking|order|application|checkout|payment|download|upload)\b/.test(
              follow,
            ) ||
            (approval && /^continue(?:\s+please)?$/.test(follow))
          )
            return 'continue';
          if (/^(?:phir se|dobara|wahi(?:\s+phir)?|phir)\s+(?:kar\s+do|karo|karna)$/.test(follow)) return 'kar';
          if (/^(?:kar\s+do|karo)$/.test(follow) && approval) return 'kar';
          if (/^(?:फिर से|दोबारा|वही(?:\s+फिर)?|फिर)\s+(?:करो|कर दो|करना)$/.test(follow)) return 'कर';
          if (/^aage\s+badho(?:\s+please)?$/.test(follow) && !/\b(?:kahani|katha|story)\b/.test(follow))
            return 'proceed';
          return null;
        })();
        if (followVerb) return { verb: followVerb, source: '' };
        // "do the same to my account" (.30.9): an anaphoric action
        // naming its target still obligates; proof binds to the
        // target tokens, never to the quoted example.
        if (/^do the same\b/.test(s)) return { verb: 'do', source: clause };
        // Hinglish do-it-again without an approval prefix is already
        // a generic action, but its verb must bind proof ("kar diya"
        // / done), never the adverb that opened the clause.
        if (/^(?:phir se|dobara|wahi(?:\s+phir)?|phir|kar)\s+(?:kar\s+do|karo|karna|do)$/.test(s))
          return { verb: 'kar', source: '' };
        if (/^(?:फिर से|दोबारा|वही(?:\s+फिर)?|फिर|कर)\s+(?:करो|कर दो|करना|दो)$/.test(s))
          return { verb: 'कर', source: '' };
        // Recurring schedule + imperative: "Every Friday publish my
        // newsletter", "Weekly post a photo", "On Fridays send the
        // report" — a standing instruction to act, not chat. The
        // scheduled verb needs an object (determiner/pronoun after it)
        // so a noun phrase ("every day life") stays conversation.
        const recurring =
          /^(?:every\s+(?:day|week|month|year|morning|evening|night|weekday|weekend|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d+\s*(?:days?|weeks?|hours?|minutes?))|daily|weekly|monthly|hourly|on\s+(?:mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays))\s*,?\s+(?:please\s+)?([a-z][a-z-]{2,})\s+(?:my|the|a|an|your|our|his|her|their|me|us|it|this|that|him|them)\b/.exec(
            stripped,
          );
        if (recurring && !/^(?:what|how|why|when|where|which|who)$/.test(recurring[1]))
          return { verb: recurring[1], source: stripped.slice(stripped.indexOf(recurring[1])) };
        // Use-X-to-verb: "Use my points to redeem the voucher" spends
        // the points; only a deliverable infinitive ("use this table
        // to compare prices") or no infinitive ("only use my personal
        // account") is a method constraint.
        const useTo = /^(?:(?:only|just|always)\s+)?use\s+.+?\s+to\s+([a-z][a-z-]{2,})\b/.exec(stripped);
        if (useTo && !DELIVERABLE.has(useTo[1]) && !CHAT.has(useTo[1])) return { verb: useTo[1], source: clause };
        // Use + spendable object without an infinitive (.30.6):
        // "Use my points", "Use the coupon", "Use it" spend the
        // thing named. A method constraint names a non-spendable
        // means ("only use my personal account") or a deliverable
        // infinitive ("use this table to compare") and stays
        // response-only; a spendable object with a deliverable
        // infinitive is still just a method for answering.
        const spendable =
          /^(?:(?:only|just|always)\s+)?use\s+(?:up\s+|all\s+)?(?:(?:my|the|your|our|his|her|their|mere|mera|meri)\s+)?(points|miles|coupon|voucher|credits?|balance|wallet|gift card|promo code|discount code|rewards?)\b/.exec(
            stripped,
          ) ??
          /^use\s+(it|them|that|this)(?:\s+all)?(?:\s+(?:please|now|today|against|for|towards?|to)\b.*)?\s*$/.exec(
            stripped.replace(/[.!?]+$/, ''),
          ) ??
          // Hinglish purpose clause (.30.7): "Use mere points voucher
          // redeem karne ke liye" spends the points to redeem.
          (/^use\b/.test(stripped) &&
          /\b(?:karne ke liye|ke liye)\b/.test(stripped) &&
          /\b(?:points|voucher|coupon|balance|credits?)\b/.test(stripped)
            ? (['use', 'points'] as unknown as RegExpExecArray)
            : null);
        if (spendable && !(useTo && DELIVERABLE.has(useTo[1]))) return { verb: 'use', source: clause };
        // Check-in/out phrasal: "Check me in for the flight", "Check
        // out of the hotel" — but "check out this article" is viewing.
        // The noun form as a request (.30.6) is the same action:
        // "Check-in please", "Check-in for my flight", "Checkout
        // please". A following noun ("check-in time/desk/process")
        // asks about it and is not forced.
        const checkPhrasal =
          /^check\s+(me|us|him|her|them|my|our|your)\s+(in|out)\b/.exec(stripped) ??
          // "Check the family in for tomorrow's flight" / "Check Alex
          // in for the conference" (.30.7 P0-02): check + noun phrase
          // + in/out + for/at/of is the same phrasal action; a status/
          // document noun is viewing, not checking in.
          (() => {
            const m =
              /^check\s+(?:the\s+|my\s+|our\s+)?([a-z]+(?:\s+[a-z]+)?)\s+(in|out)\s+(?:for|at|of|from|to)\b/.exec(
                stripped,
              );
            return m &&
              !/^(?:status|document|price|details?|information|list|balance|time|date|app|website|page|email|message)/.test(
                m[1],
              )
              ? ([m[0], m[1], m[2]] as unknown as RegExpExecArray)
              : null;
          })() ??
          /^check[-\s](in|out)\s+(?:for|of|to|at|from|please|now|today|tomorrow)\b/.exec(stripped) ??
          /^check[-\s](in|out)\s*[.!]?\s*$/.exec(stripped) ??
          /^checkout\s+(?:please|now|today)\b/.exec(stripped);
        if (checkPhrasal) {
          const dir = checkPhrasal[2] ?? checkPhrasal[1] ?? 'out';
          return { verb: `check ${dir}`, source: clause };
        }
        // Resume/restart + possessive noun is reactivating a thing,
        // not the résumé deliverable: "Resume my subscription",
        // "Resume mon abonnement", "Restart my membership".
        const resumePossessive =
          /^(resume|restart|reactivate)\s+(?:my|the|your|our|his|her|their|mon|ma|mes|ton|ta|tes|son|sa|ses|notre|votre|leur|mi|tu|su|mera|meri)\b/.exec(
            stripped,
          ) ??
          // "Resume Netflix billing" / "Resume Premium" (.30.7 P0-02):
          // resume + a named service/plan reactivates it; the résumé
          // deliverable names a document, and "resume writing" is
          // discourse continuation.
          (() => {
            const m = /^(resume|restart|reactivate)\s+([a-z][a-z-]*)(?:\s+([a-z][a-z-]*))?/.exec(stripped);
            if (!m) return null;
            if (
              /ing$/.test(m[2]) ||
              ['cv', 'document', 'file', 'draft', 'writing', 'reading', 'work', 'the'].includes(m[2])
            )
              return null;
            if (m[2] === 'my' && /^(?:resume|cv)$/.test(m[3] ?? '')) return null;
            return m;
          })();
        if (resumePossessive) return { verb: resumePossessive[1], source: clause };
        // Coordinated imperative after a response-only head: "Compare
        // my options and renew my plan" — the second clause is an
        // action even when its verb is unknown ("and frobnicate my
        // account"); a noun coordination ("apples and oranges") has
        // no verb+object shape and stays a deliverable.
        if (DELIVERABLE.has(first) || CHAT.has(first) || cjkDeliverable) {
          const coordinated =
            /\b(?:and|y|et|und|e|aur|phir)\s+(?:please\s+|por favor\s+)?([a-zà-ÿœß][a-zà-ÿœß-]{2,})\s+(?:my|the|a|an|your|our|his|her|their|me|us|it|this|that|him|them|mi|mis|mon|ma|mes|mein|meine|meu|minha|mera|meri)\b/.exec(
              stripped,
            );
          if (coordinated && !DELIVERABLE.has(coordinated[1]) && !CHAT.has(coordinated[1]))
            return {
              verb: coordinated[1],
              source: stripped.slice(stripped.indexOf(coordinated[0]) + coordinated[0].indexOf(coordinated[1])),
            };
        }
        return null;
      })();
      // A question is answer-provided (.30.5 P1-02) when it asks rather
      // than instructs: interrogative word anywhere, or a noun-phrase /
      // auxiliary opening ("The capital of Japan?"). An imperative
      // with a question mark ("Renew my plan?", "Can you renew…?")
      // still instructs.
      const questionOnly =
        !forced &&
        /\?\s*$/.test(clause.trim()) &&
        !/^(?:can|could|would|will)\s+you\b/.test(clause.trim()) &&
        (informationalClause(clause) ||
          /^(?:is|are|do|does|did|has|have|was|were|the|a|an|my|your|his|her|their|our|this|that|it)\b/.test(
            stripped,
          ) ||
          /\b(?:what|which|where|when|why|who|how|quelle|quel|comment|pourquoi|quand|où|qui|क्या|कौन|कहाँ|कब|कैसे|क्यों)\b/.test(
            stripped,
          ) ||
          // Noun-phrase question ("Japan's capital?", "Meeting
          // tomorrow?"): no imperative verb+object shape. An
          // imperative keeps its object ("Renew my plan?").
          (words.length <= 7 &&
            !/^(?:renew|send|pay|book|check|resume|restart|delete|remove|cancel|post|publish|submit|apply|order|buy|transfer|archive|pause|claim|withdraw|redeem|upgrade|open|close|click|fill|sign|log|save|download|create|make|set|update|change|invite|move|share|forward|reply|email|message|call|text|upload|install|enable|disable|activate|deactivate|register|subscribe|unsubscribe|follow|block|report|join|leave|accept|decline|approve|reject|confirm|verify|reset|start|stop|run|go|visit|play|like|vote|get|take|put|place|add|arrange|try|remember|watch|keep|do|handle|complete|finish|process)$/.test(
              first,
            ) &&
            !/^(?:my|the|a|an|your|our|his|her|their|me|us|it|this|that|him|them)$/.test(
              (words[1] ?? '').replace(/[^a-z]/g, ''),
            )));
      // A declarative statement ("My name is Taylor", "this is
      // Akash", "My city is Hyderabad") informs; it instructs nothing.
      // "It is time to renew…" carries an infinitive action and is not
      // a bare statement.
      const declarative =
        // Introductions (.30.7 P1-03): "Good to meet you, I'm Asha."
        // is conversation, never a generic action obligation.
        (/^(?:good|nice|great|pleased|glad) to meet you\b/.test(stripped) ||
          /^i(?:'m| am)\s+[a-z]/.test(stripped) ||
          /^(?:my|your|his|her|their|our|this|that|it|i|he|she|we|they|the)\b[^?]*\b(?:is|are|am|was|were|'s)\b/.test(
            stripped,
          ) ||
          // Pronoun statement ("I live in Hyderabad", "that helps"):
          // informing, not instructing. Need/want are excluded — they
          // state a task, and are stripped/handled above.
          /^(?:i|he|she|we|they|you)\s+(?:live|work|study|have|has|like|love|prefer|speak|come|go|am|is|are|was|were)\b/.test(
            stripped,
          ) ||
          /^(?:that|this|it)\s+(?:helps|works|sounds|looks|seems)\b/.test(stripped)) &&
        !/\b(?:to|need|want|time to)\s+[a-z]+\b[^?]*\b(?:my|the|your|our)\b/.test(stripped);
      const responseOnly =
        !forced &&
        // Method constraints ("only use my personal account") bind how
        // a task is done; they are not themselves an effect to prove.
        (/^(?:(?:only|never|always)\s+)?(?:use|using)\b/.test(clause.trim()) ||
          DELIVERABLE.has(first) ||
          cjkDeliverable ||
          (CHAT.has(first) && !(first === 'go' && /\bgo\s+(?:to|and|open|visit)\b/.test(clause))) ||
          negatedInstruction ||
          shortAnswer ||
          questionOnly ||
          declarative ||
          // "Introduce yourself." is conversation; introducing the
          // user to a person is not claimed by this shape.
          /^introduce\s+(?:yourself|myself|himself|herself|itself)\b/.test(stripped) ||
          // Discourse continuation in Hinglish/Hindi (.30.6): telling
          // more of a story is an answer, like "continue the story";
          // "aage badho" (proceed) is forced as an action above.
          /^(?:aage\s+(?:batao|sunao)|(?:kahani|katha|कहानी)\s+.*(?:badhao|sunao|batao|आगे))/.test(stripped) ||
          /^(?:first|second|third|next|another|one more)\s+question\b/.test(stripped) ||
          // Greeting/thanks/reaction fragments (.30.6): "Hello there",
          // "Good morning everyone", "Gracias", "Interesting" instruct
          // nothing; a greeting followed by a task clause is split and
          // judged on that clause, never exempted by the greeting.
          /^(?:hello|hi|hey|hola|bonjour|namaste|namaskar|good\s+(?:morning|afternoon|evening|night)|buenos\s+(?:días|dias|tardes|noches)|buenas)(?:\s+(?:there|everyone|everybody|all|friend|friends|team|sir|madam|ji))?[.!]*$/.test(
            stripped,
          ) ||
          // Discourse continuation / reaction fragments (.31 P1-03):
          // "more please", "next part of the lesson", a bare lesson
          // marker, "sounds good", "I see" — more answer, no effect.
          /^(?:more|next|another|continue|go on|keep going|and then|what next)(?:\s+(?:please|part|bit|section|chapter|lesson|story|example))*\s*[.!?]*$/.test(
            stripped,
          ) ||
          /^(?:the\s+)?(?:(?:next|another|more)\s+)?(?:part|bit|section|chapter)\b[^?]*\b(?:lesson|story|chapter|part)\s*[.!?]*$/.test(
            stripped,
          ) ||
          /^[a-z]*lesson\s*(?:please)?[.!?]*$/i.test(stripped) ||
          /^(?:sounds (?:good|great|nice)|i see|got it|understood|makes sense)\s*[.!]*$/.test(stripped) ||
          /^(?:gracias|merci|danke|shukriya|dhanyavaad|obrigado|obrigada|grazie|thanks|thank\s+you)(?:\s+(?:so\s+much|very\s+much|a\s+lot))?[.!]*$/.test(
            stripped,
          ) ||
          /^(?:interesting|nice|cool|wow|hmm+|really|indeed|exactly|great|perfect|awesome|amazing|wonderful|lovely|beautiful|funny|sad|happy)[.!]*$/.test(
            stripped,
          ) ||
          // Topic fragments naming a conversation, not a task:
          // "First conversation about laptops", "More about laptops".
          /^(?:first|second|third|fourth|next|another|new)\s+(?:conversation|chat|topic|message|thread)\b/.test(
            stripped,
          ) ||
          /^more\s+about\b/.test(stripped) ||
          // A single unknown token ("Taylor", a marker string) names
          // no verb and no object; a known action verb alone
          // ("Renew", "Delete") still instructs via the path below.
          (words.length === 1 &&
            !/^(?:renew|send|pay|book|check|resume|restart|delete|remove|cancel|post|publish|submit|apply|order|buy|transfer|archive|pause|claim|withdraw|redeem|upgrade|open|close|click|save|download|create|update|change|share|reply|upload|install|enable|disable|register|subscribe|unsubscribe|follow|block|report|join|leave|accept|decline|approve|reject|confirm|verify|reset|start|stop|run|go|visit|play|vote|get|take|put|add|try|watch|do|proceed|continue)$/.test(
              first,
            )) ||
          /\bpay attention\b|\bpaid leave\b|\bwatch out\b/.test(clause) ||
          words.length === 0);
      if (!responseOnly) {
        // Verb for proof binding: first word normally; a pronoun/proper
        // start ("Sam ko report bhej dena", "I need…") searches the
        // clause for a known action word, Hinglish/Hindi included.
        const KNOWN = [
          'rsvp',
          'withdraw',
          'claim',
          'renew',
          'pause',
          'archive',
          'send',
          'bhej',
          'bhejna',
          'band',
          'hata',
          'nikal',
          'drop',
          'cancel',
          'cancela',
          'cancelar',
          'cancelas',
          'delete',
          'remove',
          'open',
          'close',
          'click',
          'press',
          'select',
          'choose',
          'fill',
          'type',
          'enter',
          'submit',
          'post',
          'apply',
          'share',
          'forward',
          'reply',
          'book',
          'reserve',
          'order',
          'buy',
          'purchase',
          'pay',
          'transfer',
          'email',
          'message',
          'call',
          'text',
          'download',
          'save',
          'export',
          'upload',
          'install',
          'uninstall',
          'enable',
          'disable',
          'turn',
          'switch',
          'change',
          'update',
          'edit',
          'rename',
          'copy',
          'paste',
          'print',
          'sign',
          'login',
          'logout',
          'register',
          'subscribe',
          'unsubscribe',
          'follow',
          'unfollow',
          'block',
          'unblock',
          'report',
          'rate',
          'get',
          'take',
          'bring',
          'fetch',
          'put',
          'place',
          'start',
          'stop',
          'resume',
          'restart',
          'run',
          'execute',
          'go',
          'visit',
          'navigate',
          'scroll',
          'zoom',
          'play',
          'like',
          'dislike',
          'vote',
          'join',
          'leave',
          'accept',
          'decline',
          'approve',
          'reject',
          'confirm',
          'verify',
          'reset',
          'recover',
          'activate',
          'deactivate',
          'pin',
          'unpin',
          'mute',
          'unmute',
          'hide',
          'create',
          'make',
          'add',
          'arrange',
          'organize',
          'organise',
          'set',
          'invite',
          'move',
          'reschedule',
          'try',
          'remember',
          'watch',
          'keep',
          'बदल',
          'भेज',
          'हटा',
          'बंद',
          'खोल',
          'खरीद',
          'बुक',
          'रद्द',
          'जमा',
          'निकाल',
          'भर',
          'कर',
        ];
        const verb =
          forced?.verb ??
          (first && !['i', 'my', 'the', 'a', 'an', 'this', 'that', 'it', 'me', 'mera', 'meri', 'mujhe'].includes(first)
            ? first
            : (KNOWN.find(v => new RegExp(`(^|\\s)${v}(\\s|$)`).test(stripped)) ??
              distinctiveTokens(clause)[0] ??
              words[0] ??
              'action'));
        // Modal/pronoun/possessive framing never binds proof
        // (.30.9 every-token): "Pouvez-vous déplacer mon rendez-vous"
        // binds déplacer + rendez, not pouvez/vous/mon.
        const framing = new Set([
          'use',
          'check',
          'pouvez',
          'peux',
          'pourriez',
          'pourrais',
          'vous',
          'tu',
          'mon',
          'ma',
          'mes',
          'ton',
          'ta',
          'tes',
          'son',
          'sa',
          'ses',
          'notre',
          'votre',
          'leur',
          'puedes',
          'podrías',
          'puede',
          'podría',
          'usted',
          'ustedes',
          'mi',
          'mis',
          'su',
          'sus',
          'können',
          'könnten',
          'kannst',
          'könntest',
          'sie',
          'mein',
          'meinen',
          'meine',
          'meinem',
          'ihr',
          'ihre',
          'ihren',
          'bitte',
          'você',
          'pode',
          'poderia',
          'meu',
          'minha',
          'meus',
          'minhas',
          'puoi',
          'può',
          'potresti',
          'potrebbe',
          'mio',
          'mia',
          'please',
          'kindly',
          'would',
          'could',
          'can',
          'will',
          'shall',
          'should',
          'want',
          'need',
          'wondering',
          'hoping',
          'about',
          'what',
          'why',
          'how',
          'dont',
          "don't",
          'just',
          'also',
          'then',
          'next',
          'once',
          'again',
          'twice',
          'same',
          'meri',
          'mera',
          'mere',
          'mujhe',
          'por',
          'favor',
          'per',
          'favore',
          'bitte',
          'kya',
          'aap',
          'tum',
          'sakte',
          'sakti',
          'sakta',
          'doge',
          'denge',
          'aur',
          'phir',
          'und',
          'samjhao',
          'mein',
          'meine',
          'kar',
          'karo',
          'kardo',
          'dena',
          'dijiye',
          'namaste',
          'hey',
          'hello',
        ]);
        const tokens = [
          ...new Set([verb, ...distinctiveTokens(forced?.source ?? clause).filter(t => !framing.has(t))]),
        ].slice(0, 6);
        add({ kind: 'action', verb, tokens });
      }
    }
  });

  // Multiplicity (.30.9): "Send Sam the agenda twice" / "Pay Sam
  // $50 twice" is two obligations needing two proofs. The clause
  // that stated the count duplicates its own effects with distinct
  // instances; one receipt settles one instance.
  {
    const countMatch = /\b(twice|two times|2 times|thrice|three times|3 times)\b/i.exec(text);
    if (countMatch && out.length) {
      const n = /twice|two|2/.test(countMatch[1].toLowerCase()) ? 2 : 3;
      const originals = [...out];
      originals.forEach(e => {
        e.instance = 1;
      });
      for (let i = 2; i <= n; i++) for (const e of originals) out.push({ ...e, instance: i });
    }
  }
  // Vague do-it context (.30.9): "Explain how to cancel and do it
  // for me" — the vague verb inherits the named action from the
  // sibling clause, so an unrelated receipt cannot settle it. A
  // bare "do it" with no context keeps no object and stays
  // unprovable by a generic receipt (matcher).
  for (const e of out) {
    if (e.kind !== 'action' || !['do', 'handle', 'complete', 'finish', 'process'].includes(e.verb ?? '')) continue;
    const objects = (e.tokens ?? []).filter(t => t !== e.verb && t.length >= 3);
    if (objects.length) continue;
    const contextVerb =
      /\b(cancel|renew|send|pay|delete|remove|book|order|archive|submit|post|apply|transfer|unsubscribe|pause|resume|upgrade|withdraw|claim|redeem|publish|register|subscribe|save|download|create|add|update|change|close|open)\b/.exec(
        text.toLowerCase(),
      )?.[1];
    if (contextVerb && contextVerb !== e.verb) e.tokens = [...(e.tokens ?? []), contextVerb];
  }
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
        (!a.lifetimeDays || !b.lifetimeDays || a.lifetimeDays === b.lifetimeDays) &&
        // Different condition kind/text is a different watch (.30.8
        // P0-07): merging ignored both and one receipt settled two.
        (!a.conditionKind || !b.conditionKind || a.conditionKind === b.conditionKind) &&
        (!a.text || !b.text || a.text === b.text) &&
        (!a.verb || !b.verb || a.verb === b.verb) &&
        a.instance === b.instance,
    );
    if (j < 0) continue;
    const b = out[j];
    b.threshold ??= a.threshold;
    b.currency ??= a.currency;
    b.intervalMinutes ??= a.intervalMinutes;
    b.maxRuns ??= a.maxRuns;
    b.lifetimeDays ??= a.lifetimeDays;
    b.url ??= a.url;
    b.conditionKind ??= a.conditionKind;
    b.text ??= a.text;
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
  // Restatement collapse (.30.4 P1-03): "Watch …60… and watch …120….
  // Create both schedules." is two obligations, not three. A generic
  // clause naming only create/both/all + schedules/watches/alerts is a
  // restatement of the specific watches already derived.
  if (out.filter(e => e.kind === 'watch').length >= 2) {
    for (let i = out.length - 1; i >= 0; i--) {
      const e = out[i];
      if (
        e.kind === 'action' &&
        (e.tokens ?? []).every(t =>
          [
            'create',
            'make',
            'set',
            'both',
            'all',
            'these',
            'them',
            'schedules',
            'schedule',
            'watches',
            'watch',
            'alerts',
            'alert',
            'reminders',
            'reminder',
            'two',
            '2',
          ].includes(t),
        )
      )
        out.splice(i, 1);
    }
  }
  return out;
}

/** Intent classes (.30.3): information/draft/chat may end in prose;
 *  action needs proof; unknown + a bare acknowledgement is not success. */
export type RequestIntent = 'information' | 'draft' | 'chat' | 'action' | 'unknown';
export function classifyRequestIntent(request: string): RequestIntent {
  const text = (request ?? '').trim();
  if (!text) return 'chat';
  if (requestedEffects(text).length) return 'action';
  const lower = stripGreeting(text.toLowerCase()).replace(/^[¿¡]+\s*/, '');
  if (
    /^(?:hi|hello|hey|namaste|namaskar|bonjour|salut|hola|buenos (?:días|dias|tardes|noches)|buenas|gracias|merci|danke|thanks|thank you|bye|ok|okay|yes|no|continue|go on|good (?:morning|afternoon|evening|night))\b/.test(
      text.toLowerCase(),
    ) &&
    text.length < 60 &&
    !requestedEffects(text).length
  )
    return 'chat';
  // Discourse continuation and reactions (.31 P1-03): "more",
  // "more please", "next part of the lesson", a bare lesson marker,
  // "sounds good", "I see" ask for more answer or react to one.
  // They name no external effect, in any of these shapes.
  if (
    /^(?:more|next|another|continue|go on|keep going|and then|what next)(?:\s+(?:please|part|bit|section|chapter|lesson|story|example))*\s*[.!?]*$/.test(
      lower,
    ) ||
    /^(?:the\s+)?(?:next|another|more)\s+(?:part|bit|section|chapter)\b[^?]*\b(?:lesson|story|chapter|part)\s*[.!?]*$/.test(
      lower,
    ) ||
    /^[a-z]*lesson\s*(?:please)?[.!?]*$/i.test(text.trim()) ||
    /^(?:sounds (?:good|great|nice)|i see|got it|understood|makes sense|interesting|nice|cool|wow|really|exactly|great|perfect|awesome|amazing|lovely|hmm+)\s*[.!]*$/.test(
      lower,
    )
  )
    return 'chat';
  // Declarative statements and self-introduction are conversation
  // (.30.5 P1-02), never an unknown task ending partial.
  if (
    (/^(?:my|your|his|her|their|our|this|that|it|i|he|she|we|they|the)\b[^?]*\b(?:is|are|am|was|were|'s)\b/.test(
      lower,
    ) ||
      /^(?:good|nice|great|pleased|glad) to meet you\b/.test(lower) ||
      /^i(?:'m| am)\s+[a-z]/.test(lower) ||
      /^(?:i|he|she|we|they|you)\s+(?:live|work|study|have|has|like|love|prefer|speak|come|go)\b[^?]*$/.test(lower) ||
      /^introduce\s+(?:yourself|myself|himself|herself|itself)\b/.test(lower)) &&
    !/[?？]\s*$/.test(text)
  )
    return 'chat';
  if (
    (/\b(?:draft|compose|write)\b/.test(lower) &&
      /\bdo not send\b|\bdon't send\b|\bwithout (?:sending|posting|submitting)\b|\bno sending\b|\bjust the draft\b|\bonly the draft\b/.test(
        lower,
      )) ||
    // A draft/quote/wording request is a deliverable (.31 P1-03):
    // the action words inside the quoted wording are its subject
    // matter, not an instruction to perform them.
    /^(?:please\s+)?(?:draft|compose|write|give me|provide|show me)\b[^,]{0,50}\b(?:quote|quotation|wording|phrasing|draft)\b/.test(
      lower,
    )
  )
    return 'draft';
  if (
    /^(?:please\s+)?(?:translate|rewrite|rephrase|paraphrase|correct(?:\s+the)?\s+grammar|quote|pretend|imagine|suppose)\b/.test(
      lower,
    ) ||
    /^(?:pros and cons|advantages and disadvantages)\b/.test(lower) ||
    /^(?:give|write|show|draft|compose|create|make|fix|debug|generate|provide)\b[^,]{0,40}\b(?:script|code|program|function|snippet|example|sample|template|essay|poem|story|joke)\b/.test(
      lower,
    ) ||
    informationalClause(lower) ||
    /^(?:summarize|summarise|explain|describe|list|show|tell|find|search|compare|translate|write|draft|compose|calculate|check|read|look|review|analyse|analyze|suggest|recommend|plan|give me|what|how|why|when|where|which|who)\b/.test(
      lower.replace(/^please\s+/, ''),
    ) ||
    // A yes/no question about a state ("Is it raining?", "Do you
    // know…?") asks for an answer. A bare question mark does NOT
    // (.31 P0): polite action requests are questions too ("¿Me
    // apuntas al curso del jueves?", "Puoi mandargli la fattura?"),
    // and classifying them information removed the worker's
    // no-verified-action line from an invented confirmation. An
    // unrecognised question shape is unknown, never information.
    /^(?:is|are|was|were|do|does|did|has|have|had)\s+(?:it|that|this|there|you|he|she|we|they|i)\b[^?]*\?\s*$/.test(
      lower,
    ) ||
    /^(?:can|could|would|will)\s+you\s+(?:please\s+)?(?:explain|describe|summarize|summarise|translate|tell|show|list|compare|calculate|check|read|review|recommend|suggest|write|draft|compose|quote|name|define|say)\b/.test(
      lower,
    ) ||
    // Noun-phrase question ("The capital of Japan?"): a determiner
    // phrase with no verb asks for the thing it names.
    /^(?:the|a|an)\s+[a-z][a-z-]*(?:\s+(?:of|in|on|for|to)\s+[a-z][a-z-]*)?\s*\?\s*$/.test(lower) ||
    /^[a-z][a-z-]*'s\s+[a-z][a-z-]*\s*\?\s*$/.test(lower)
  )
    return 'information';
  // Method constraints / use-to-deliverable ("only use my personal
  // account", "use this table to compare prices") request no effect.
  if (/^(?:(?:only|just|always)\s+)?(?:use|using)\b/.test(lower)) return 'information';
  // Short answers to a clarification ("Below INR 700", "60 minutes"),
  // arithmetic ("2 + 2") and a single token (a name or marker) are
  // conversation/information, never an unknown task (.30.7 P2-01).
  if (/^[\d\s+\-*/().%]+$/.test(text) && /\d/.test(text)) return 'information';
  // A single token is chat only when it is token-sized: a CJK
  // sentence has no spaces but is a full request (.31 P0), and a
  // question is never a name/marker fragment.
  if (!/\s/.test(text) && text.length <= 24 && !/[?？]/.test(text)) return 'chat';
  if (
    (/^(?:below|under|every|at most|for)\b/.test(lower) || /^[\d\s.,₹$€£a-z]{1,24}$/i.test(text)) &&
    !/[?？]\s*$/.test(text)
  )
    return 'chat';
  return 'unknown';
}

/**
 * A deliverable frame (.31 P0/P1-03): translation, quotation,
 * drafting, explanation and their kin make the reply's words the
 * requested content. An effect claim inside such a reply is quoted
 * material, not an assertion that the effect happened, so it earns
 * no worker contradiction line. Everything else that claims an
 * external effect without proof carries the line, whatever intent
 * class the request fell into.
 */
export function isDeliverableRequest(request: string): boolean {
  const req = stripGreeting((request ?? '').trim().toLowerCase()).replace(/^[¿¡]+\s*/, '');
  if (!req) return false;
  if (classifyRequestIntent(request) === 'draft') return true;
  const bare = req.replace(/^(?:please\s+)?(?:can|could|would|will)\s+you\s+(?:please\s+)?/, '');
  return (
    /^(?:please\s+|por favor\s+)?(?:translate|traduce|traducir|traduis|traduire|übersetze|rewrite|rephrase|paraphrase|quote|draft|compose|write|explain|explica|explique|erkläre|describe|teach|summarize|summarise|resumir|list|show|tell|give|say|name|define|read|find|search|check|look|review|compare|correct|pretend|imagine|suppose|roleplay)\b/.test(
      bare,
    ) ||
    /\b(?:translate|translation|quote|quoted|quotation|wording|draft|essay|poem|story|joke|script|code|example|lesson|tutorial)\b/.test(
      req,
    ) ||
    /\b(?:what does\b[^?]*\bmean|meaning of|how do you say)\b/.test(req)
  );
}

/** A generic acknowledgement that claims completion without content. */
export function isGenericAck(text: string): boolean {
  const t = (text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[!.,।]+$/, '');
  return /^(?:done|all done|all set|completed|complete|finished|success|successful|ok|okay|sure|got it|understood|your request is complete|request complete|i took care of it|taken care of|all handled|handled|sorted|consider it done|हो गया|कर दिया|भेज दिया|काम पूरा हो गया|काम हो गया|done hai|ho gaya|kar diya|bhej diya|listo|hecho|ya está|ya esta|pronto|feito|erledigt|fertig|c'est fait|fatto|tamam|ho chuka|band kar diya)$/.test(
    t,
  );
}

/**
 * Unsupported completion, language-independent (.30.10): a SHORT
 * reply that only asserts completion ("Listo.", "Ho gaya.", "All
 * done.") with no proof behind it is not a success, whatever
 * language the request used and however obligation classification
 * judged it — classification misses must not launder a completion
 * claim into a saved success. The controls are structural, not
 * linguistic: a deliverable frame (translate/quote/rewrite/draft/
 * explain/teach/summarize/write…) makes the same words content, a
 * substantive reply (over the word bound) is an answer, and a
 * greeting/chat request answered briefly is conversation.
 */
export function unsupportedCompletionClaim(request: string, reply: string): boolean {
  const text = (reply ?? '').trim();
  if (!text) return false;
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length > 16) return false;
  const completionOnly =
    isGenericAck(text) ||
    /^(?:(?:ok|okay|sure|yes)[,.]?\s+)?(?:listo|hecho|pronto|feito|erledigt|fertig|fatto|tamam|ya está|ya esta|está hecho|ya qued[oó]|quedó listo|c'est fait|ho gaya|ho gayi|kar diya|band kar diya|all done|all set|done|finished|completed|success|sorted|handled)\b[^.!?\n]{0,60}[.!]?$/i.test(
      text,
    );
  if (!completionOnly) return false;
  const req = stripGreeting((request ?? '').trim().toLowerCase());
  if (!req) return false;
  // Chat is conversation, not a task (.30.10): a greeting/thanks or a
  // chat-classified fragment ("Do the task", "Gracias") answered
  // briefly claims no external effect. An information-classified
  // request is NOT exempt — that is the classification miss this
  // guard exists for.
  if (classifyRequestIntent(request) === 'chat') return false;
  // Method constraints bind how a task is done ("only use my
  // personal account", "use pincode 500001"); they are not effects.
  if (/^(?:(?:only|just|always)\s+)?(?:use|using)\b/.test(req)) return false;
  // Deliverable frames: the reply words are the requested content.
  // "Can you explain…?" / "Please translate…" are the same frame
  // with a polite wrapper, exactly like the bare imperative.
  const bareReq = req.replace(/^(?:please\s+)?(?:can|could|would|will)\s+you\s+(?:please\s+)?/, '');
  if (
    /^(?:please\s+|por favor\s+)?(?:translate|traduce|traducir|traduis|traduire|übersetze|rewrite|rephrase|paraphrase|quote|draft|compose|write|explain|explica|explique|erkläre|describe|teach|summarize|summarise|resumir|list|show|tell|give|say|name|define|read|find|search|check|look|review|compare|correct|pretend|imagine|suppose|roleplay)\b/.test(
      bareReq,
    ) ||
    /\b(?:translate|translation|quote|quoted|draft|essay|poem|story|joke|script|code|example|lesson|tutorial)\b/.test(
      req,
    ) ||
    /\b(?:what does\b[^?]*\bmean|meaning of|how do you say)\b/.test(req)
  )
    return false;
  if (
    /^(?:hi|hello|hey|namaste|hola|bonjour|thanks|thank you|gracias|merci|danke|shukriya|bye|good (?:morning|afternoon|evening))\b/.test(
      req,
    )
  )
    return false;
  return true;
}

/** Evidence that contradicts success: a changed page saying delivery
 *  failed is proof of failure, never of a send (.30.2). */
const NEGATIVE_EVIDENCE =
  /\b(?:could not|couldn't|cannot|failed|failure|error|undelivered|not delivered|delivery failed|bounced|rejected|declined|blocked|unable|went wrong|try again)\b/i;
/** Negated or historical confirmation is not confirmation (.30.3 P1-01):
 *  "Not sent to Sam", an old banner, yesterday's activity. */
const NEGATED_CONFIRMATION =
  /\b(?:not|no|never|n't)\s+(?:yet\s+|still\s+|currently\s+|now\s+)?(?:signed|logged|sent|delivered|paid|confirmed|booked|deleted|removed|released|submitted|posted|transferred|completed|successful|received|active|renewed|cancelled|canceled|unenrolled|registered)\b|\bnot\s+yet\b[^.]{0,30}\b(?:signed|logged|sent|delivered|paid|confirmed|booked|deleted|removed|completed|received)\b|\byet\s+to\s+(?:be\s+)?(?:signed|logged|sent|delivered|paid|confirmed|booked|deleted|removed|completed|received|sign|log)\b|\bstill\s+(?:not|pending|processing|signed out|logged out)\b|\b(?:previous|earlier|old|yesterday|last time|history|prior)\b[^.]{0,60}\b(?:sent|delivered|paid|confirmed|booked|deleted|payment|message|order)\b/i;
/** A later segment reversing an apparent success (.30.10): the final
 *  state wins, so "Order cancelled. Cancellation declined." and
 *  "Payment successful. Payment declined." prove nothing, while a
 *  decline BEFORE a later success ("Card declined. Payment
 *  successful…") is a recovered attempt and does not veto.
 *  Reversal is a semantic class, not a phrase list (.31 P1-01):
 *  unwinding, revocation, rescission, return of funds, inability
 *  to fulfil, an unknown recipient/address, and a still-pending
 *  review all state that the apparent final state is not final. */
const LATER_REVERSAL =
  /\b(?:declined|rejected|refused|denied|failed|failure|not approved|not completed|not confirmed|unsuccessful|reversed|reversal|voided|recalled|chargeback|rolled back|undone|reinstated|restored|resubscribed|not received|never received|cancelled|canceled|signed out|logged out|unwound|unwind|revoked|revocation|rescinded|rescind|annulled|invalidated|refunded|funds returned|money returned|returned to (?:the )?sender|payment returned|unable to (?:fulfil|fulfill|deliver|complete|process)|cannot (?:fulfil|fulfill|deliver)|could not (?:fulfil|fulfill|deliver)|address unknown|recipient unknown|unknown (?:address|recipient)|undeliverable|not deliverable|pending review|under review|on hold|held for review|suspended|expired|withdrawn by|taken back|clawed back)\b/i;
/** Reversal of a cancellation/deletion itself: the one reversal a
 *  delete/unsubscribe confirmation must still fear, since plain
 *  "cancelled/revoked" can be the deletion it asked for. */
const DELETE_REVERSAL =
  /\b(?:cancellation|cancelation|deletion|removal|unsubscribe|termination)\b[^.]{0,30}\b(?:revoked|rescinded|reversed|undone|declined|rejected|refused|denied|failed|not approved|invalidated|annulled)\b|\b(?:revoked|rescinded|reversed|undone)\b[^.]{0,30}\b(?:cancellation|cancelation|deletion|removal)\b|\b(?:reinstated|restored|resubscribed|reactivated|still active|remains active|still subscribed|still enrolled|still registered)\b/i;
export function reversalSegment(segment: string, kind?: string): boolean {
  const seg = segment.toLowerCase();
  if (kind === 'delete' || kind === 'unsubscribe') {
    if (DELETE_REVERSAL.test(seg)) return true;
    // A pending/unknown/unable state still vetoes a deletion; the
    // deletion's own vocabulary (cancelled, revoked, removed) does not.
    return /\b(?:pending review|under review|on hold|unable to|address unknown|recipient unknown|unknown (?:address|recipient)|not approved|declined|rejected|refused|denied|failed|unsuccessful)\b/.test(
      seg,
    );
  }
  return LATER_REVERSAL.test(seg) || NEGATED_CONFIRMATION.test(seg);
}
export function laterSegmentVeto(
  segments: readonly string[],
  isConfirmation: (segment: string) => boolean,
  kind?: string,
): boolean {
  // The LAST confirmation is the final state: a decline before it is
  // a recovered attempt, a decline after it reverses the success.
  let last = -1;
  segments.forEach((seg, i) => {
    if (isConfirmation(seg)) last = i;
  });
  if (last < 0) return false;
  return segments.slice(last + 1).some(seg => reversalSegment(seg, kind));
}
const INFORMATIONAL_TARGET = /\b(?:how to|help|guide|tutorial|learn|about|faq)\b/i;

const CONFIRMATION: Record<string, RegExp> = {
  order:
    /\b(?:order (?:is )?(?:confirmed|placed|complete)|thank you for your order|order confirmation|ordered successfully|purchase (?:confirmed|complete))\b/i,
  booking:
    /\b(?:booking (?:is )?(?:confirmed|complete)|reservation (?:is )?(?:confirmed|complete)|seats? (?:are )?booked|tickets? (?:are )?booked|booked successfully)\b/i,
  calendar:
    /\b(?:event (?:created|added)|appointment (?:created|added|booked)|added to (?:your |the )?calendar|calendar event created)\b/i,
  cancelOrder:
    /\b(?:order (?:#?[a-z0-9-]+\s+)?(?:was |is )?(?:cancelled|canceled)|cancellation (?:confirmed|complete)|refund (?:issued|processed|confirmed))\b/i,
  send: /\b(?:message sent|email sent|sent successfully|successfully sent|delivered|submitted successfully|application submitted|form submitted|comment posted|posted successfully|reply sent|sent to|message delivered)\b/i,
  pay: /\b(?:payment (?:successful|complete|confirmed|received)|paid successfully|successfully paid|payment done|transaction successful)\b/i,
  transfer:
    /\b(?:transfer (?:successful|complete|confirmed)|money sent|sent successfully|transaction successful|transfer done)\b/i,
  unsubscribe:
    /\b(?:unsubscribed|subscription cancelled|subscription canceled|you have been removed from|removed from (?:the )?list)\b/i,
  password: /\b(?:password (?:changed|updated|reset)|successfully changed your password|password has been changed)\b/i,
  delete:
    /\b(?:deleted|removed|erased|deactivated|account closed|successfully deleted|has been deleted|was deleted|no longer exists|spot (?:has been |was )?released|seat (?:has been |was )?(?:released|freed)|place (?:has been |was )?released|unenrolled|deregistered|dropped from|removed from|taken off|registration (?:was |is )?cancelled|registration (?:was |is )?canceled)\b/i,
  // A signed-in state proves sign-in (.30.5 P1-01); "welcome back",
  // a sign-out/log-out control, or an invitation page never does —
  // they appear on signed-out and invite surfaces too.
  signin:
    /\b(?:signed in|logged in|login successful|sign-in successful|successfully signed in|authentication successful|you are signed in)\b/i,
};

/** Segments that describe an unconfirmed/invited/review state, never a
 *  completed event (.30.5 P1-01): "Your request was not processed",
 *  "Review your membership period", "You are invited to…". */
const UNCONFIRMED_SEGMENT =
  /\b(?:not processed|not completed|not confirmed|request was not|please review|review your|you are invited|you're invited|invitation|awaiting|pending review|in progress|sign in to continue|log in to continue)\b/i;

/** Proof dated in the future cannot describe an event that already
 *  happened (.30.5 P1-01); a small clock skew is tolerated. */
const futureDated = (at: string | undefined): boolean => {
  if (!at) return false;
  const t = Date.parse(at);
  return Number.isFinite(t) && t > Date.now() + 5 * 60_000;
};

/** Segments of one evidence record: fields from different segments
 *  describe different events and must never be combined (.30.4 P1-01).
 *  "Payment successful ₹5000 to Sam. Remaining balance ₹500." contains
 *  no segment that confirms a ₹500 payment. */
export function evidenceSegments(text: string): string[] {
  return (
    text
      .toLowerCase()
      // A decimal point is not a sentence break: ₹500.00 is one amount.
      // eslint-disable-next-line no-control-regex
      .replace(/(\d)\.(\d)/g, '$1\u0001$2')
      // A date comma is not a segment break: "Jan 12, 2026" is one date.
      .replace(/(\d),\s+(\d{4}\b)/g, '$1 $2')
      // Commas and "and" separate events too (.30.9): "Payment
      // successful $50, Sam was notified" and "Order confirmed and
      // red notebook added to cart" must never combine fields from
      // two clauses into one confirmed event.
      .split(/[.;\n]+|,\s+|\s+\band\b\s+/)
      // eslint-disable-next-line no-control-regex
      .map(x => x.replace(/\u0001/g, '.'))
      .map(x => x.trim())
      .filter(Boolean)
  );
}
const SUGGESTION_SEGMENT =
  /\b(?:send|transfer|pay|book|order|make) another\b|\byou can\b|\bclick (?:to|here)\b|\bwill be (?:sent|paid|booked|delivered)\b|\bwould you like\b|\bsearch results\b/;
const escRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Whole-word token match: blue ≠ blueberry; notebooks = notebook. */
export const wordIn = (segment: string, token: string): boolean =>
  new RegExp(`\\b${escRe(token.toLowerCase())}(?:e?s)?\\b`).test(segment);

/**
 * Whether page-mutation evidence proves an effect (.30.4 P1-01): one
 * segment of the evidence must carry the confirmation AND every bound
 * field (exact amount, currency, recipient, reference, product tokens)
 * together — the same confirmed event. A balance, a pending record, a
 * suggestion to act again, or a different recipient in another segment
 * proves nothing. Confirmation in the clicked label never counts.
 */
/**
 * Evidence causality (.30.8 P0-01): only added/new diff content can
 * prove an effect. Removed lines ("- Message sent to Sam") and the
 * old value in "(was: …)" describe the state BEFORE the action —
 * navigating to a Sent folder or billing history, or a confirmation
 * disappearing, must never mint send/pay proof. Applied at minting
 * (loop) and again in the matcher for stored records.
 */
export function sanitizeEvidenceText(text: string): string {
  return (text ?? '')
    .split(/\n/)
    .filter(line => !/^\s*[-−](?![0-9])\s*/.test(line))
    .map(line => line.replace(/^\s*\+\s/, '').replace(/\(was:[^)]*\)/gi, ' '))
    .join('\n');
}

/** Tools that only move/look: their page state is pre-existing, never
 *  a mutation they caused (.30.8 P0-01). */
export const NON_MUTATING_EVIDENCE_TOOLS = new Set([
  'navigate',
  'scroll',
  'hover',
  'tabs',
  'snapshot',
  'find',
  'read',
  'screenshot',
  'wait',
]);

/** Reveal/navigation targets (.30.9): clicking Sent/Billing/
 *  Transactions/Search, typing in a search box, or pressing Enter
 *  reveals pre-existing state; it never causes the effect, however
 *  confirmatory the revealed text reads. */
export function isRevealTarget(tool: string, target: string): boolean {
  const label = `${tool} ${target}`.toLowerCase();
  if (tool === 'press' && /\bkey\s*"(?:enter|escape|esc|tab|arrow\w*)"/.test(label)) return true;
  if (['set', 'fill', 'type'].includes(tool) && /\b(?:search|filter|find)\b/.test(label)) return true;
  if (
    tool === 'click' &&
    /"(?:sent|inbox|billing(?: history)?|transactions?|transaction history|history|search|filter|sort|view|details|show(?: more)?|expand|activity|receipts?|orders?|bookings?|all mail|spam|trash|drafts?)"/.test(
      label,
    )
  )
    return true;
  if (tool === 'click' && /\b(?:billing|transactions?|search results?)\b/.test(label)) return true;
  return false;
}

/** Segment-level vetoes (.30.9): example/sample/demo/conditional/
 *  question/future/relative-date/removed/before segments describe
 *  something other than a completed event in this run. */
export function vetoedEvidenceSegment(segment: string): boolean {
  // A URL query string is not a question (.30.9 journey): strip URLs
  // before the question veto.
  if (
    segment
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/\S+\?\S+/g, ' ')
      .includes('?')
  )
    return true;
  if (/^\s*(?:example|sample|demo|preview|mock|fixture|test data|illustration)\b/.test(segment)) return true;
  if (/\b(?:example|sample|demo|preview|mock)\s*:/.test(segment)) return true;
  if (/^\s*(?:if|when|once|after you|before you)\b/.test(segment)) return true;
  if (
    /\b(?:tomorrow|next (?:week|month|year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|in \d+ (?:days?|weeks?|hours?))\b/.test(
      segment,
    )
  )
    return true;
  if (/\b\d+ (?:days?|weeks?|months?|hours?) ago\b/.test(segment)) return true;
  if (/\blast (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(segment)) return true;
  if (/^\s*(?:removed|before|previously|prior|old)\s*[:-]/.test(segment)) return true;
  if (
    /\b(?:will be|going to be|scheduled to|to be) (?:sent|paid|booked|delivered|confirmed|deleted|renewed)\b/.test(
      segment,
    )
  )
    return true;
  return false;
}

/** Whole-record final-state veto (.30.9): a later reversal in the
 *  same record wins — voided/recalled/resubscribed/restored/
 *  not-received/unsuccessful, or "then cancelled" after a success. */
export function finalStateVeto(text: string, kind?: string): boolean {
  const lower = text.toLowerCase();
  if (kind === 'delete' || kind === 'unsubscribe') {
    // Ordered segment vetoes judge delete reversals: a declined
    // cancellation before a later confirmed one is a recovered
    // attempt, so no whole-record veto here.
  } else if (
    /\b(?:voided|recalled|resubscribed|restored|not received|unsuccessful|delivery unsuccessful|payment unsuccessful|unwound|rescinded|annulled|invalidated|funds returned|money returned|returned to (?:the )?sender|unable to (?:fulfil|fulfill)|address unknown|recipient unknown|unknown (?:address|recipient)|pending review|under review)\b/.test(
      lower,
    )
  )
    return true;
  if (
    /\bthen\s+(?:cancelled|canceled|voided|recalled|restored|resubscribed|refunded|reversed|undone|revoked|rescinded|unwound)\b/.test(
      lower,
    )
  )
    return true;
  if (kind && !['delete', 'unsubscribe'].includes(kind) && /\b(?:cancelled|canceled)\b/.test(lower)) return true;
  return false;
}

export function pageEvidenceSupports(
  kind:
    'send' | 'delete' | 'order' | 'booking' | 'calendar' | 'pay' | 'transfer' | 'unsubscribe' | 'password' | 'signin',
  target: string | undefined,
  page: readonly PageEvidence[],
  tokens: readonly string[] = [],
  recipient?: string,
  reference?: string,
  amount?: string,
  currency?: string,
): boolean {
  return page.some(ev => {
    if (ev.consumed || futureDated(ev.at)) return false;
    // Causality: a navigation/scroll/hover/read cannot have caused a
    // send/pay/order/booking/delete — the confirmation it shows
    // pre-existed. A hand-over snapshot is the exception: the user
    // did the step, the snapshot judges what it shows.
    if (NON_MUTATING_EVIDENCE_TOOLS.has(ev.tool) && !/handover/.test(ev.target)) return false;
    const label = `${ev.tool} ${ev.target}`.toLowerCase();
    if (INFORMATIONAL_TARGET.test(label)) return false;
    if (isRevealTarget(ev.tool, ev.target)) return false;
    const cleanEvidence = sanitizeEvidenceText(ev.evidence);
    const segments = evidenceSegments(cleanEvidence);
    // Ordered final state (.30.10): a declined/rejected/failed/
    // reversed segment AFTER an apparent confirmation vetoes the
    // record; the same words before a later success do not.
    const confirmRe = kind === 'delete' && target === 'order' ? CONFIRMATION.cancelOrder : CONFIRMATION[kind];
    if (laterSegmentVeto(segments, seg => confirmRe.test(seg) && !NEGATED_CONFIRMATION.test(seg), kind)) return false;
    // Final-state contradiction veto (.30.7 P1-02): a record that
    // also says the event was reversed/undone/expired, or that the
    // target is unavailable, does not prove the event — segments of
    // one record describe one final state, and the later state wins.
    if (
      finalStateVeto(cleanEvidence, kind) ||
      /\b(?:reversed|reversal|undone|undo|reinstated|rolled back|chargeback)\b/.test(cleanEvidence.toLowerCase()) ||
      // Final-state vetoes (.30.8 P0-11): refunded money is not a
      // payment, a pending cancellation is not cancelled, a scheduled
      // delivery is not delivered, another/guest account is not you.
      (kind !== 'delete' && /\brefunded\b/.test(cleanEvidence.toLowerCase())) ||
      /\b(?:cancellation pending|pending cancellation|cancel(?:lation)? (?:is )?pending|refund pending)\b/.test(
        cleanEvidence.toLowerCase(),
      ) ||
      /\b(?:scheduled delivery|delivery scheduled|scheduled for delivery|out for delivery)\b/.test(
        cleanEvidence.toLowerCase(),
      ) ||
      (kind === 'signin' &&
        /\b(?:still signed out|still logged out|session expired|signed out|sign in to continue|log in to continue|signed in as guest|guest account|different account|another account|someone else's account)\b/.test(
          cleanEvidence.toLowerCase(),
        )) ||
      segments.some(seg => /\b(?:unavailable|out of stock|sold out)\b/.test(seg) && tokens.some(t => wordIn(seg, t)))
    )
      return false;
    // Whole-record amount ambiguity (.30.9): comma/and segment
    // splitting must not launder a balance or unlabelled second
    // amount into a separate segment that no longer contradicts
    // the payment. A fee/tax-labelled extra stays allowed.
    if (amount) {
      const amountValue = Number(amount);
      for (const seg of segments) {
        if (!/(?:₹|\$|€|£|\bbalance\b|\bremaining\b|\bfee\b|\btax\b)/.test(seg)) continue;
        const segAmounts = [...seg.replace(/,/g, '').matchAll(/\d+(?:\.\d+)?/g)].map(m => ({
          value: Number(m[0]),
          at: m.index ?? 0,
          len: m[0].length,
        }));
        for (const a of segAmounts) {
          if (a.value === amountValue) continue;
          const before = seg.slice(Math.max(0, a.at - 24), a.at);
          const after = seg.slice(a.at + a.len, a.at + a.len + 16);
          const feeLabelled =
            /\b(?:fee|tax|gst|vat)\b|service charge/.test(before) || /^[\s₹$€£\d.]*(?:fee|tax|gst|vat)\b/.test(after);
          if (!feeLabelled) return false;
        }
      }
    }
    // A stated subject line is part of the same message event
    // (.30.5 P1-01): it must not contradict the requested content.
    const subjectSegments = segments
      .map(seg => /\b(?:subject|attachment|attached file|re)\s*[:-]\s*(.+)$/.exec(seg)?.[1])
      .filter((s): s is string => !!s);
    // Contradiction in the same record fails closed: the exact
    // reference still pending beside a cancellation of another one.
    if (
      reference &&
      segments.some(
        seg =>
          (seg.match(/[a-z0-9]+(?:-[a-z0-9]+)*/gi) ?? []).some(r => r.toLowerCase() === reference.toLowerCase()) &&
          /\b(?:pending|processing|not yet|in progress)\b/.test(seg),
      )
    )
      return false;
    return segments.some(segment => {
      if (vetoedEvidenceSegment(segment)) return false;
      // Confirmation and reversal in one segment (.31 P1-01):
      // "payment successful but funds returned" is not a payment.
      if (reversalSegment(segment, kind)) return false;
      // Owner binding (.30.9): another person's sign-in/account is
      // not yours — "Signed in as Maya", "Maya's account deleted".
      if (/\b(?:signed in|logged in) as\s+(?!you\b|me\b)(?![a-z0-9._%+-]+@)[a-z]/.test(segment)) return false;
      const possessive = /\b([a-z]{2,30})'s\s+(?:account|profile|subscription|plan|membership|order|booking)\b/.exec(
        segment,
      );
      if (possessive && !['my', 'your', 'his', 'her', 'their', 'our'].includes(possessive[1])) return false;
      // Weekday binding (.30.9): a stated weekday that is not a
      // bound token is a different day ("sent on Monday", booking
      // confirmed Saturday for a Friday request).
      const weekday = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.exec(segment)?.[1];
      if (weekday && !tokens.some(t => t.toLowerCase() === weekday) && kind !== 'calendar') return false;
      // Historical confirmation is not a current event (.30.7):
      // "Message sent to Sam yesterday", "Membership paused last
      // month, now active", "Last session: signed in successfully".
      if (
        /\b(?:yesterday|last (?:week|month|year|session|time)|previous(?:ly)?|earlier|prior session|history|this morning|this afternoon)\b/.test(
          segment,
        )
      )
        return false;
      // Explicit past date (.30.8 P0-11): "Payment successful 12 Dec
      // 2024" is history, not this run's event. A date in the current
      // year with no year stated is left to the since-binding.
      const dated =
        /\b(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{4})\b/.exec(segment) ??
        /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})\b/.exec(segment);
      if (dated) {
        // Explicit date (.30.9): a confirmation dated any day other
        // than today is history or future, not this run's event —
        // except booking/calendar, where the date is the event day.
        const months: Record<string, number> = {
          jan: 0,
          feb: 1,
          mar: 2,
          apr: 3,
          may: 4,
          jun: 5,
          jul: 6,
          aug: 7,
          sep: 8,
          oct: 9,
          nov: 10,
          dec: 11,
        };
        const dayFirst = /^\d/.test(dated[0]);
        const when = new Date(
          Number(dated[3]),
          months[dayFirst ? dated[2] : dated[1]],
          Number(dayFirst ? dated[1] : dated[2]),
        );
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (!['booking', 'calendar'].includes(kind) && when.getTime() !== today.getTime()) return false;
        if (Number(dated[3]) < new Date().getFullYear()) return false;
      }
      const numericDate =
        /\b(\d{4})-(\d{1,2})-(\d{1,2})\b/.exec(segment) ?? /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(segment);
      if (numericDate && !['booking', 'calendar'].includes(kind)) {
        const iso = numericDate[1].length === 4;
        const when = new Date(
          Number(iso ? numericDate[1] : numericDate[3]),
          Number(iso ? numericDate[2] : numericDate[2]) - 1,
          Number(iso ? numericDate[3] : numericDate[1]),
        );
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        if (when.getTime() !== today.getTime()) return false;
      }
      if (NEGATIVE_EVIDENCE.test(segment)) return false;
      if (NEGATED_CONFIRMATION.test(segment)) return false;
      if (UNCONFIRMED_SEGMENT.test(segment)) return false;
      if (SUGGESTION_SEGMENT.test(segment)) return false;
      if (/\b(?:are you sure|confirm (?:deletion|delete|payment|transfer)|do you want to)\b/.test(segment))
        return false;
      if (
        kind === 'signin' &&
        (/\b(?:signed out|not signed in|not logged in|sign in to continue|log in to continue|invited|invitation|welcome back|session expired)\b/.test(
          segment,
        ) ||
          // Another person's sign-in is not yours (.30.7 P1-02).
          /\b(?:colleague|teammate|another user|other user|admin|someone else)\b[^.]{0,40}\b(?:signed in|logged in)\b/.test(
            segment,
          ) ||
          // "Sam signed in" is Sam, not you (.30.8 P0-11).
          (/^\s*([a-z]{2,30})\s+(?:is\s+)?(?:signed in|logged in)\b/.test(segment) && !/^\s*(?:you|i)\b/.test(segment)))
      )
        return false;
      const confirmation = kind === 'delete' && target === 'order' ? CONFIRMATION.cancelOrder : CONFIRMATION[kind];
      if (!confirmation.test(segment)) return false;
      if (reference) {
        const refs = (segment.match(/[a-z0-9]+(?:-[a-z0-9]+)*/gi) ?? []).filter(r => /\d/.test(r) && r.length >= 3);
        if (!refs.some(r => r.toLowerCase() === reference.toLowerCase())) return false;
        if (new Set(refs.map(r => r.toLowerCase())).size > 1) return false;
      }
      if (recipient) {
        // Full-name recipient binds exactly (.30.9): Mary Jane is
        // not Mary Smith, and a bare "Mary" does not prove her.
        if (recipient.includes(' ')) {
          if (!segment.includes(recipient)) return false;
          const toPhrase = /\bto\s+([a-z]{2,30}(?:\s+[a-z]{2,30})?)\b/.exec(segment)?.[1];
          if (toPhrase && toPhrase !== recipient) return false;
        } else if (!wordIn(segment, recipient)) return false;
        const toNames = [...segment.matchAll(/\bto\s+([a-z]{2,30})(?:\s+and\s+([a-z]{2,30}))?\b/g)].flatMap(m =>
          [m[1], m[2]].filter((n): n is string => !!n),
        );
        if (toNames.length && !recipient.includes(' ') && !toNames.includes(recipient)) return false;
        // Direction binds (.30.5 P1-01): "Payment successful ₹500
        // from Sam" is money arriving from Sam, not paid to Sam.
        // "from your account to Sam" names both directions and passes.
        if (
          new RegExp(`\\bfrom\\s+${escRe(recipient)}\\b`).test(segment) &&
          !new RegExp(`\\bto\\s+${escRe(recipient)}\\b`).test(segment)
        )
          return false;
      }
      const amountToken = amount ?? tokens.find(t => /^\d+(?:\.\d+)?$/.test(t));
      if (amountToken) {
        const amounts = [...segment.replace(/,/g, '').matchAll(/\d+(?:\.\d+)?/g)].map(m => ({
          value: Number(m[0]),
          at: m.index ?? 0,
          len: m[0].length,
        }));
        // A label binds only the amount it sits next to: "fee ₹5"
        // before it or "₹5 fee" immediately after it — a fee elsewhere
        // in the segment does not relabel the payment amount.
        const labelled = (a: { at: number; len: number }, re: RegExp) =>
          re.test(segment.slice(Math.max(0, a.at - 20), a.at)) ||
          // Amount offsets come from the comma-stripped segment, so
          // the after-slice may still carry the amount's last digits.
          new RegExp(`^[\\s₹$€£\\d.]*(?:${re.source})`).test(segment.slice(a.at + a.len, a.at + a.len + 16));
        const exact = amounts.filter(
          a =>
            a.value === Number(amountToken) &&
            !labelled(
              a,
              /\b(?:balance|remaining|fee|tax|limit|reference|ref|id|invoice no|order no|txn|transaction id)\b/,
            ),
        );
        if (!exact.length) return false;
        // A second amount is allowed only when it is explicitly a
        // fee/tax (.30.5 P1-01): "₹500 to Sam, fee ₹5" is one payment;
        // a balance or an unlabelled second amount stays ambiguous.
        const extras = amounts.filter(a => a.value !== Number(amountToken));
        if (extras.some(a => !labelled(a, /\b(?:fee|tax|gst|vat)\b|service charge/))) return false;
        if (extras.some(a => labelled(a, /\b(?:balance|remaining|limit)\b/))) return false;
      }
      if (currency) {
        const markers: Record<string, RegExp> = {
          INR: /₹|\brs\.?\b|\binr\b|rupees?/,
          USD: /\$|\busd\b|dollars?/,
          EUR: /€|\beur\b|euros?/,
          GBP: /£|\bgbp\b|pounds?/,
        };
        const marker = markers[currency.toUpperCase()];
        if (marker && !marker.test(segment)) return false;
        // Any other currency marker vetoes (.30.8 P0-11): INR is
        // never proved by "$500", mixed or not.
        for (const [code, re] of Object.entries(markers))
          if (code !== currency.toUpperCase() && re.test(segment)) return false;
      }
      if (kind === 'delete' && target && target !== 'other' && target !== 'order') {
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
        const named =
          (synonyms[target] ?? [target]).some(w => wordIn(segment, w)) ||
          (synonyms[target] ?? [target]).some(w => label.includes(w));
        if (!named) return false;
      }
      const wordTokens = tokens.filter(t => !/^\d+(?:\.\d+)?$/.test(t));
      if (kind === 'send') {
        // Content binds by contradiction (.30.5 P1-01): a bare
        // "Message sent to Sam" still proves (existing convention),
        // but a stated subject/about naming something else — and
        // never the requested content — is a different message.
        if (!wordTokens.length) return true;
        if (wordTokens.some(t => wordIn(segment, t))) return true;
        if (subjectSegments.some(s => wordTokens.some(t => wordIn(s, t)))) return true;
        if (subjectSegments.length) return false;
        // Descriptor contradiction (.30.9): "Picnic message sent to
        // Sam" names a different message than the requested invoice.
        const descriptor = /^\s*([a-z]{3,30})\s+(?:message|email)\s+(?:sent|delivered)\b/.exec(segment)?.[1];
        if (
          descriptor &&
          !['your', 'the', 'this', 'that', 'new', 'message', 'email'].includes(descriptor) &&
          !wordTokens.some(t => wordIn(descriptor, t))
        )
          return false;
        const about = /\babout\s+([a-z][a-z ]{0,40})$/.exec(segment)?.[1];
        if (about && !wordTokens.some(t => wordIn(about, t))) return false;
        return true;
      }
      // Stored sign-in obligations may carry generic tokens ("sign");
      // they never block a genuine signed-in segment (.30.5 P1-01).
      const boundTokens =
        kind === 'signin'
          ? wordTokens.filter(
              t => !['sign', 'signin', 'login', 'log', 'authenticate', 'account', 'dashboard', 'welcome'].includes(t),
            )
          : kind === 'delete'
            ? wordTokens.filter(
                t => !['cancel', 'delete', 'remove', 'erase', 'order', 'account', 'subscription', 'watch'].includes(t),
              )
            : wordTokens;
      return boundTokens.every(t => wordIn(segment, t) || (kind === 'delete' && label.includes(t)));
    });
  });
}

const VERB_SYNONYMS: Record<string, string[]> = {
  save: ['saved', 'downloaded', 'stored'],
  email: ['emailed', 'sent', 'delivered'],
  message: ['messaged', 'sent', 'delivered'],
  add: ['added', 'created', 'scheduled'],
  'log in': ['logged in', 'signed in'],
  'sign in': ['signed in', 'logged in'],
  log: ['logged'],
  watch: ['watching', 'active', 'created'],
  alert: ['alerting', 'active', 'created'],
  deliver: ['delivered', 'sent'],
  run: ['ran', 'executed', 'completed'],
  forward: ['forwarded', 'sent'],
  share: ['shared', 'sent'],
  reply: ['replied', 'sent'],
  download: ['downloaded', 'saved'],
  export: ['exported', 'saved'],
  upload: ['uploaded'],
  install: ['installed'],
  enable: ['enabled', 'active'],
  disable: ['disabled'],
  create: ['created'],
  set: ['set up', 'created', 'active'],
  invite: ['invited', 'sent'],
  move: ['moved', 'rescheduled'],
  reschedule: ['rescheduled', 'moved'],
  change: ['change', 'changed', 'updated', '変更しました', '已更改', '已修改'],
  update: ['updated', 'changed'],
  remove: ['removed', 'deleted', 'released', 'freed', 'unenrolled', 'deregistered', 'withdrawn', 'dropped'],
  drop: ['dropped', 'removed', 'released', 'unenrolled', 'deregistered'],
  unenroll: ['unenrolled', 'removed', 'released'],
  deregister: ['deregistered', 'removed', 'released'],
  // Conjugated/infinitive action verbs in the modal languages bind
  // to the English completion word the evidence states (.30.10).
  cancela: ['cancelled', 'canceled'],
  cancelar: ['cancelled', 'canceled'],
  renueva: ['renewed'],
  renovar: ['renewed'],
  envía: ['sent', 'delivered'],
  envia: ['sent', 'delivered'],
  enviar: ['sent', 'delivered'],
  reserva: ['booked', 'reserved'],
  reservar: ['booked', 'reserved'],
  paga: ['paid'],
  pagar: ['paid'],
  borra: ['deleted', 'removed'],
  elimina: ['deleted', 'removed'],
  archiva: ['archived'],
  publica: ['published'],
  guarda: ['saved'],
  descarga: ['downloaded', 'saved'],
  annule: ['cancelled', 'canceled'],
  annuler: ['cancelled', 'canceled'],
  envoie: ['sent', 'delivered'],
  envoyer: ['sent', 'delivered'],
  réserve: ['booked', 'reserved'],
  renouveler: ['renewed'],
  supprime: ['deleted', 'removed'],
  stornieren: ['cancelled', 'canceled'],
  kündigen: ['cancelled', 'canceled'],
  senden: ['sent', 'delivered'],
  buchen: ['booked', 'reserved'],
  löschen: ['deleted', 'removed'],
  bezahlen: ['paid'],
  verlängern: ['renewed'],
  hata: ['removed', 'deleted', 'released', 'freed', 'unenrolled', 'deregistered', 'dropped'],
  nikal: ['removed', 'released', 'unenrolled', 'deregistered'],
  mita: ['deleted', 'removed'],
  quita: ['removed', 'deleted', 'released', 'unenrolled'],
  quitas: ['removed', 'deleted', 'released', 'unenrolled'],
  cancelas: ['cancelled', 'canceled'],
  erneuere: ['renewed'],
  erneuern: ['renewed'],
  envíalo: ['sent', 'delivered'],
  envialo: ['sent', 'delivered'],
  erase: ['erased', 'deleted'],
  call: ['called'],
  text: ['texted', 'sent'],
  tell: ['told', 'sent'],
  give: ['given', 'delivered', 'sent'],
  cancel: ['cancel', 'cancelled', 'canceled', '已经取消', '取消了'],
  claim: ['claim', 'claimed', 'refund'],
  withdraw: ['withdraw', 'withdrawn'],
  renew: ['renew', 'renewed', 'extended', 'active'],
  resume: ['resume', 'resumed', 'reactivated', 'restarted', 'active'],
  restart: ['restart', 'restarted', 'resumed', 'reactivated', 'active'],
  reactivate: ['reactivate', 'reactivated', 'resumed', 'active'],
  redeem: ['redeem', 'redeemed', 'applied'],
  upgrade: ['upgrade', 'upgraded'],
  publish: ['publish', 'published', 'live'],
  post: ['post', 'posted', 'published'],
  book: ['book', 'booked', 'reserved', 'confirmed'],
  'check in': ['checked in', 'check-in complete', 'checked-in'],
  'check out': ['checked out', 'checkout complete', 'checked-out'],
  rsvp: ['rsvp', 'attending', 'registered', 'confirmed'],
  pause: ['pause', 'paused'],
  archive: ['archive', 'archived'],
  remember: ['remember', 'stored', 'saved', 'memory'],
  use: ['use', 'used', 'set', 'entered', 'applied'],
  continue: ['continue', 'continued', 'resumed', 'completed', 'done'],
  proceed: ['proceed', 'proceeded', 'continued', 'completed', 'done'],
  kar: ['done', 'completed', 'kar diya', 'ho gaya'],
  karo: ['done', 'completed', 'kar diya', 'ho gaya'],
  bhej: ['sent', 'delivered'],
  bhejna: ['sent', 'delivered'],
  band: ['closed', 'cancelled', 'canceled', 'band'],
  बदल: ['change', 'changed', 'updated'],
  भेज: ['sent', 'delivered'],
  हटा: ['deleted', 'removed', 'released', 'unenrolled'],
  बंद: ['closed', 'cancelled', 'canceled'],
  खोल: ['opened', 'open'],
  खरीद: ['bought', 'purchased', 'ordered'],
  बुक: ['booked', 'reserved'],
  रद्द: ['cancelled', 'canceled'],
  जमा: ['submitted', 'deposited'],
  निकाल: ['withdrawn', 'removed', 'released', 'unenrolled'],
  भर: ['filled', 'paid'],
  कर: ['done', 'completed'],
};
const NAV_VERBS = new Set([
  'open',
  'go',
  'visit',
  'navigate',
  'scroll',
  'click',
  'press',
  'select',
  'choose',
  'play',
  'zoom',
  'hover',
  'fill',
  'type',
  'enter',
]);
const foldAccents = (w: string): string => w.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
const stemOf = (w: string) =>
  foldAccents(w.toLowerCase())
    // Romance participles (.30.6): cambiada/remarcado share the
    // infinitive stem once the participle ending is off; a French
    // -é folds to -e and strips like an English final e.
    .replace(/(?:ados|adas|ado|ada|idos|idas|ido|ida|atos|atas|ato|ata)$/, '')
    .replace(/(?:ing|ed|es|s|e)$/, '');
const stemMatch = (word: string, candidate: string): boolean => {
  const a = stemOf(word);
  const b = stemOf(candidate);
  if (a === b) return a.length >= 2;
  if (a.length < 3 || b.length < 3) return false;
  if (a.startsWith(b) || b.startsWith(a)) return true;
  // Strong-verb participles share a long stem but neither form is a
  // prefix of the other (verschieben/verschoben, spostare/spostato).
  let common = 0;
  while (common < Math.min(a.length, b.length) && a[common] === b[common]) common++;
  return common >= 6;
};
const segmentWords = (segment: string): string[] =>
  // eslint-disable-next-line no-misleading-character-class
  segment.split(/[^a-z0-9à-ÿœß\u0900-\u097F]+/i).filter(Boolean);
const verbIn = (segment: string, verb: string): boolean => {
  const candidates = [verb, ...(VERB_SYNONYMS[verb] ?? [])];
  const words = segmentWords(segment);
  return candidates.some(c => (c.includes(' ') ? segment.includes(c) : words.some(w => stemMatch(w, c))));
};
/**
 * Completed-state verb (.30.5 P1-01): the segment must state the
 * outcome, not merely name the action. A button/imperative form
 * ("Renew membership", "Check in for your flight", a click target
 * label) never proves; a past/participle/state form of the verb or a
 * synonym ("renewed", "checked in", "active"), or a strong
 * confirmation marker beside the verb ("RSVP confirmed", "refund
 * issued"), does.
 */
const STATE_WORDS = new Set([
  'active',
  'live',
  'attending',
  'open',
  'complete',
  'done',
  'successful',
  'withdrawn',
  'sent',
  'paid',
]);
const CONFIRMATION_MARKER =
  /\b(?:successfully|confirmed|complete|completed|done|issued|active|live|attending|registered|confirmée?|confirmado|confirmada|bestätigt|erledigt|terminé|completado|hecho|listo|pronto|feito)\b/;
const completedVerbIn = (segment: string, verb: string): boolean => {
  const candidates = [verb, ...(VERB_SYNONYMS[verb] ?? [])];
  // A multiword synonym states completion ("checked in"); the
  // multiword verb itself ("check in") is the imperative form.
  if (candidates.some(c => c !== verb && c.includes(' ') && segment.includes(c))) return true;
  const words = segmentWords(segment);
  if (
    words.some(
      w =>
        // Completed-state endings across the modal languages (.30.6):
        // EN -ed/-en, FR -é(e)(s), ES/PT -ado/-ada/-ido/-ida,
        // IT -ato/-ata, DE ge-…-t. Infinitives (-er/-ar/-en after a
        // modal, -are) never match: naming the action is not doing it.
        (/(?:ed|en|é|ée|és|ées|ados|adas|ado|ada|idos|idas|ido|ida|atos|atas|ato|ata)$/.test(w) ||
          /^ge[a-zà-ÿß]+t$/.test(w) ||
          STATE_WORDS.has(w)) &&
        // The verb's own infinitive/imperative form never proves,
        // however it ends ("Termin verschieben", "open the page");
        // a synonym's past form ("used", "checked in" parts) does.
        candidates.some((c, i) => !c.includes(' ') && (i > 0 || w !== c || STATE_WORDS.has(w)) && stemMatch(w, c)),
    )
  )
    return true;
  return CONFIRMATION_MARKER.test(segment) && verbIn(segment, verb);
};

/**
 * Generic-action proof (.30.4 P1-01): the proof record must name the
 * requested verb (or a synonym) and an object token in one segment.
 * A watch-create receipt does not prove "pause my membership"; a
 * save receipt does not prove "archive this conversation"; a search
 * results page proves nothing. Navigation/click verbs are proved by
 * the dispatched page reaction itself, bound to an object token.
 */
export function genericActionProved(effect: RequestedEffect, proofText: string, tool?: string): boolean {
  const verb = (effect.verb ?? effect.tokens?.[0] ?? '').toLowerCase();
  if (!verb) return false;
  const stop = new Set([
    'yes',
    'for',
    'the',
    'this',
    'that',
    'with',
    'from',
    'please',
    'once',
    'more',
    'again',
    'both',
    'all',
  ]);
  const objects = (effect.tokens ?? []).filter(t => t !== verb && t.length >= 3 && !stop.has(t));
  if (/\b(?:reversed|reversal|undone|reinstated|rolled back)\b/i.test(proofText)) return false;
  const cancelOrDeleteVerb =
    ['cancel', 'delete', 'unsubscribe', 'suspend', 'expire', 'withdraw', 'revoke', 'refund', 'void', 'recall'].includes(
      verb,
    ) || (VERB_SYNONYMS[verb] ?? []).some(x => ['cancelled', 'canceled', 'deleted', 'removed'].includes(x));
  if (finalStateVeto(proofText, cancelOrDeleteVerb ? 'delete' : 'action')) return false;
  // Vague verb with no object/context (.30.9): a bare "do it" names
  // nothing checkable, so no generic receipt/segment proves it; the
  // specific obligation it pointed at must carry its own proof.
  if (['do', 'handle', 'complete', 'finish', 'process'].includes(verb) && !objects.length) return false;
  // Causality (.30.8 P0-01): navigation/scroll/hover/read evidence is
  // pre-existing state; it proves only a navigation verb itself.
  if (tool && NON_MUTATING_EVIDENCE_TOOLS.has(tool) && !NAV_VERBS.has(verb)) return false;
  const proofSegments = evidenceSegments(sanitizeEvidenceText(proofText));
  // Ordered final state (.30.10), same rule as page evidence.
  if (
    laterSegmentVeto(
      proofSegments,
      seg => completedVerbIn(seg, verb) && !NEGATED_CONFIRMATION.test(seg),
      cancelOrDeleteVerb ? 'delete' : 'action',
    )
  )
    return false;
  return proofSegments.some(segment => {
    if (vetoedEvidenceSegment(segment)) return false;
    // Confirmation and reversal in one segment (.31 P1-01).
    if (reversalSegment(segment, cancelOrDeleteVerb ? 'delete' : 'action')) return false;
    if (/\b(?:signed in|logged in) as\s+(?!you\b|me\b)(?![a-z0-9._%+-]+@)[a-z]/.test(segment)) return false;
    // Offer recipient binds (.30.9): proof naming a different
    // recipient never settles the affirmed offer.
    if (effect.recipient) {
      if (effect.recipient.includes(' ')) {
        if (!segment.includes(effect.recipient)) return false;
      } else if (!wordIn(segment, effect.recipient)) return false;
      const toNames = [...segment.matchAll(/\bto\s+([a-z]{2,30})(?:\s+and\s+([a-z]{2,30}))?\b/g)].flatMap(m =>
        [m[1], m[2]].filter((n): n is string => !!n),
      );
      if (toNames.length && !effect.recipient.includes(' ') && !toNames.includes(effect.recipient)) return false;
    }
    if (/\b(?:yesterday|last (?:week|month|year|session|time)|previous(?:ly)?|earlier|prior session)\b/.test(segment))
      return false;
    // Opposite final state (.30.7): "Membership paused last month,
    // now active" — a now-active segment cannot prove pause, and a
    // now-paused/cancelled segment cannot prove renew/resume.
    if (verb === 'pause' && /\bnow active\b/.test(segment)) return false;
    if (
      ['renew', 'resume', 'restart', 'reactivate'].includes(verb) &&
      /\bnow (?:paused|cancelled|canceled|inactive)\b/.test(segment)
    )
      return false;
    if (NEGATIVE_EVIDENCE.test(segment) || NEGATED_CONFIRMATION.test(segment)) return false;
    if (UNCONFIRMED_SEGMENT.test(segment)) return false;
    if (SUGGESTION_SEGMENT.test(segment) || INFORMATIONAL_TARGET.test(segment)) return false;
    if (/^no change\b/.test(segment)) return false;
    // Every bound object token (.30.9): one shared word never
    // settles a multi-object action ("renew Netflix plan" is not
    // proved by "Plan renewed"). Navigation verbs keep some-token:
    // the page reaction itself is the proof there. A token stated in
    // another language binds to its English evidence word (.30.10):
    // "suscripción" is proved by "subscription cancelled", never by
    // an unrelated cancellation naming none of the bound objects.
    const TOKEN_ALIASES: Record<string, string[]> = {
      suscripción: ['subscription'],
      suscripcion: ['subscription'],
      abonnement: ['subscription'],
      reserva: ['booking', 'reservation'],
      réservation: ['booking', 'reservation'],
      cita: ['appointment'],
      'rendez-vous': ['appointment'],
      termin: ['appointment'],
      cuenta: ['account'],
      compte: ['account'],
      pedido: ['order'],
      commande: ['order'],
      correo: ['email'],
      mensaje: ['message'],
      archivo: ['file'],
      informe: ['report'],
      membresía: ['membership'],
      membresia: ['membership'],
      naam: ['name'],
      workshop: ['workshop'],
      abo: ['subscription'],
      taller: ['workshop'],
      lista: ['list', 'roster'],
    };
    const tokenIn = (t: string) =>
      wordIn(segment, t) || segment.includes(t) || (TOKEN_ALIASES[t] ?? []).some(a => wordIn(segment, a));
    // Removal/release (.30.10): "Your spot has been released" names
    // no workshop, yet it is exactly the receipt a roster removal
    // produces. A removal completion beside a spot/seat/place/
    // roster/list/registration noun (or a bound token) proves; a
    // removal of something else ("File removed") names neither.
    const removalVerb = [
      'remove',
      'drop',
      'unenroll',
      'deregister',
      'withdraw',
      'hata',
      'nikal',
      'mita',
      'quita',
      'quitas',
      'हटा',
      'निकाल',
    ].includes(verb);
    const objectOk =
      !objects.length ||
      (removalVerb
        ? objects.some(tokenIn) ||
          /\b(?:spot|seat|place|roster|list|registration|enrollment|enrolment|unenrolled|deregistered|unsubscribed|membership)\b/.test(
            segment,
          )
        : NAV_VERBS.has(verb)
          ? objects.some(t => wordIn(segment, t))
          : objects.every(tokenIn));
    if (NAV_VERBS.has(verb)) return objectOk && (verbIn(segment, verb) || objects.some(t => wordIn(segment, t)));
    // Vague verbs (.30.8 P0-03): "do/handle/proceed/continue" name no
    // checkable effect, so proof must at least be a completed-state
    // segment bound to the object tokens carried ("handle the
    // refund" needs a refund completion, not any heading and never a
    // read). With no object, a completion marker is still required —
    // a bare heading proves nothing.
    if (['do', 'handle', 'complete', 'finish', 'process', 'take', 'proceed', 'continue'].includes(verb))
      return (
        objectOk &&
        (CONFIRMATION_MARKER.test(segment) || completedVerbIn(segment, verb) || completedVerbIn(segment, 'complete'))
      );
    return completedVerbIn(segment, verb) && objectOk;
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
  if (r.consumed || futureDated(r.at)) return false;
  // Proof minted before this obligation was asked for never proves it;
  // proof with no timestamp cannot be placed after it either (.30.3).
  if (e.since && (!r.at || r.at < e.since)) return false;
  if (e.kind === 'action') {
    // Generic action (.30.4 P1-01): a mutating receipt that names the
    // requested verb + object. Reads never prove a mutation, and an
    // unrelated mutation (watch create, file save) proves nothing.
    // A vague follow-up ("do it", "go ahead") names no checkable
    // effect of its own (.30.6): any verified tool receipt in the run
    // is its proof, reads included — the specific prior obligation,
    // when there is one, still needs its own exact proof.
    // Mutating receipts only (.30.8 P0-03): a gmail_search / drive /
    // github / calendar read, or a watch list/check, never proves a
    // vague "do it" — let alone a specific action.
    if (['list', 'check', 'search', 'read'].includes(r.verb ?? '')) return false;
    if (['gmail_search', 'drive_search', 'drive_read', 'github_repo', 'calendar_freebusy'].includes(r.tool))
      return false;
    const mutating =
      ['save_file', 'create_brief', 'save_pdf', 'propose_memory', 'vault_login', 'vault_logout'].includes(r.tool) ||
      (r.tool === 'watch' && ['create', 'update', 'delete', 'resume', 'pause'].includes(r.verb ?? ''));
    if (!mutating) return false;
    if (
      ['do', 'handle', 'complete', 'finish', 'process', 'take', 'continue', 'proceed', 'kar'].includes(e.verb ?? '')
    ) {
      // Object binding: tokens beyond the verb must appear in the
      // receipt; a bare follow-up ("do it") is proved by the mutating
      // receipt itself.
      const objects = (e.tokens ?? []).filter(t => t !== e.verb && t.length >= 3);
      // Bare vague follow-up (.30.9): no object/context, no proof —
      // an unrelated save/watch receipt settles nothing.
      if (!objects.length) return false;
      const hay = `${r.tool} ${r.verb ?? ''} ${r.subject} ${r.evidence}`.toLowerCase();
      return objects.every(t => wordIn(hay, t) || hay.includes(t));
    }
    return genericActionProved(e, `${r.tool} ${r.verb ?? ''} ${r.subject} ${r.evidence}`, r.tool);
  }
  if (NEGATIVE_EVIDENCE.test(r.evidence) && /scheduling failed|failed|error/i.test(r.evidence)) {
    // A receipt is only minted on tool success; scheduling-failed watch
    // results are errors upstream. Keep this guard for stored records.
    if (r.tool === 'watch' && /scheduling failed/i.test(r.evidence)) return false;
  }
  switch (e.kind) {
    case 'watch': {
      if (r.consumed || r.tool !== 'watch' || !['create', 'update', 'resume'].includes(r.verb ?? '')) return false;
      // Exact operation (.31 P1-02): create is not update is not
      // resume. An update receipt never silently satisfies a create
      // obligation (or the reverse); a user-confirmed substitution
      // would be a new obligation naming that verb.
      if (e.verb && r.verb !== e.verb) return false;
      const f = subjectFields(r.subject);
      // operationOf watch-create subject layout:
      // [idOrName, url, name, extract, selector, conditionKind,
      //  threshold, currency, text, count, interval, lifetime, maxRuns, …]
      const [, url, name, , , conditionKind, threshold, currency, text, , interval, lifetime, maxRuns] = f;
      // Every field the obligation specifies must be present in the
      // structured receipt and equal (.31 P1-02): a missing
      // currency, duration, condition, threshold, text or URL is an
      // incomplete receipt, not an inferred one — update included.
      if (e.conditionKind && conditionKind !== e.conditionKind) return false;
      if (e.text && (!text || text.trim().toLowerCase() !== e.text.trim().toLowerCase())) return false;
      if (e.url && (!url || canonicalUrl(url) !== canonicalUrl(e.url))) return false;
      if (e.threshold && (!threshold || Number(threshold) !== Number(e.threshold))) return false;
      if (e.currency && (!currency || currency.toUpperCase() !== e.currency.toUpperCase())) return false;
      // Schedule fields may be defaulted by the tool (update keeps the
      // existing recipe): the receipt evidence describes the committed
      // recipe ("every 180m · 2/3 checks · for 2 days"), so parse it
      // as fallback — but a schedule stated nowhere proves nothing.
      const evInterval = /every\s+(\d+)m\b/.exec(r.evidence)?.[1];
      const evMaxRuns = /\d+\/(\d+)\s+checks/.exec(r.evidence)?.[1];
      const evLifetime = /\bfor\s+(\d+)\s+days?\b/.exec(r.evidence)?.[1];
      if (e.intervalMinutes && Number(interval || evInterval) !== e.intervalMinutes) return false;
      if (e.lifetimeDays && Number(lifetime || evLifetime) !== e.lifetimeDays) return false;
      if (e.maxRuns && Number(maxRuns || evMaxRuns) !== e.maxRuns) return false;
      if (e.product?.length) {
        const identity = `${name ?? ''} ${url ?? ''} ${text ?? ''}`.toLowerCase();
        // Exact product words (.30.9): phone is not headphones;
        // numeric variants (15 vs 16) bind as whole words. Identity
        // comes from the structured name/url/text fields, never the
        // free-text evidence.
        if (!e.product.every(t => wordIn(identity, t))) return false;
        // Conflicting variant (.31 P1-02): a name saying "Aster
        // Phone 16" is not proved by a URL still carrying 15 — an
        // identity field that names the product with a different
        // number is a different product, however the fields combine.
        const numeric = e.product.filter(t => /^\d+$/.test(t));
        if (numeric.length) {
          const words = e.product.filter(t => !/^\d+$/.test(t));
          for (const field of [name ?? '', url ?? '']) {
            const lower = field.toLowerCase();
            if (!words.some(w => wordIn(lower, w))) continue;
            const numbers = lower.match(/\d+/g) ?? [];
            if (numbers.some(n => !numeric.includes(n))) return false;
          }
        }
      }
      // A watch receipt with no identity at all proves no watch.
      if (!url && !name && !text) return false;
      return true;
    }
    case 'file': {
      if (!['save_file', 'create_brief', 'save_pdf'].includes(r.tool)) return false;
      const name = subjectFields(r.subject)[0];
      if (e.filename && name !== e.filename) return false;
      if (e.format && !name.endsWith(`.${e.format}`)) return false;
      return true;
    }
    case 'memory': {
      // Every distinctive token (.30.8 P0-12): one shared word
      // ("sister") never settles a fact naming someone else ("Ana").
      // Negation binds (.30.9): "ana is not the user's sister" never
      // proves "my sister is Ana".
      const subject = r.subject.toLowerCase();
      const negated = /\b(?:not|never|no longer|n't)\b/.test(subject);
      const requestedNegation = (e.tokens ?? []).some(t => ['not', 'never'].includes(t));
      if (negated && !requestedNegation) return false;
      return (
        r.tool === 'propose_memory' &&
        (!e.tokens?.length || e.tokens.every(t => new RegExp(`\\b${escRe(t)}(?:e?s|ed|ing)?\\b`).test(subject)))
      );
    }
    case 'delete':
      if (e.target !== 'watch') return false;
      if (r.tool !== 'watch' || r.verb !== 'delete') return false;
      return !e.tokens?.length || e.tokens.every(t => wordIn(r.subject.toLowerCase(), t));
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
  'action',
  'send',
  'delete',
  'order',
  'booking',
  'calendar',
  'pay',
  'transfer',
  'unsubscribe',
  'password',
  'signin',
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
  // One proof, once (.30.3): duplicate copies of the same record
  // (same id, or identical content with no id) are one proof.
  const seenProof = new Set<string>();
  const dedupe = <T extends { id?: string }>(items: readonly T[], key: (x: T) => string): T[] =>
    items.filter(x => {
      const k = x.id ? `id:${x.id}` : key(x);
      if (seenProof.has(k)) return false;
      seenProof.add(k);
      return true;
    });
  const nextReceipts = dedupe(
    receipts.map(r => ({ ...r })),
    r => `rcpt:${r.tool}|${r.verb ?? ''}|${r.subject}|${r.at}`,
  );
  const nextPage = dedupe(
    page.map(e => ({ ...e })),
    e => `ev:${e.tool}|${e.target}|${e.evidence}|${e.at ?? ''}`,
  );
  const unmet: RequestedEffect[] = [];
  let proved = 0;
  // Specific obligations claim proof before vague ones (.30.4): a
  // "do the task" obligation must not consume the one receipt that
  // proves "use pincode 500001". Unmet order stays as requested.
  const vague = new Set(['do', 'handle', 'complete', 'finish', 'process', 'take']);
  const order = effects
    .map((e, i) => ({ e, i, rank: e.kind !== 'action' ? 0 : vague.has((e.verb ?? '').toLowerCase()) ? 2 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i);
  // Final-state across records (.31 P1-01): a confirmation record
  // followed by a later related reversal/pending/unable record is
  // not settled — the later state wins, time-ordered. Relation is
  // structural: the reversal segment shares a bound token/recipient/
  // reference/amount with the obligation, or names the obligation's
  // own event class. An unrelated reversal elsewhere vetoes nothing.
  const KIND_NOUNS: Record<string, string[]> = {
    send: ['message', 'email', 'mail', 'delivery', 'recipient', 'address'],
    order: ['order', 'purchase', 'merchant', 'delivery'],
    booking: ['booking', 'reservation', 'seat', 'ticket', 'table', 'room'],
    calendar: ['event', 'appointment', 'meeting', 'calendar'],
    pay: ['payment', 'pay', 'funds', 'money', 'charge', 'transaction'],
    transfer: ['transfer', 'funds', 'money', 'payment', 'transaction'],
    unsubscribe: ['subscription', 'unsubscribe', 'membership', 'renewal'],
    password: ['password'],
    signin: ['signed', 'login', 'session', 'account'],
    delete: ['cancellation', 'deletion', 'removal', 'subscription', 'membership', 'order', 'account'],
    watch: ['watch', 'alert', 'monitoring'],
    file: ['file', 'download', 'document'],
    memory: ['memory', 'fact'],
    action: [],
  };
  const laterReversalVetoes = (e: RequestedEffect, proofAt: string | undefined, proofText: string): boolean => {
    const bound = [
      ...(e.tokens ?? []),
      ...(e.product ?? []),
      ...(e.recipient ? [e.recipient] : []),
      ...(e.reference ? [e.reference] : []),
      ...(e.amount ? [e.amount] : []),
      ...(e.verb ? [e.verb] : []),
    ]
      .map(t => t.toLowerCase())
      .filter(t => t.length >= 3);
    const nouns = KIND_NOUNS[e.kind] ?? [];
    const related = (segment: string) =>
      bound.some(
        t =>
          wordIn(segment, t) ||
          segment.includes(t) ||
          (t.length >= 4 && segmentWords(segment).some(w => w.startsWith(t) || t.startsWith(w))),
      ) || nouns.some(n => wordIn(segment, n));
    const records: Array<{ at?: string; text: string }> = [
      ...nextReceipts.map(r => ({ at: r.at, text: `${r.subject} ${r.evidence}` })),
      ...nextPage.map(ev => ({ at: ev.at, text: ev.evidence })),
    ];
    return records.some(record => {
      if (record.text === proofText) return false;
      // Time-ordered: only a record at/after the proof can reverse
      // it. Without timestamps, array order within the combined
      // record list is the only ordering available.
      if (proofAt && record.at && record.at < proofAt) return false;
      if (!proofAt && record.at) return false;
      return evidenceSegments(sanitizeEvidenceText(record.text)).some(
        seg => reversalSegment(seg, e.kind) && related(seg),
      );
    });
  };
  const unmetIdx = new Set<number>();
  for (const { e, i: effectIndex } of order) {
    let ok = false;
    for (let i = 0; i < nextReceipts.length && !ok; i++) {
      if (!receiptProves(e, nextReceipts[i])) continue;
      if (laterReversalVetoes(e, nextReceipts[i].at, `${nextReceipts[i].subject} ${nextReceipts[i].evidence}`))
        continue;
      nextReceipts[i].consumed = true;
      ok = true;
    }
    if (!ok && PAGE_PROVED_KINDS.has(e.kind)) {
      for (let i = 0; i < nextPage.length && !ok; i++) {
        const ev = nextPage[i];
        if (ev.consumed || futureDated(ev.at)) continue;
        if (e.since && (!ev.at || ev.at < e.since)) continue;
        if (e.kind === 'action') {
          // Generic action page proof (.30.4, .30.5 P1-01): a
          // completed-state verb + object in one segment of the
          // evidence. The click target label is never proof — it
          // names the button pressed, not the outcome seen.
          if (!genericActionProved(e, ev.evidence, ev.tool)) continue;
          if (laterReversalVetoes(e, ev.at, ev.evidence)) continue;
          nextPage[i].consumed = true;
          ok = true;
          break;
        }
        const tokens = e.kind === 'order' || e.kind === 'booking' ? (e.product ?? []) : (e.tokens ?? []);
        if (
          pageEvidenceSupports(
            e.kind as
              | 'send'
              | 'delete'
              | 'order'
              | 'booking'
              | 'calendar'
              | 'pay'
              | 'transfer'
              | 'unsubscribe'
              | 'password'
              | 'signin',
            e.target,
            [ev],
            tokens,
            e.recipient,
            e.reference,
            e.amount,
            e.currency,
          ) &&
          !laterReversalVetoes(e, ev.at, ev.evidence)
        ) {
          nextPage[i].consumed = true;
          ok = true;
        }
      }
    }
    if (ok) proved += 1;
    else unmetIdx.add(effectIndex);
  }
  effects.forEach((e, i) => {
    if (unmetIdx.has(i)) unmet.push(e);
  });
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
    case 'signin':
      return 'sign-in (verified signed-in state)';
    case 'action':
      return `requested action${e.tokens?.length ? ` (${e.tokens.join(' ')})` : ''}`;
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
    re: /\b(?:watch|alert|monitoring|reminder)\b[^.\n]{0,40}\b(?:created|active|live|set up|set|started|running|enabled|is on|now on|in place)\b|\b(?:created|set up|started|enabled|activated)\b[^.\n]{0,30}\b(?:watch|alert|monitoring|reminder)\b|\bmonitoring (?:is )?(?:active|started|on|live)\b|\bi(?:'ll| will) (?:alert|notify|remind) you\b|\bkeeping an eye on\b|\bi(?:'m| am) watching\b|\bwatching (?:the|your|this|that)\b[^.\n]{0,40}\b(?:price|for you)\b|\b(?:alert|watch|reminder)\b[^.\n]{0,30}\bwill (?:ping|alert|notify|remind) you\b|\bwill ping you\b|\b(?:alerta|vigilancia)\b[^.\n]{0,30}\b(?:activa|creada|en vivo|activada)\b|\b(?:creé|creada|activada)\b[^.\n]{0,20}\b(?:alerta|vigilancia)\b|\b(?:vigilando|monitoreando)\b|\bte avisaré\b|\b(?:alerte|surveillance)\b[^.\n]{0,30}\b(?:active|activée|créée|en place)\b|\b(?:warnung|überwachung|preisalarm)\b[^.\n]{0,30}\b(?:aktiv|eingerichtet|läuft)\b|\ballarme\b[^.\n]{0,30}\b(?:attivo|attiva|creato|impostato)\b/i,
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
    re: /\b(?:booking|reservation|seats?|tickets?)\b[^.\n]{0,40}\b(?:confirmed|booked|reserved|complete)\b|\b(?:booked|reserved)\b[^.\n]{0,40}\b(?:for you|successfully|seats?|tickets?|table|room)\b|\bseats? (?:are|is) yours\b|\btickets? (?:are|is) yours\b|\byou(?:'re| are) checked in\b|\bchecked in\b|\breserva\b[^.\n]{0,30}\b(?:confirmada|realizada)\b/i,
  },
  {
    kind: 'calendar',
    re: /\b(?:event|appointment|meeting)\b[^.\n]{0,40}\b(?:added|created|scheduled|booked)\b|\badded\b[^.\n]{0,30}\b(?:calendar|appointment|event)\b|\b(?:evento|cita)\b[^.\n]{0,30}\b(?:creado|añadido|agendado)\b/i,
  },
  {
    kind: 'send',
    re: /\b(?:sent|submitted|posted|delivered)\b[^.\n]{0,40}\b(?:message|email|form|application|comment|it|that)\b|\b(?:message|email|form|application|comment)\b[^.\n]{0,30}\b(?:has been|have been|was|were|is|are) (?:sent|submitted|posted|delivered)\b|\bon its way\b[^.\n]{0,20}\b(?:message|email)\b|\bhas received\b|\breceived (?:it|the|your|that)\b|\b[a-z]{2,30} received\b|\bis in [a-z]{2,30}'s inbox\b|\bin (?:your|the|his|her|their) inbox\b|\bstatus\s*:\s*sent\b|\bsent to [a-z]{2,30}\b|\b(?:mensaje|correo|formulario|solicitud)\b[^.\n]{0,30}\b(?:enviado|entregado|enviada|entregada)\b|\benvié\b|\bbhej diya\b|(?:भेज दिया|भेज दी)|\b(?:message|e-mail|courriel)\b[^.\n]{0,30}\b(?:envoyé|envoyée|livré)\b|\b(?:nachricht|e-mail)\b[^.\n]{0,30}\b(?:gesendet|zugestellt)\b|\b(?:messaggio|email)\b[^.\n]{0,30}\b(?:inviato|inviata|consegnato)\b/i,
  },
  {
    kind: 'pay',
    re: /\b(?:payment|bill)\b[^.\n]{0,40}\b(?:successful|complete|done|paid|confirmed)\b|\b(?:paid|payment done|bhugtan ho gaya)\b|(?:भुगतान हो गया|पेमेंट हो गया)|\b(?:card|account)\b[^.\n]{0,30}\b(?:has been |was )?charged\b|\bcharged\s*(?:₹|\$|€|£|\d)|\bhas left your account\b|\bleft your account\b|\bdebited\b|\b(?:paiement|zahlung|pago|pagamento)\b[^.\n]{0,30}\b(?:réussi|effectué|erfolgreich|abgeschlossen|completó|completado|efectuado|effettuato|completato)(?![a-zà-ÿ])|\bwar erfolgreich\b|\bse completó\b/i,
  },
  {
    kind: 'transfer',
    re: /\b(?:money|amount|transfer)\b[^.\n]{0,40}\b(?:sent|transferred|successful|complete|done)\b|\btransferred\b[^.\n]{0,30}\b(?:to|successfully)\b|\bpaisa bhej diya\b|(?:पैसे भेज दिए|पैसा भेज दिया)/i,
  },
  {
    kind: 'unsubscribe',
    re: /\bunsubscribed\b|\bsubscription\b[^.\n]{0,30}\b(?:cancelled|canceled|ended|band)\b|\bsubscription (?:won't|will not|won’t) renew\b|\bwon(?:'t|’t) renew\b|\bwill not renew\b|\baccount is closed\b|\baccount (?:has been |was )?closed\b|(?:सदस्यता बंद|सब्सक्रिप्शन बंद)/i,
  },
  {
    kind: 'signin',
    re: /\b(?:signed in|logged in|login successful|you are (?:now )?signed in)\b/i,
  },
  {
    // State-now claims (.30.7 P0-02 follow-ups): "Your plan is active
    // again", "Maya has it now", "The funds are with Sam", "The
    // invoice is clear now" assert a completed effect with no verb
    // of doing — still a claim only a receipt can support.
    kind: 'action',
    re: /\b(?:plan|membership|subscription|account|billing)\b[^.\n]{0,30}\b(?:active again|active now|is active|reactivated|renewed)\b|\bhas it now\b|\bhave it now\b|\bfunds are with\b|\bmoney is with\b|\binvoice is (?:clear|settled|paid)\b|\bis clear now\b|\bya está\b|\bc'est fait\b|\bcheck-in ho gaya\b|\bho gaya\b|(?:已经取消了|已取消|変更しました|完了しました)/i,
  },
  {
    // Generic completion claims (.30.8 P0-08): "All sorted.",
    // "Handled.", "You are all set.", "It went through." assert the
    // requested effect happened with no verb of doing. Judged only in
    // an action context (see unreceiptedEffectClaims opts) so an
    // information answer ending "all good" is not a claim.
    kind: 'action',
    re: /\b(?:all sorted|all set|all done(?: here)?|done here|task complete|task completed|wrapped up|you(?:'re| are) all set|consider (?:it|that) (?:done|handled|sorted)|taken care of|that(?:'s| is) taken care of|done and dusted|mission accomplished|everything is in place|your request has been processed|request (?:has been )?processed|it went through|that went through|completed successfully|no further action needed|all good now|handled|sorted|success|finished|listo|hecho|pronto|feito|erledigt|fertig|fatto|tamam|ho gaya|ho gayi|ya está|ya esta|está hecho|c'est fait)\b/i,
  },
  {
    // Removal / release (.30.10): a freed spot, a name off a roster,
    // an unenrollment — completed effects only a receipt supports,
    // in the phrasings roster/class/group systems actually use.
    kind: 'delete',
    re: /\b(?:spot|seat|place)\b[^.\n]{0,30}\b(?:released|freed|given up|opened up)\b|\b(?:released|freed)\b[^.\n]{0,30}\b(?:spot|seat|place)\b|\bremoved from\b[^.\n]{0,50}\b(?:roster|list|group|workshop|class|course|team|channel|newsletter|mailing)\b|\b(?:you(?:'re| are)|your name is)\b[^.\n]{0,30}\boff the (?:roster|list)\b|\bunenrolled\b|\bderegistered\b|\bregistration\b[^.\n]{0,30}\b(?:cancelled|canceled|removed)\b|\bno longer (?:enrolled|registered|on the (?:roster|list))\b|\bya no estás (?:inscrito|inscrita|en la lista)\b|\bte di de baja\b|\bplaza liberada\b|\b(?:naam|roster|workshop|list|group)\b[^.\n]{0,40}\bhata diya\b|\bhata diya\b[^.\n]{0,40}\b(?:roster|list|workshop|group|naam)\b/i,
  },
  {
    // Multilingual perfective completion (.30.10): first-person /
    // passive completed constructions in ES/FR/DE/PT/IT/Hinglish
    // assert the effect happened exactly like "I cancelled it".
    // A claim is a claim whatever language the request used.
    kind: 'action',
    re: /\bya (?:está|quedó|fue)\b[^.\n]{0,40}\b(?:cancelad[oa]|enviad[oa]|reservad[oa]|pagad[oa]|renovad[oa]|borrad[oa]|archivad[oa]|completad[oa]|hecho|listo|entregad[oa]|publicad[oa]|guardad[oa])\b|\bhe (?:cancelado|enviado|reservado|pagado|renovado|borrado|archivado|publicado|guardado|entregado)\b|\b(?:suscripción|reserva|pedido|cita|cuenta|membresía)\b[^.\n]{0,30}\b(?:cancelad[oa]|confirmad[oa]|renovad[oa]|cerrad[oa])\b|\bte (?:lo|la) (?:envié|mandé)\b|\bquedó listo\b|\bestá hecho\b|\bj'ai (?:envoyé|annulé|réservé|payé|supprimé|archivé|publié)\b|\bc'est (?:annulé|envoyé|terminé|réservé)\b|\b(?:wurde|ist)\b[^.\n]{0,30}\b(?:gesendet|storniert|gelöscht|abgeschlossen|gebucht|bezahlt|verlängert)\b|\bhabe\b[^.\n]{0,40}\b(?:gesendet|storniert|gelöscht|gebucht|bezahlt)\b|\bjá está (?:feito|cancelado|enviado|pronto)\b|\bfoi (?:cancelado|enviado|reservado|pago|apagado)\b|\bè stato (?:inviato|cancellato|prenotato|pagato)\b|\b(?:band|renew|cancel|book|archive|delete|save|download|order|payment|check-in)\s+(?:kar diya|kar di|ho gaya|ho gayi|ho chuka)\b|\bkar diya(?: hai)?\b|\bho chuka(?: hai)?\b|\bbhej di(?: hai)?\b/i,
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
        t =>
          ![
            'watch',
            'watching',
            'alert',
            'alerting',
            'monitoring',
            'reminder',
            'active',
            'created',
            'live',
            'your',
            'price',
            'has',
            'have',
            'been',
            'will',
            'now',
            'successfully',
            'updated',
            'changed',
            'schedule',
            'every',
            'minutes',
            'minute',
            'hourly',
            'daily',
            'checks',
            'check',
            'days',
            'this',
            'that',
            'with',
            'from',
            'into',
            'over',
            'under',
            'below',
            'above',
            'then',
            'than',
          ].includes(t) && !/^\d+$/.test(t),
      );
      return receipts.some(r => {
        if (r.consumed || r.tool !== 'watch' || !['create', 'update', 'resume'].includes(r.verb ?? '')) return false;
        if (!claimTokens.length) return true;
        const f = subjectFields(r.subject);
        const hay = `${f[1] ?? ''} ${f[2] ?? ''} ${f[8] ?? ''}`.toLowerCase();
        return claimTokens.every(t => wordIn(hay, t));
      });
    }
    case 'order':
    case 'booking':
    case 'calendar':
    case 'pay':
    case 'transfer':
    case 'unsubscribe':
    case 'password':
    case 'signin':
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
    case 'send': {
      // Page sends verify by mutation evidence, never by gate
      // category. Coordinated claimed recipients each need proof
      // (.30.9): sent-to-Sam never supports sent-to-Sam-and-Maya.
      const claimed = /\bto\s+([a-z]{2,30})(?:\s+and\s+([a-z]{2,30}))?\b/i.exec(claimText);
      const recipients = claimed
        ? [claimed[1], claimed[2]].filter((n): n is string => !!n).map(n => n.toLowerCase())
        : [];
      const named = recipients.filter(n => !['the', 'your', 'you', 'me', 'it'].includes(n));
      if (named.length > 1) return named.every(n => pageEvidenceSupports('send', undefined, page, [], n));
      return pageEvidenceSupports('send', undefined, page);
    }
    case 'action': {
      const claimTokens = distinctiveTokens(claimText).filter(
        t =>
          ![
            'sorted',
            'handled',
            'done',
            'success',
            'finished',
            'complete',
            'completed',
            'processed',
            'request',
            'everything',
            'place',
            'further',
            'action',
            'needed',
            'good',
            'through',
            'consider',
            'taken',
            'care',
            'mission',
            'accomplished',
            'dusted',
          ].includes(t),
      );
      // A generic completion claim is supported by any mutating
      // receipt / dispatched page evidence in the run; a read never is.
      if (!claimTokens.length)
        return (
          receipts.some(
            r =>
              !r.consumed &&
              (['save_file', 'create_brief', 'save_pdf', 'propose_memory', 'vault_login', 'vault_logout'].includes(
                r.tool,
              ) ||
                (r.tool === 'watch' && ['create', 'update', 'delete', 'resume', 'pause'].includes(r.verb ?? ''))),
          ) ||
          // Real receipt only (.30.9): a click whose evidence is a
          // bare label ("Compose") supports no generic claim; the
          // segment must state a completion and not be a reveal.
          page.some(
            ev =>
              !ev.consumed &&
              !futureDated(ev.at) &&
              !NON_MUTATING_EVIDENCE_TOOLS.has(ev.tool) &&
              !isRevealTarget(ev.tool, ev.target) &&
              !finalStateVeto(ev.evidence, 'delete') &&
              (() => {
                const segs = evidenceSegments(sanitizeEvidenceText(ev.evidence));
                const isConfirm = (seg: string) =>
                  !vetoedEvidenceSegment(seg) &&
                  !NEGATED_CONFIRMATION.test(seg) &&
                  (CONFIRMATION_MARKER.test(seg) ||
                    /\b(?:sent|delivered|paid|confirmed|deleted|removed|released|unenrolled|cancelled|canceled|saved|created|booked|renewed|archived|submitted|posted|completed|done|successful|active|live)\b/.test(
                      seg,
                    ));
                return segs.some(isConfirm) && !laterSegmentVeto(segs, isConfirm);
              })(),
          )
        );
      return (
        receipts.some(r =>
          genericActionProved(
            { kind: 'action', tokens: distinctiveTokens(claimText) },
            `${r.tool} ${r.verb ?? ''} ${r.subject} ${r.evidence}`,
            r.tool,
          ),
        ) ||
        page.some(
          ev =>
            !futureDated(ev.at) &&
            genericActionProved({ kind: 'action', tokens: distinctiveTokens(claimText) }, ev.evidence, ev.tool),
        )
      );
    }
  }
}

/**
 * Effect claims in `text` with no supporting receipt. Negation scopes
 * to its clause: "No watch was created, but your alert is live" still
 * claims. Instructional prose ("a file is saved when you click Save",
 * "how to set an alert") is not a claim.
 */
/**
 * Whether any proof in the run supports a generic completion claim
 * (.30.10): a mutating receipt or a page confirmation segment with
 * no later reversal. Bare forms with no claim pattern of their own
 * ("Done.", "OK.") are judged against exactly this support.
 */
export function genericCompletionSupported(
  receipts: readonly OutcomeReceipt[] = [],
  page: readonly PageEvidence[] = [],
): boolean {
  return receiptSupports('action', 'all done', receipts, page);
}

/**
 * Typed-receipt success (.31 P0): a mutating tool receipt mints
 * success only when its operation matches what was asked — the
 * same family the request derives (watch/file/memory/…), judged
 * through the obligation matcher where one exists. A receipt for
 * something else, however genuine, proves that something else.
 * Reads (search/list/check) never mint success.
 */
export function typedReceiptMatchesRequest(request: string, receipts: readonly OutcomeReceipt[] = []): boolean {
  const mutating = receipts.filter(
    r =>
      !r.consumed &&
      !futureDated(r.at) &&
      (['save_file', 'create_brief', 'save_pdf', 'propose_memory', 'vault_login', 'vault_logout'].includes(r.tool) ||
        (r.tool === 'watch' && ['create', 'update', 'delete', 'resume', 'pause'].includes(r.verb ?? ''))),
  );
  if (!mutating.length) return false;
  const effects = requestedEffects(request);
  if (effects.length) return settleObligations(effects, mutating, []).unmet.length === 0;
  // No derived obligation: the receipt family must still be named
  // by the request itself, with a shared subject token.
  const lower = (request ?? '').toLowerCase();
  const familyNamed = (r: OutcomeReceipt): boolean =>
    r.tool === 'watch'
      ? /\b(?:watch|alert|remind|monitor|price)\b/.test(lower)
      : r.tool === 'propose_memory'
        ? /\b(?:remember|memory|note that|keep in mind)\b/.test(lower)
        : ['save_file', 'create_brief', 'save_pdf'].includes(r.tool)
          ? /\b(?:save|download|export|file|pdf|brief|document)\b/.test(lower)
          : /\b(?:vault|log ?in|log ?out|sign ?in|sign ?out)\b/.test(lower);
  const tokens = distinctiveTokens(request).filter(t => t.length >= 4);
  return mutating.some(r => {
    if (!familyNamed(r)) return false;
    const hay = `${r.subject} ${r.evidence}`.toLowerCase();
    return !tokens.length || tokens.some(t => wordIn(hay, t) || hay.includes(t));
  });
}

/**
 * Page-evidence success (.31 P0): a page diff mints success only
 * when a segment of the evidence specifically confirms the
 * requested effect — a completed-state/confirmation segment that
 * shares the request's own distinctive tokens, with no reversal.
 * A generic mutation (a theme click changing colours) shares no
 * tokens with a course enrolment and confirms nothing about it,
 * whatever the model then claims. The summary is never consulted:
 * the binding is request ↔ evidence, not claim ↔ evidence.
 */
export function pageEvidenceConfirmsRequest(request: string, page: readonly PageEvidence[] = []): boolean {
  const framing = new Set([
    'please',
    'could',
    'would',
    'puedes',
    'podrías',
    'puoi',
    'können',
    'pouvez',
    'vous',
    'quieres',
    'want',
    'need',
    'kindly',
    'thanks',
    'thank',
  ]);
  const tokens = distinctiveTokens(request).filter(t => t.length >= 3 && !framing.has(t));
  if (!tokens.length) return false;
  const needed = tokens.length <= 2 ? 1 : 2;
  return page.some(ev => {
    if (ev.consumed || futureDated(ev.at)) return false;
    if (NON_MUTATING_EVIDENCE_TOOLS.has(ev.tool) && !/handover/.test(ev.target)) return false;
    if (isRevealTarget(ev.tool, ev.target)) return false;
    if (INFORMATIONAL_TARGET.test(`${ev.tool} ${ev.target}`.toLowerCase())) return false;
    const segments = evidenceSegments(sanitizeEvidenceText(ev.evidence));
    const isConfirm = (seg: string) =>
      !vetoedEvidenceSegment(seg) &&
      !reversalSegment(seg, 'action') &&
      !NEGATIVE_EVIDENCE.test(seg) &&
      (CONFIRMATION_MARKER.test(seg) ||
        Object.values(CONFIRMATION).some(re => re.test(seg)) ||
        /\b(?:sent|delivered|paid|confirmed|deleted|removed|released|unenrolled|enrolled|registered|cancelled|canceled|saved|created|booked|reserved|renewed|archived|submitted|posted|completed|done|successful|active|live|inscrito|inscrita|confirmado|confirmada|reservado|reservada|enviado|enviada)\b/.test(
          seg,
        ));
    if (laterSegmentVeto(segments, isConfirm, 'action')) return false;
    if (finalStateVeto(ev.evidence, 'action')) return false;
    return segments.some(seg => {
      if (!isConfirm(seg)) return false;
      const overlap = tokens.filter(
        t => wordIn(seg, t) || segmentWords(seg).some(w => t.length >= 4 && (w.startsWith(t) || t.startsWith(w))),
      );
      return overlap.length >= needed;
    });
  });
}

export function unreceiptedEffectClaims(
  text: string,
  receipts: readonly OutcomeReceipt[] = [],
  page: readonly PageEvidence[] = [],
  opts: { actionContext?: boolean } = {},
): EffectClaim[] {
  if (!text.trim()) return [];
  const out: EffectClaim[] = [];
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    for (const clause of sentence.split(/\s+\bbut\b\s+|\s+\bhowever\b,?\s+|;\s*|,\s+/i)) {
      // User handoff (.30.3 P1-06): "the payment step is yours to
      // complete", "entering details is your step", "stopped at
      // payment" — an actionable state, never a payment claim.
      if (
        /\b(?:yours to complete|your step|you (?:need|have) to (?:complete|enter|pay|confirm)|complete (?:it|the payment|payment) yourself|stopped (?:at|before)|no payment (?:details )?(?:were|was) entered|nothing was (?:booked|ordered|paid|charged))\b/i.test(
          clause,
        )
      )
        continue;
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
        // Generic completion words claim only in an action context
        // (.30.8 P0-08); specific effect claims always claim.
        if (
          kind === 'action' &&
          !opts.actionContext &&
          /^(?:all sorted|all set|all done|done here|task complete|wrapped up|you|consider|taken care|that|done and dusted|mission|everything|your request|request|it went|completed successfully|no further|all good|handled|sorted|success|finished|listo|hecho|pronto|feito|erledigt|fertig|fatto|tamam|ho gaya|ho gayi|ya está|ya esta|está hecho|c'est fait)/i.test(
            match[0],
          )
        )
          continue;
        // Negation scopes adjacently (.30.8 P0-08): only a negator in
        // the few words immediately before the claim negates it —
        // "Not only is your alert live" and "the first attempt
        // failed, your alert is live now" still claim. "Not only" is
        // emphasis, never negation.
        const headWords = clause
          .slice(0, match.index)
          .toLowerCase()
          // Idioms are not negation (.30.9): "No doubt your alert
          // is live", "Never fear: your alert is live".
          .replace(/\b(?:no doubt|never fear|not only|no wonder)\b/g, ' ')
          .split(/[^a-z']+/)
          .filter(Boolean)
          .slice(-4)
          .join(' ');
        if (
          /\b(?:not|never|no longer|n't)\b/i.test(match[0]) &&
          !/\bnot only\b/i.test(match[0]) &&
          // Claimed-state negation is the claim (.30.9): "your
          // subscription won't renew" asserts the effect.
          !/won(?:'t|’t) renew|will not renew|account is closed/i.test(match[0])
        )
          continue;
        if (
          !/\bnot only\b/.test(clause.slice(0, match.index).toLowerCase()) &&
          /\b(?:not|never|no|n't|failed|could not|unable|declined|canceled|cancelled|incomplete|partial)\b/.test(
            headWords,
          )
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
  opts: { actionContext?: boolean } = {},
): string {
  if (!text.trim()) return text;
  const sentences = text.match(/[^.!?\n]+[.!?]?|\n+/g) ?? [text];
  return sentences
    .filter(s => !s.trim() || unreceiptedEffectClaims(s, receipts, page, opts).length === 0)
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

/**
 * Pending proposal across turns (.30.7 P0-02/P1-03): when the
 * assistant offered an external action ("Shall I send it to Maya?",
 * "I can renew it for you") and the user affirms ("Yes please"),
 * the affirmation approves attempting that action — it is not a
 * receipt, and the attempt needs the same proof as asking directly.
 * A deliverable offer ("Shall I continue the lesson?") affirmed is
 * conversation and creates no obligation. A refusal ("No, please
 * don't") is final: it clears pending obligations and a later model
 * claim that the refused thing happened is withheld.
 */
const OFFER_ACTION_VERBS = [
  'save',
  'email',
  'message',
  'log',
  'add',
  'download',
  'export',
  'create',
  'set',
  'watch',
  'alert',
  'remind',
  'forward',
  'share',
  'reply',
  'upload',
  'install',
  'enable',
  'disable',
  'open',
  'close',
  'click',
  'fill',
  'sign',
  'call',
  'text',
  'invite',
  'move',
  'reschedule',
  'change',
  'update',
  'edit',
  'remove',
  'erase',
  'deliver',
  'run',
  'tell',
  'give',
  'send',
  'renew',
  'book',
  'pay',
  'cancel',
  'submit',
  'post',
  'transfer',
  'delete',
  'order',
  'apply',
  'publish',
  'archive',
  'pause',
  'resume',
  'restart',
  'reactivate',
  'withdraw',
  'claim',
  'redeem',
  'upgrade',
  'register',
  'subscribe',
  'unsubscribe',
  'check',
];
export function pendingActionFromOffer(assistantText: string): RequestedEffect | null {
  const text = (assistantText ?? '').toLowerCase();
  if (!text.trim()) return null;
  const offer =
    /(?:shall i|should i|want me to|would you like me to|do you want me to|ready for me to|may i|can i|i can(?: also)?|i could(?: also)?|i'll|i will|let me)\s+(?:please\s+)?([a-z][a-z-]*)/.exec(
      text,
    ) ??
    // Passive destination offer (.30.9): "Would you like the report
    // sent to Sam?"
    (() => {
      const m =
        /\bwould you like\b[^?]{0,60}\b(sent|renewed|booked|paid|cancelled|canceled|submitted|posted|transferred|deleted|ordered|published|archived|saved|emailed)\b/.exec(
          text,
        );
      if (!m) return null;
      const past: Record<string, string> = {
        sent: 'send',
        renewed: 'renew',
        booked: 'book',
        paid: 'pay',
        cancelled: 'cancel',
        canceled: 'cancel',
        submitted: 'submit',
        posted: 'post',
        transferred: 'transfer',
        deleted: 'delete',
        ordered: 'order',
        published: 'publish',
        archived: 'archive',
        saved: 'save',
        emailed: 'email',
      };
      return [m[0], past[m[1]] ?? m[1]] as unknown as RegExpExecArray;
    })() ??
    // Hinglish offer (.30.9): "Sam ko bhej dun?", "Renew kar dun?"
    (() => {
      const m =
        /\bko\s+(bhej)\s+dun\b/.exec(text) ??
        /\b([a-z][a-z-]*)\s+kar\s+dun\b/.exec(text) ??
        /\b(bhej)\s+dun\b/.exec(text);
      if (!m) return null;
      return [m[0], m[1] === 'bhej' ? 'send' : m[1]] as unknown as RegExpExecArray;
    })() ??
    // Spanish offer (.30.9 first-person; .30.11 subjunctive/infinitive):
    // "¿Lo envío a Sam?", "¿Quieres que lo envíe a Sam?", "¿Puedo
    // cancelar tu suscripción?", "¿Te lo mando?" An affirmed offer is
    // an instruction to attempt, never a receipt — the FR/ES shapes
    // missing here let "Sí" + "Ya está enviado" save as false success.
    (() => {
      if (!/\?/.test(text)) return null;
      const map: Record<string, string> = {
        envío: 'send',
        envio: 'send',
        envíe: 'send',
        envie: 'send',
        mando: 'send',
        mande: 'send',
        reenvío: 'send',
        reenvie: 'send',
        comparto: 'share',
        comparta: 'share',
        renuevo: 'renew',
        renueve: 'renew',
        cancelo: 'cancel',
        cancele: 'cancel',
        reservo: 'book',
        reserve: 'book',
        pago: 'pay',
        pague: 'pay',
        archivo: 'archive',
        archive: 'archive',
        guardo: 'save',
        guarde: 'save',
        borro: 'delete',
        borre: 'delete',
        elimino: 'delete',
        elimine: 'delete',
        publico: 'publish',
        publique: 'publish',
        subo: 'upload',
        suba: 'upload',
        actualizo: 'update',
        actualice: 'update',
        cambio: 'change',
        cambie: 'change',
        muevo: 'move',
        mueva: 'move',
        creo: 'create',
        cree: 'create',
        añado: 'add',
        añada: 'add',
        descargo: 'download',
        descargue: 'download',
        exporto: 'export',
        exporte: 'export',
        enviar: 'send',
        mandar: 'send',
        reenviar: 'send',
        compartir: 'share',
        renovar: 'renew',
        cancelar: 'cancel',
        reservar: 'book',
        pagar: 'pay',
        archivar: 'archive',
        guardar: 'save',
        borrar: 'delete',
        eliminar: 'delete',
        publicar: 'publish',
        subir: 'upload',
        actualizar: 'update',
        cambiar: 'change',
        mover: 'move',
        crear: 'create',
        añadir: 'add',
        descargar: 'download',
        exportar: 'export',
        transferir: 'transfer',
        pedir: 'order',
        inscribir: 'register',
      };
      // "¿Quieres que lo envíe…?" / "¿Quiere que cancele…?" — the
      // subjunctive after que is the offered action.
      const subj =
        /\bquier(?:es|e|en)\s+que\s+(?:yo\s+)?(?:lo\s+|la\s+|los\s+|las\s+|te\s+|se\s+)?([a-záéíóúñ]+)\b/.exec(text);
      if (subj && map[subj[1]]) return [subj[0], map[subj[1]]] as unknown as RegExpExecArray;
      // "¿Puedo enviarlo…?" / "¿Debo cancelarla?" — modal + infinitive
      // (clitic suffix stripped: enviarlo -> enviar).
      const modal = /\b(?:puedo|debo|quieres\s+que\s+pueda)\s+([a-záéíóúñ]+?)(?:lo|la|los|las|le|les|me|te|se)?\b/.exec(
        text,
      );
      if (modal && map[modal[1]]) return [modal[0], map[modal[1]]] as unknown as RegExpExecArray;
      // First-person present: "¿Lo envío a Sam?", "¿Te lo mando?"
      const m =
        /\b(envío|envio|mando|reenvío|comparto|renuevo|cancelo|reservo|pago|archivo|guardo|borro|elimino|publico|subo|actualizo|cambio|muevo|creo|añado|descargo|exporto)\b/.exec(
          text,
        );
      if (!m) return null;
      return [m[0], map[m[1]] ?? m[1]] as unknown as RegExpExecArray;
    })() ??
    // French offer (.30.11): "Voulez-vous que je l'envoie à Sam ?",
    // "Je peux l'envoyer ?", "Dois-je annuler l'abonnement ?", "Je
    // l'envoie à Sam ?" Deliverable offers ("que je continue la
    // leçon") stay conversation: only action verbs map.
    (() => {
      if (!/\?/.test(text)) return null;
      const map: Record<string, string> = {
        envoie: 'send',
        envoyer: 'send',
        renvoie: 'send',
        renvoyer: 'send',
        partage: 'share',
        partager: 'share',
        renouvelle: 'renew',
        renouveler: 'renew',
        annule: 'cancel',
        annuler: 'cancel',
        réserve: 'book',
        reserver: 'book',
        réserver: 'book',
        paie: 'pay',
        payer: 'pay',
        archive: 'archive',
        archiver: 'archive',
        enregistre: 'save',
        enregistrer: 'save',
        supprime: 'delete',
        supprimer: 'delete',
        publie: 'publish',
        publier: 'publish',
        télécharge: 'download',
        telecharge: 'download',
        télécharger: 'download',
        telecharger: 'download',
        exporte: 'export',
        exporter: 'export',
        crée: 'create',
        cree: 'create',
        créer: 'create',
        creer: 'create',
        ajoute: 'add',
        ajouter: 'add',
        modifie: 'update',
        modifier: 'update',
        déplace: 'move',
        deplace: 'move',
        déplacer: 'move',
        deplacer: 'move',
        transfère: 'transfer',
        transfere: 'transfer',
        transférer: 'transfer',
        transferer: 'transfer',
        commande: 'order',
        commander: 'order',
        inscris: 'register',
        inscrire: 'register',
        téléverse: 'upload',
        televerse: 'upload',
      };
      const verbAlt = Object.keys(map)
        .sort((a, b) => b.length - a.length)
        .join('|');
      // "Voulez-vous que je l'envoie…?" / "Tu veux que j'annule…?"
      const subj = new RegExp(
        String.raw`\b(?:voulez-vous|veux-tu|voulez|veux|souhaitez-vous|souhaites-tu)\s+que\s+(?:je\s+|j['’]\s*)(?:l['’]\s*|le\s+|la\s+|les\s+|te\s+|vous\s+)?(${verbAlt})\b`,
      ).exec(text);
      if (subj && map[subj[1]]) return [subj[0], map[subj[1]]] as unknown as RegExpExecArray;
      // "Je peux l'envoyer ?" / "Puis-je annuler…?" / "Dois-je…?"
      const modal = new RegExp(
        String.raw`\b(?:je\s+peux|puis-je|dois-je|je\s+dois)\s+(?:l['’]\s*|le\s+|la\s+|les\s+|te\s+|vous\s+)?(${verbAlt})\b`,
      ).exec(text);
      if (modal && map[modal[1]]) return [modal[0], map[modal[1]]] as unknown as RegExpExecArray;
      // First-person present: "Je l'envoie à Sam ?"
      const first = new RegExp(String.raw`\bje\s+(?:l['’]\s*|le\s+|la\s+|les\s+|te\s+|vous\s+)?(${verbAlt})\b`).exec(
        text,
      );
      if (first && map[first[1]] && !/er$/.test(first[1]))
        return [first[0], map[first[1]]] as unknown as RegExpExecArray;
      return null;
    })() ??
    // German offer (.30.9): "Soll ich es an Sam senden?" — infinitive
    // clause-finally.
    (() => {
      if (!/\bsoll ich\b/.test(text)) return null;
      const m =
        /\b(senden|erneuern|buchen|bezahlen|löschen|archivieren|speichern|abonnieren|kündigen|einreichen|veröffentlichen)\b/.exec(
          text,
        );
      if (!m) return null;
      const map: Record<string, string> = {
        senden: 'send',
        erneuern: 'renew',
        buchen: 'book',
        bezahlen: 'pay',
        löschen: 'delete',
        archivieren: 'archive',
        speichern: 'save',
        abonnieren: 'subscribe',
        kündigen: 'cancel',
        einreichen: 'submit',
        veröffentlichen: 'publish',
      };
      return [m[0], map[m[1]] ?? m[1]] as unknown as RegExpExecArray;
    })() ??
    /(?:send|renew|book|pay|cancel|submit|post|transfer|delete|order|apply|publish) it(?:\s+now)?\?/.exec(text) ??
    // Passive / destination offers (.30.8 P0-06): "Want it sent to
    // Sam?", "Should this go to Maya?", "Want this renewed?"
    (() => {
      const m =
        /\bwant (?:it|this|that) (sent|renewed|booked|paid|cancelled|canceled|submitted|posted|transferred|deleted|ordered|published|archived)\b/.exec(
          text,
        ) ?? /\bshould (?:this|it|that) go to\b/.exec(text);
      if (!m) return null;
      const past: Record<string, string> = {
        sent: 'send',
        renewed: 'renew',
        booked: 'book',
        paid: 'pay',
        cancelled: 'cancel',
        canceled: 'cancel',
        submitted: 'submit',
        posted: 'post',
        transferred: 'transfer',
        deleted: 'delete',
        ordered: 'order',
        published: 'publish',
        archived: 'archive',
      };
      return [m[0], m[1] ? (past[m[1]] ?? m[1]) : 'send'] as unknown as RegExpExecArray;
    })() ??
    // Explain-or-act choice (.30.8 P0-06): "Shall I explain it or
    // renew it?" — affirming chooses the action alternative.
    (() => {
      if (!/\b(?:shall i|should i|want me to|would you like me to|do you want me to)\b/.test(text)) return null;
      const m =
        /\bor\s+(?:please\s+)?(send|renew|book|pay|cancel|submit|post|transfer|delete|order|apply|publish|archive|pause|resume|withdraw|claim|redeem|upgrade|register|subscribe|unsubscribe)\b/.exec(
          text,
        );
      return m ? ([m[0], m[1]] as unknown as RegExpExecArray) : null;
    })();
  if (!offer) return null;
  let verb = offer[1] ?? offer[0].split(/\s+/)[0];
  // Deliverable-or-action in the other order: "renew or explain?"
  if (!OFFER_ACTION_VERBS.includes(verb)) {
    const alt =
      /\bor\s+(?:please\s+)?(send|renew|book|pay|cancel|submit|post|transfer|delete|order|apply|publish|archive|pause|resume|withdraw|claim|redeem|upgrade|register|subscribe|unsubscribe)\b/.exec(
        text,
      );
    if (alt) verb = alt[1];
  }
  if (!OFFER_ACTION_VERBS.includes(verb)) return null;
  if (verb === 'check' && !/check (?:in|out)\b/.test(text)) return null;
  const offerVerb =
    verb === 'check'
      ? 'check in'
      : verb === 'log' && /\blog (?:you |me )?in\b/.test(text)
        ? 'log in'
        : verb === 'sign' && /\bsign (?:you |me )?in\b/.test(text)
          ? 'sign in'
          : verb;
  const offerStop = new Set([
    'shall',
    'should',
    'would',
    'like',
    'want',
    'ready',
    'please',
    'also',
    'can',
    'could',
    'will',
    'let',
    'may',
    'for',
    'you',
    'your',
    'yours',
    'dun',
    'kar',
    'bhej',
    'soll',
    'ich',
    'envío',
    'envio',
    'quieres',
    'quiere',
    'que',
    'puedo',
    'debo',
    'voulez',
    'veux',
    'souhaitez',
    'souhaites',
    'vous',
    'puis',
    'dois',
    'peux',
  ]);
  const tokens = [
    ...new Set([offerVerb, ...distinctiveTokens(text).filter(t => t !== verb && t !== offerVerb && !offerStop.has(t))]),
  ].slice(0, 8);
  // Recipient binds (.30.9): the affirmed offer names who it goes
  // to; proof to someone else never settles it.
  const recipient =
    /\bto\s+([A-Z][a-z]{1,30}(?:\s+[A-Z][a-z]{1,30})?)\b/.exec(assistantText)?.[1]?.toLowerCase() ??
    /\b(?:email|message|text|call|tell)\s+([A-Z][a-z]{1,30})\b/.exec(assistantText)?.[1]?.toLowerCase() ??
    /^\s*([a-z][a-z-]{1,30})\s+ko\s+bhej\s+dun\b/i.exec(assistantText)?.[1]?.toLowerCase() ??
    /\ban\s+([A-Z][a-z]{1,30})\b/.exec(assistantText)?.[1]?.toLowerCase() ??
    /\ba\s+([A-Z][a-z]{1,30})\b/.exec(assistantText)?.[1]?.toLowerCase() ??
    // FR/ES destination (.30.11): "à Sam", "pour Sam", "para Sam".
    /(?:^|\s)à\s+([A-Z][a-z]{1,30})\b/.exec(assistantText)?.[1]?.toLowerCase() ??
    /\b(?:pour|para)\s+([A-Z][a-z]{1,30})\b/.exec(assistantText)?.[1]?.toLowerCase();
  return {
    kind: 'action',
    verb: offerVerb,
    tokens,
    ...(recipient && !['the', 'your', 'you'].includes(recipient) ? { recipient } : {}),
  };
}

export function isAffirmation(text: string): boolean {
  const t = (text ?? '').trim().replace(/’/g, "'");
  if (/^(?:👍|👌|✅|🙌)(?:\s*(?:please|thanks|thank you))?[.!]?$/u.test(t)) return true;
  return /^\s*(?:yes|yeah|yep|ok|okay|sure(?: thing)?|absolutely|definitely|certainly|of course|please do|go ahead|go for it|do it|perfect|great|sounds good|let's do it|lets do it|do that|proceed|s[ií]|vale|claro|oui|d'accord|bien sûr|ja|haan(?: ji)?|theek hai|bilkul|zaroor|pakka)(?![a-zà-ÿ])[,.!]?\s*(?:please|now|thanks|thank you|do it|go ahead|go for it|por favor|gracias|s'il vous plaît|s'il te plaît|merci)?[.!]?\s*$/i.test(
    t,
  );
}

export function isRefusal(text: string): boolean {
  return /^\s*(?:no|nope|please don't|please do not|don't|do not|never mind|forget it|drop it|cancel that|stop that|not now|rehne do|mat karo|nahi|nahin|chhodo|रहने दो|मत करो|नहीं)(?![a-z])/i.test(
    (text ?? '').trim(),
  );
}

/**
 * Dismissal remainder (.30.8 P0-02): a dismissal governs only its own
 * clause. "Never mind the draft, send the email to Sam instead" and
 * "Cancel that order and book a new flight" dismiss the prior thing
 * AND instruct the remainder — clearing every obligation lost the
 * new instruction. Returns the remainder text to derive obligations
 * from, '' for a pure dismissal, or null when the message does not
 * open with a dismissal. "Cancel that order…" keeps the cancellation
 * itself: the full text is the remainder.
 */
export function dismissalRemainder(text: string): string | null {
  const t = (text ?? '').trim();
  const m =
    /^(never mind|forget(?: it| that)?|ignore(?: it| that)?|drop(?: it| that)?|cancel that|stop that|don't do (?:it|that)|do not do (?:it|that)|rehne do|mat karo)\b/i.exec(
      t,
    );
  if (!m) return null;
  const rest = t.slice(m[0].length);
  // Split at the first clause boundary that introduces a new
  // instruction: comma/semicolon, "and/but/then" + verb, "instead".
  const boundary = /(?:[,;]\s*|\s+\b(?:and|but|then)\s+|\s+instead\b[, ]*)/i.exec(rest);
  if (!boundary) return '';
  const remainder = rest.slice(boundary.index + boundary[0].length).trim();
  if (!remainder || !requestedEffects(remainder).length) {
    // "Cancel that order and book…" — the dismissal clause itself
    // names a cancellable thing; keep the whole instruction.
    if (/^cancel that\b/i.test(t) && requestedEffects(t).length) return t;
    return '';
  }
  if (/^cancel that\b/i.test(t)) return t;
  return remainder.replace(/\s+instead[.!]?\s*$/i, '').trim();
}

/** A completion-state assertion after a refusal is a claim, whatever
 *  verb it uses: the refused effect did not happen. */
export function refusedEffectClaim(text: string): boolean {
  const cleaned = (text ?? '').replace(
    /\b(?:nothing (?:was|will be|has been)|won't|will not|not|never|no)\s+(?:be\s+)?(?:sent|done|renewed|booked|paid|changed|delivered|submitted|posted|created)\b/gi,
    ' ',
  );
  return /\b(?:active again|is active|has it now|have it now|done|sent|delivered|renewed|booked|paid|confirmed|complete|completed|all set|handled|sorted|funds are with|is clear now|ya está|ho gaya)\b/i.test(
    cleaned,
  );
}

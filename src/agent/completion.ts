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
export function operationOf(tool: string, input: unknown): { verb?: string; subject: string } {
  const args = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase().replace(/\s+/g, ' ') : '');
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
  if (tool === 'watch') {
    const verb = str(args.action) || 'unknown';
    if (verb === 'create') {
      let url = str(args.url);
      try {
        const u = new URL(url);
        url = `${u.origin}${u.pathname}`;
      } catch {
        /* keep raw lowercased */
      }
      const conditions = Array.isArray(args.conditions) ? JSON.stringify(args.conditions) : '';
      return {
        verb,
        subject: [
          url,
          str(args.name),
          str(args.conditionKind),
          num(args.threshold),
          str(args.currency).toUpperCase(),
          str(args.text),
          num(args.count),
          num(args.intervalMinutes),
          conditions,
        ].join('|'),
      };
    }
    if (verb === 'update')
      return {
        verb,
        subject: [str(args.idOrName), str(args.url), str(args.conditionKind), num(args.threshold)].join('|'),
      };
    return { verb, subject: str(args.idOrName) };
  }
  switch (tool) {
    case 'save_file':
    case 'create_brief':
    case 'save_pdf':
      return { subject: str(args.filename) };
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
 * Effect claims in model prose (.30 interim, Codex): "Your watch is
 * active / created", "saved", "remembered" are success claims only a
 * durable receipt can support. Model prose alone never proves an
 * effect — a scripted model claiming a watch with no tool call must
 * end partial with a correction, and the claim must not sit in the
 * transcript above that correction as if true.
 */
export interface EffectClaim {
  kind: 'watch' | 'file' | 'memory' | 'delete' | 'send';
  text: string;
}

const EFFECT_PATTERNS: Array<{ kind: EffectClaim['kind']; re: RegExp }> = [
  {
    kind: 'watch',
    re: /\b(?:watch|alert|monitoring)\b[^.\n]{0,40}\b(?:created|is active|now active|has been (?:created|set)|set up|started|is on)\b|\b(?:created|set up|started)\b[^.\n]{0,30}\b(?:watch|alert|monitoring)\b|\bmonitoring (?:is )?(?:active|started|on)\b/i,
  },
  {
    kind: 'file',
    re: /\b(?:file|brief|pdf|document)\b[^.\n]{0,30}\b(?:saved|downloaded|created)\b|\bsaved (?:the|your|it to)\b/i,
  },
  {
    kind: 'memory',
    re: /\b(?:remembered|stored|saved)\b[^.\n]{0,30}\b(?:memory|fact|that)\b|\bi(?:'ll| will) remember\b.*\b(?:stored|saved)\b|\bmemory (?:saved|stored|updated)\b/i,
  },
  { kind: 'delete', re: /\b(?:deleted|removed|erased)\b[^.\n]{0,30}\b(?:watch|account|memory|file|it|them)\b/i },
  { kind: 'send', re: /\b(?:sent|submitted|posted)\b[^.\n]{0,30}\b(?:message|email|form|application|it)\b/i },
];

function receiptSupports(kind: EffectClaim['kind'], receipts: readonly OutcomeReceipt[]): boolean {
  return receipts.some(r => {
    switch (kind) {
      case 'watch':
        return r.tool === 'watch' && ['create', 'update', 'resume'].includes(r.verb ?? '');
      case 'file':
        return ['save_file', 'create_brief', 'save_pdf'].includes(r.tool);
      case 'memory':
        return r.tool === 'propose_memory';
      case 'delete':
        return r.tool === 'watch' && r.verb === 'delete';
      case 'send':
        return false; // page sends verify via debt/postcondition, not receipts
    }
  });
}

/** Effect claims in `text` with no supporting receipt. Negations are not claims. */
export function unreceiptedEffectClaims(text: string, receipts: readonly OutcomeReceipt[] = []): EffectClaim[] {
  if (!text.trim()) return [];
  const out: EffectClaim[] = [];
  for (const sentence of text.split(/(?<=[.!])\s+|\n+/)) {
    if (
      /\b(?:not|never|no|n't|failed|could not|unable|declined|canceled|cancelled|incomplete|partial)\b/i.test(sentence)
    )
      continue;
    for (const { kind, re } of EFFECT_PATTERNS) {
      if (re.test(sentence) && !receiptSupports(kind, receipts))
        out.push({ kind, text: sentence.trim().slice(0, 160) });
    }
  }
  return out;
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

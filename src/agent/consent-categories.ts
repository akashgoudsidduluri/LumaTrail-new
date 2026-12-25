// Which consent categories the final request actually carries, read from
// the branch the request is built from — not from a flag the host passes.
// The consent check compares this set against the user's grant before any
// dispatch (Next-Step §C2): attachments, prior history and screenshots
// only travel when the grant names them.
import type { DataClass } from '../lumatrail/provider-consent';
import { OPTIONAL_CATEGORIES } from '../lumatrail/provider-consent';
import type { Entry } from '@src/store/types';

/** What one model call would carry, for the consent check before dispatch. */
export interface ConsentCallInfo {
  screenshots: boolean;
  /** Categories actually present in the final request. */
  categories: readonly DataClass[];
  purpose: 'turn' | 'compaction' | 'summary';
}

/** The run's approved scope, read fresh so a mid-run decision applies at once. */
export interface ConsentScope {
  exclude: ReadonlySet<DataClass>;
  sinceEntryId?: string;
  /** The profile name is in this run's system prompt (grant includes 'profile'). */
  profile?: boolean;
  /** Approved memory facts are in this run's system prompt (grant includes 'memory'). */
  memory?: boolean;
}

export interface ClassifyOptions {
  /**
   * The entry the current run started from (the triggering user message).
   * Anything before it is prior history; without it, the whole branch is
   * this run's.
   */
  sinceEntryId?: string;
  /** Categories the request builder left out; they are not carried. */
  exclude?: ReadonlySet<DataClass>;
}

/**
 * The categories present in what `toModelMessages` would send for this
 * branch. Conservative: a category is reported when any part of it could
 * reach the wire, so the grant check fails closed.
 */
export function classifyBranch(branch: Entry[], options: ClassifyOptions = {}): DataClass[] {
  const found = new Set<DataClass>();
  const since = options.sinceEntryId ? branch.findIndex(e => e.id === options.sinceEntryId) : -1;
  branch.forEach((entry, index) => {
    if (entry.type === 'compaction') {
      // A compaction summary stands in for earlier steps: prior history and
      // the observations it condensed.
      found.add('prior-history');
      found.add('observations');
      return;
    }
    if (entry.type !== 'message') return;
    if (since >= 0 && index < since) found.add('prior-history');
    const { role, parts } = entry.message;
    for (const part of parts) {
      if (part.type === 'text') {
        if (part.attached?.kind === 'file' || part.attached?.kind === 'selection') found.add('attachments');
        else if (part.attached?.kind === 'outline') found.add('observations');
        else if (role === 'user' && !entry.appOwned) {
          found.add('goal');
          found.add('messages');
        } else if (role === 'assistant') found.add('messages');
      } else if (part.type === 'image') {
        // An image on a tool result is a screenshot; on a user message it is
        // a file the user attached.
        found.add(role === 'tool' ? 'screenshots' : 'attachments');
      } else if (part.type === 'attachment' || part.type === 'selection') {
        found.add('attachments');
      } else if (part.type === 'tool-result') {
        found.add(part.isError ? 'tool-errors' : 'observations');
      } else if (part.type === 'tool-call') {
        found.add('messages');
      }
    }
  });
  for (const c of options.exclude ?? []) found.delete(c);
  return [...found];
}

/** Optional categories present in the conversation, for the consent card. */
export function presentOptional(branch: Entry[], sinceEntryId?: string): DataClass[] {
  const present = new Set(classifyBranch(branch, { sinceEntryId }));
  return OPTIONAL_CATEGORIES.filter(c => present.has(c));
}

/**
 * The categories a compaction/summary call carries: the earlier steps it
 * summarises are prior history and observations, sent as messages. No
 * attachments or screenshots are built into a summary request.
 */
export const SUMMARY_CATEGORIES: readonly DataClass[] = ['messages', 'prior-history', 'observations', 'tool-errors'];

/**
 * Memory controls (Stage 3): what the user can view, export (redacted)
 * and erase. "Facts" are only what the user themselves wrote in a
 * conversation — nothing inferred from pages or model replies.
 */
import { redactText } from './redaction';
import { scrubVaultValues } from './vault';
import type { VaultEntries } from './vault';

export interface ConversationMemory {
  id: string;
  title: string;
  updatedAt: string;
  /** User-written messages only, oldest first. */
  userFacts: string[];
  entryCount: number;
}

interface EntryLike {
  type?: string;
  appOwned?: unknown;
  message?: {
    role?: string;
    parts?: Array<{ type?: string; text?: string; attached?: unknown }>;
  };
}

/** Captured page content is not user writing (.30.7 P2-02): strip
 *  page-content blocks and app notes from a user message's text. */
export function stripCapturedContent(text: string): string {
  return text
    .replace(/<<<page-content [^>]*>>>[\s\S]*?<<<end-page-content [^>]*>>>/g, ' ')
    .replace(/^\[LumaTrail note:[^\]]*\]\s*$/gm, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** Extract user-written text from stored entries (app-owned notices excluded). */
export function userFactsFromEntries(entries: EntryLike[]): string[] {
  const facts: string[] = [];
  for (const e of entries) {
    if (e.type !== 'message' || e.appOwned || e.message?.role !== 'user') continue;
    const text = stripCapturedContent(
      (e.message.parts ?? [])
        .filter(p => p.type === 'text' && typeof p.text === 'string' && !p.attached)
        .map(p => p.text as string)
        .join('\n'),
    );
    if (text) facts.push(text);
  }
  return facts;
}

export function summarizeConversation(
  conversation: { id: string; title: string; updatedAt: string },
  entries: EntryLike[],
): ConversationMemory {
  return {
    id: conversation.id,
    title: conversation.title || '(untitled)',
    updatedAt: conversation.updatedAt,
    userFacts: userFactsFromEntries(entries),
    entryCount: entries.length,
  };
}

/** Redacted Markdown export: profile, instructions, per-conversation user facts. Vault values scrubbed. */
export function exportMemoryRedacted(input: {
  profileName: string;
  customInstructions: string;
  conversations: ConversationMemory[];
  vaultEntries?: VaultEntries;
  buildId: string;
  exportedAt?: string;
}): string {
  const clean = (s: string) => {
    let out = redactText(s).text;
    if (input.vaultEntries) out = scrubVaultValues(out, input.vaultEntries).text;
    return out;
  };
  const lines = [
    '# LumaTrail memory export (redacted)',
    '',
    `Build: ${input.buildId}`,
    `Exported: ${input.exportedAt ?? new Date().toISOString()}`,
    '',
    '## Profile',
    input.profileName ? clean(input.profileName) : '(no profile name set)',
    '',
    '## Custom instructions',
    input.customInstructions ? clean(input.customInstructions) : '(none)',
    '',
    `## Conversations (${input.conversations.length})`,
  ];
  for (const c of input.conversations) {
    lines.push('', `### ${clean(c.title)}`, `Updated: ${c.updatedAt} · entries: ${c.entryCount}`);
    if (!c.userFacts.length) lines.push('(no user messages)');
    for (const fact of c.userFacts) lines.push(`- ${clean(fact)}`);
  }
  lines.push('', 'Secrets, emails, phones, codes and vault values are redacted in this export.');
  return lines.join('\n');
}

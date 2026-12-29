// Conversations as append-only entry trees. The active branch is the path from the root to the conversation's leaf.
// Each write is awaited until its transaction completes, so an entry the caller was told about is on disk (the intent
// record before a mutation relies on this).
import { db } from './db';
import {
  currentPrincipal,
  ensurePrincipal,
  isPrincipal,
  ownerVisibleTo,
  QUARANTINE_OWNER,
  SEALED_LEGACY_MESSAGE,
} from './principal';
import type { Conversation, Entry, EntryBody, PermissionMode, RunRecord, StoredBlob } from './types';

export const TITLE_LENGTH = 60;

function now(): string {
  return new Date().toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}

/** A title from the user's first message: its start, on one line. */
export function titleFrom(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= TITLE_LENGTH) return line;
  return `${line.slice(0, TITLE_LENGTH - 1).trimEnd()}…`;
}

/**
 * A record without the model field that older versions stored (the model now lives with the live conversation):
 * writes spread the stored record, so the field is dropped on the next write.
 */
function current(record: Conversation): Conversation {
  if (!('model' in record)) return record;
  const copy = { ...record } as Conversation & { model?: unknown };
  delete copy.model;
  return copy;
}

export async function createConversation(init: {
  mode: PermissionMode;
  title?: string;
  tabs?: number[];
  /** Explicit owner (restore/import/tests); default: the current principal. */
  owner?: string;
}): Promise<Conversation> {
  const at = now();
  const conversation: Conversation = {
    id: newId(),
    // Ownership is assigned at creation and never changes (.30.2): the
    // principal signed in (or the local principal) at this moment owns
    // the conversation for its whole life.
    owner: init.owner ?? (await ensurePrincipal()),
    title: init.title ?? '',
    createdAt: at,
    updatedAt: at,
    leafId: null,
    mode: init.mode,
    tabs: init.tabs ?? [],
    status: 'idle',
  };
  await (await db()).put('conversations', conversation);
  return conversation;
}

export async function getConversation(id: string, principal?: string): Promise<Conversation | undefined> {
  const conversation = await (await db()).get('conversations', id);
  if (!conversation) return undefined;
  // Another principal's conversation does not exist for this caller:
  // direct open by id is filtered exactly like list/search (.30.2).
  return ownerVisibleTo(conversation.owner, principal ?? (await currentPrincipal())) ? conversation : undefined;
}

/** Unfiltered read for ownership administration (purge/claim/collect). */
export async function getConversationAnyOwner(id: string): Promise<Conversation | undefined> {
  return (await db()).get('conversations', id);
}

/** Newest first. A query matches the title, case-insensitively. */
/** Claim-once stamp (.30.9): legacy local-only conversations move
 *  to the first exact local principal that lists/collects, inside
 *  one IDB transaction so a racing second local id inherits none. */
export async function claimLegacyLocalConversations(principal: string): Promise<void> {
  if (!principal.startsWith('local:')) return;
  const database = await db();
  const tx = database.transaction(['conversations', 'blobs', 'runs'], 'readwrite');
  for (const store of ['conversations', 'blobs', 'runs'] as const) {
    const all = await tx.objectStore(store).getAll();
    for (const record of all)
      if (record.owner === 'local-only') await tx.objectStore(store).put({ ...record, owner: principal } as never);
  }
  await tx.done;
}

export async function listConversations(query?: string, principal?: string): Promise<Conversation[]> {
  const owner = principal ?? (await currentPrincipal());
  await claimLegacyLocalConversations(owner);
  const all = await (await db()).getAllFromIndex('conversations', 'updatedAt');
  const q = query?.trim().toLowerCase();
  return all.reverse().filter(c => ownerVisibleTo(c.owner, owner) && (!q || c.title.toLowerCase().includes(q)));
}

/** Every conversation regardless of owner (collect/purge/claim only). */
export async function listAllConversations(): Promise<Conversation[]> {
  return (await db()).getAll('conversations');
}

/**
 * Legacy conversations with no principal owner (pre-.30.2 records, or
 * imports stamped quarantined): visible to nobody, counted here so the
 * user can explicitly claim or discard them. Never auto-assigned to
 * the first account that signs in or collects history (.30.2).
 */
async function quarantinedConversations(): Promise<Conversation[]> {
  const all = await listAllConversations();
  return all.filter(c => !isPrincipal(c.owner));
}

/**
 * .30.3 P0-01: claim/discard of ownerless legacy conversations is
 * disabled at the storage boundary, for every principal (signed-in,
 * signed-out/local, same-email re-registration). A warning click cannot
 * establish who owned the data, so B must never be able to read or
 * destroy A's transcript. Records stay sealed: invisible to list,
 * search, export and sync, with no titles exposed. Delete-everything
 * (whole-device wipe) remains the only removal path.
 */
export async function claimQuarantinedConversations(_principal?: string): Promise<number> {
  throw new Error(SEALED_LEGACY_MESSAGE);
}

export async function discardQuarantinedConversations(): Promise<number> {
  throw new Error(SEALED_LEGACY_MESSAGE);
}

/** Count only — never titles/snippets — of sealed legacy conversations. */
export async function sealedConversationCount(): Promise<number> {
  return (await quarantinedConversations()).length;
}

export { QUARANTINE_OWNER };

export async function updateConversation(
  id: string,
  patch: Partial<Omit<Conversation, 'id' | 'createdAt'>>,
): Promise<Conversation | undefined> {
  const principal = await currentPrincipal();
  const database = await db();
  const tx = database.transaction('conversations', 'readwrite');
  const stored = await tx.store.get(id);
  if (!stored || !ownerVisibleTo(stored.owner, principal)) {
    await tx.done;
    return undefined;
  }
  // Owner is immutable: a patch can never move a conversation between
  // principals (.30.2).
  const rest = { ...patch };
  delete rest.owner;
  const next = { ...current(stored), ...rest, owner: stored.owner, updatedAt: patch.updatedAt ?? now() };
  await tx.store.put(next);
  await tx.done;
  return next;
}

/** Deletes a conversation with its entries, attachments and run record.
 *  Only its owning principal may delete it through this path. */
export async function deleteConversation(id: string): Promise<void> {
  const conversation = await getConversationAnyOwner(id);
  if (!conversation || !ownerVisibleTo(conversation.owner, await currentPrincipal())) return;
  await deleteConversationAnyOwner(id);
}

/** Unfiltered delete for purge/claim administration. */
export async function deleteConversationAnyOwner(id: string): Promise<void> {
  const database = await db();
  const tx = database.transaction(['conversations', 'entries', 'blobs', 'runs'], 'readwrite');
  await tx.objectStore('conversations').delete(id);
  for (const store of ['entries', 'blobs'] as const) {
    const keys = await tx.objectStore(store).index('conversationId').getAllKeys(id);
    for (const key of keys) await tx.objectStore(store).delete(key);
  }
  await tx.objectStore('runs').delete(id);
  await tx.done;
}

/**
 * Appends an entry under `parentId` (default: the current leaf) and makes it the leaf, in one transaction.
 * Resolves once the transaction is complete.
 */
export async function appendEntry<T extends EntryBody>(
  conversationId: string,
  body: T,
  options: { parentId?: string | null; keepLeaf?: boolean; id?: string } = {},
): Promise<Entry & T> {
  const principal = await currentPrincipal();
  const database = await db();
  const tx = database.transaction(['conversations', 'entries'], 'readwrite');
  const conversations = tx.objectStore('conversations');
  const conversation = await conversations.get(conversationId);
  if (!conversation || !ownerVisibleTo(conversation.owner, principal)) {
    await tx.done;
    throw new Error(`Conversation ${conversationId} does not exist`);
  }
  const entry = {
    ...body,
    id: options.id ?? newId(),
    parentId: options.parentId !== undefined ? options.parentId : conversation.leafId,
    conversationId,
    at: now(),
  } as Entry & T;
  await tx.objectStore('entries').put(entry);
  if (!options.keepLeaf) await conversations.put({ ...current(conversation), leafId: entry.id, updatedAt: entry.at });
  await tx.done;
  return entry;
}

/** Replaces an entry in place (used for entries that are updated as they complete, never for messages sent). */
export async function putEntry(entry: Entry): Promise<void> {
  const conversation = await getConversation(entry.conversationId);
  if (!conversation) throw new Error(`Conversation ${entry.conversationId} does not exist`);
  const database = await db();
  // Entry ownership is immutable (.30.9): an existing entry can never
  // be moved/overwritten into another conversation (another
  // principal's transcript must not be stolen by reusing its id).
  const existing = await database.get('entries', entry.id);
  if (existing && existing.conversationId !== entry.conversationId)
    throw new Error(`Entry ${entry.id} belongs to a different conversation`);
  await database.put('entries', entry);
}

export async function getEntries(conversationId: string): Promise<Entry[]> {
  if (!(await getConversation(conversationId))) return [];
  return (await db()).getAllFromIndex('entries', 'conversationId', conversationId);
}

/** The path from the root to `leafId` (default: the conversation's leaf), oldest first. */
export async function activeBranch(conversationId: string, leafId?: string | null): Promise<Entry[]> {
  const conversation = await getConversation(conversationId);
  const leaf = leafId !== undefined ? leafId : (conversation?.leafId ?? null);
  return branchFrom(await getEntries(conversationId), leaf);
}

export function branchFrom(entries: Entry[], leafId: string | null): Entry[] {
  const byId = new Map(entries.map(e => [e.id, e]));
  const path: Entry[] = [];
  let id = leafId;
  while (id) {
    const entry = byId.get(id);
    if (!entry) break;
    path.push(entry);
    id = entry.parentId;
  }
  return path.reverse();
}

export async function setLeaf(conversationId: string, leafId: string | null): Promise<void> {
  await updateConversation(conversationId, { leafId });
}

export async function getRun(conversationId: string): Promise<RunRecord | undefined> {
  if (!(await getConversation(conversationId))) return undefined;
  return (await db()).get('runs', conversationId);
}

const TERMINAL_RUN: ReadonlySet<string> = new Set(['done', 'failed', 'stopped', 'capped']);

/**
 * Write a run record (.30.4 P1-02). The read-check-write runs in ONE
 * IndexedDB transaction, and a terminal record for a runId can never
 * be written back to an unfinished state (or a different terminal
 * state) by a stale whole-record copy — the race that resurrected a
 * cancelled clarification question after Cancel/Escape. A new run
 * (new runId) may always replace the record. Returns whether the
 * write landed.
 */
export async function putRun(run: RunRecord): Promise<boolean> {
  const principal = await currentPrincipal();
  const database = await db();
  const tx = database.transaction(['runs', 'conversations'], 'readwrite');
  const runs = tx.objectStore('runs');
  const current = await runs.get(run.conversationId);
  if (
    current &&
    ((current.runId === run.runId && TERMINAL_RUN.has(current.status) && run.status !== current.status) ||
      // A stale whole-record copy from an older run must not overwrite
      // the newer run's record either.
      (current.runId !== run.runId && current.startedAt > run.startedAt))
  ) {
    await tx.done;
    return false;
  }
  const conversation = await tx.objectStore('conversations').get(run.conversationId);
  // Owner-bound write (.30.9): the conversation must exist, belong
  // to the current principal, and the run's owner must be that same
  // principal — a spoofed owner or a foreign conversation never lands.
  if (!conversation || conversation.owner !== principal || (run.owner && run.owner !== conversation.owner)) {
    await tx.done;
    return false;
  }
  await runs.put({ ...run, owner: conversation.owner, updatedAt: now() });
  await tx.done;
  return true;
}

/**
 * Atomically patch the stored run record (.30.4 P1-02): the mutator
 * sees the current record inside the transaction, so queue/steering/
 * pending-prompt writes can never resurrect fields a concurrent
 * terminal cancel cleared. Return null from the mutator to abort.
 * The terminal guard applies to the patched result too.
 */
export async function patchRun(
  conversationId: string,
  mutator: (current: RunRecord) => Partial<RunRecord> | null,
): Promise<RunRecord | undefined> {
  const principal = await currentPrincipal();
  const database = await db();
  const tx = database.transaction(['runs', 'conversations'], 'readwrite');
  const runs = tx.objectStore('runs');
  const current = await runs.get(conversationId);
  if (!current) {
    await tx.done;
    return undefined;
  }
  // Owner-bound patch (.30.9): another principal's run record is
  // invisible here, and owner/conversationId are immutable in a patch.
  const conversation = await tx.objectStore('conversations').get(conversationId);
  if (!conversation || conversation.owner !== principal) {
    await tx.done;
    return undefined;
  }
  const patch = mutator(current);
  if (!patch) {
    await tx.done;
    return current;
  }
  const rest = { ...patch };
  delete rest.owner;
  const next: RunRecord = { ...current, ...rest, conversationId, owner: conversation.owner, updatedAt: now() };
  if (next.runId === current.runId && TERMINAL_RUN.has(current.status) && next.status !== current.status) {
    await tx.done;
    return current;
  }
  await runs.put(next);
  await tx.done;
  return next;
}

export async function listRuns(): Promise<RunRecord[]> {
  const owner = await currentPrincipal();
  const [runs, conversations] = await Promise.all([(await db()).getAll('runs'), listAllConversations()]);
  const visible = new Set(conversations.filter(c => ownerVisibleTo(c.owner, owner)).map(c => c.id));
  return runs.filter(r => visible.has(r.conversationId));
}

export async function putBlob(blob: StoredBlob): Promise<void> {
  const principal = await currentPrincipal();
  const database = await db();
  const tx = database.transaction(['blobs', 'conversations'], 'readwrite');
  const existing = await tx.objectStore('blobs').get(blob.id);
  // Blob ownership is immutable (.30.9): an existing blob keeps its
  // owner and may only move from unassigned into a conversation of
  // that same owner — never across principals.
  if (existing?.owner && blob.owner && existing.owner !== blob.owner) {
    await tx.done;
    throw new Error(`Blob ${blob.id} belongs to a different principal`);
  }
  if (existing && existing.conversationId && existing.conversationId !== blob.conversationId) {
    await tx.done;
    throw new Error(`Blob ${blob.id} belongs to a different conversation`);
  }
  let owner = existing?.owner ?? blob.owner;
  if (blob.conversationId) {
    const conversation = await tx.objectStore('conversations').get(blob.conversationId);
    if (!conversation || conversation.owner !== principal) {
      await tx.done;
      throw new Error(`Conversation ${blob.conversationId} does not exist`);
    }
    if (owner && owner !== conversation.owner) {
      await tx.done;
      throw new Error(`Blob ${blob.id} belongs to a different principal`);
    }
    owner = conversation.owner;
  } else {
    if (owner && owner !== principal) {
      await tx.done;
      throw new Error(`Blob ${blob.id} belongs to a different principal`);
    }
    owner = principal;
  }
  await tx.objectStore('blobs').put({ ...blob, owner });
  await tx.done;
}

export async function getBlob(id: string): Promise<StoredBlob | undefined> {
  const principal = await currentPrincipal();
  const database = await db();
  const blob = await database.get('blobs', id);
  if (!blob) return undefined;
  if (blob.owner) return blob.owner === principal ? blob : undefined;
  // Unowned legacy blob: visible only inside its own conversation,
  // and only to that conversation's owner.
  if (!blob.conversationId) return undefined;
  const conversation = await database.get('conversations', blob.conversationId);
  return conversation?.owner === principal ? blob : undefined;
}

export async function listBlobs(conversationId: string): Promise<StoredBlob[]> {
  if (!(await getConversation(conversationId))) return [];
  return (await db()).getAllFromIndex('blobs', 'conversationId', conversationId);
}

/**
 * Purge every record of one principal (.30.2 account deletion): its
 * conversations with entries/attachments/run records. Other
 * principals and quarantined legacy records are untouched.
 */
export async function purgePrincipalConversations(principal: string): Promise<number> {
  const mine = (await listAllConversations()).filter(c => c.owner === principal);
  for (const c of mine) await deleteConversationAnyOwner(c.id);
  await deleteOrphanPrincipalRecords(principal);
  return mine.length;
}

/** Orphan blobs/runs owned by a principal (.30.9): records whose
 *  conversation is already gone must not survive an erase/purge. */
async function deleteOrphanPrincipalRecords(principal: string): Promise<void> {
  const database = await db();
  const tx = database.transaction(['blobs', 'runs'], 'readwrite');
  for (const blob of await tx.objectStore('blobs').getAll())
    if (blob.owner === principal) await tx.objectStore('blobs').delete(blob.id);
  for (const run of await tx.objectStore('runs').getAll())
    if (run.owner === principal) await tx.objectStore('runs').delete(run.conversationId);
  await tx.done;
}

/**
 * Erase one principal's conversation memory (.30.8 P0-14): only its
 * own conversations (plus the legacy local-only label when the
 * principal is the device-local one). Other principals and sealed
 * legacy records are untouched — Settings "Erase all memory" must
 * never clear every account on the device.
 */
export async function deletePrincipalMemory(principal?: string): Promise<number> {
  const owner = principal ?? (await currentPrincipal());
  // Exact scope (.30.9): only this principal's conversations, plus
  // its orphan blobs/runs. The legacy local-only label is a separate
  // partition and is erased only when explicitly named.
  const mine = (await listAllConversations()).filter(
    c => c.owner === owner || (owner.startsWith('local:') && c.owner === 'local-only'),
  );
  for (const c of mine) await deleteConversationAnyOwner(c.id);
  await deleteOrphanPrincipalRecords(owner);
  if (owner.startsWith('local:')) await deleteOrphanPrincipalRecords('local-only');
  return mine.length;
}

export async function deleteEverything(): Promise<void> {
  const database = await db();
  const names = ['conversations', 'entries', 'runs', 'blobs'] as const;
  const tx = database.transaction([...names], 'readwrite');
  await Promise.all(names.map(name => tx.objectStore(name).clear()));
  await tx.done;
}

// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// Sync category collect/apply. Per-category opt-in; history off by
// default. Plaintext exists only on this device, inside the envelope.
//
// Token binding: the session token is bound to the server base URL +
// account email it was issued for (tokenServerUrl/tokenEmail). Any
// server or account change clears the token (and the per-account sync
// versions) in setSyncConfig — the single write path — so a token can
// never be sent to a different server, nor left labelled as a different
// account after a failed switch. Legacy configs with a token but no
// binding are treated as unbound and the token is dropped (sign in
// again) rather than trusted.
//
// .30.2 (Codex .30.1 P0): history is principal-scoped. Each
// conversation record carries its immutable owning principal
// (server+account id, or the device-local principal id — never email):
// collect only ever includes the current principal's conversations,
// legacy unowned conversations are sealed (no claim path exists)
// (never assigned to the first collector), apply holds back another
// principal's records and quarantines legacy ones, and memory/history
// collect+apply refuse a stale principal (captured under A, executed
// after a switch to B) instead of crossing accounts.
import {
  decodeBase64Strict,
  parseCategoryPlaintext,
  planHistoryMerge,
  SYNC_CATEGORIES,
  SYNC_MAX_PLAINTEXT_CHARS,
  SYNC_MAX_VERSION,
} from '../lumatrail/sync';
import { db } from './db';
import { claimLegacyLocalConversations } from './conversations';
import type { Conversation, Entry, StoredBlob } from './types';
import type { HistoryData, SyncCategory } from '../lumatrail/sync';
import { normalizeSyncEmail, tokenBindingMatches, validateSyncServerUrl } from '../lumatrail/sync-config';
import { listMemoryFacts, LOCAL_ONLY_WORKSPACE, writeMemoryFacts } from './long-term-memory';
import { settingsStorage, mergeSettings } from './settings';
import { readVaultRecord, writeVaultRecord } from './vault';
import { bumpIdentityEpoch } from './generation';
import {
  currentPrincipal,
  isLocalPrincipal,
  isPrincipal,
  ownerVisibleTo,
  QUARANTINE_OWNER,
  syncPrincipal,
  validPrincipalId,
} from './principal';

export interface SyncConfig {
  serverUrl: string;
  email: string;
  token: string;
  /** Server base URL the token was issued by; '' when signed out. */
  tokenServerUrl: string;
  /** Account email the token was issued for; '' when signed out. */
  tokenEmail: string;
  /** Immutable server account id (.30.2); '' until issued/backfilled. */
  principalId: string;
  /** Account id the token was issued for; '' when signed out. */
  tokenPrincipalId: string;
  deviceId: string;
  googleClientId: string;
  categories: Record<SyncCategory, boolean>;
  /** Cursor of the currently configured owner (mirror of cursors[owner]). */
  versions: Partial<Record<SyncCategory, number>>;
  /**
   * Per-owner cursors (.25 Phase 1C), keyed by `${serverUrl}|${email}`.
   * Switching accounts loads that owner's cursor instead of resetting or
   * inheriting the previous account's; a late completion may only ever
   * advance its own owner's partition.
   */
  cursors: Record<string, Partial<Record<SyncCategory, number>>>;
}

/**
 * Session/deletion scope, worded once for every surface that shows
 * these controls (.30.5 P2-03 + deletion clarification). The session
 * token lives in this Chrome profile so sync survives restarts; the
 * default server expires a session 30 days after sign-in (a
 * self-hosted server may set its own lifetime).
 */
export const SESSION_LIFETIME_NOTE =
  'Staying signed in stores a session token in this Chrome profile. On the default server a session expires 30 days after sign-in; a self-hosted server may differ.';
export const SIGN_OUT_SCOPE_NOTE =
  'Sign out asks the server to revoke this device’s session and deletes the stored token here either way (if the server is unreachable, its copy expires on its own). It does not delete local data, your account, or synced ciphertext — signing back in restores sync.';
export const DELETE_ACCOUNT_SCOPE_NOTE =
  'Delete sync account removes the account, its sessions and all synced ciphertext on the server. Local data on this device and any backup file you exported stay where they are.';
export const LOCAL_DELETE_SCOPE_NOTE =
  'Deleting here removes data from this device only. It does not sign you out, delete your sync account, remove synced ciphertext on the server, or delete backup files you exported.';

/** Partition key for one sync owner; '' when no account is configured. */
export const syncOwnerKey = (serverUrl: string, email: string): string =>
  serverUrl && email ? `${serverUrl}|${email}` : '';

/**
 * Workspace/principal for a sync account (.30.2): server + immutable
 * account id, never email. The third argument is the account id; the
 * email only proves the binding. Without an account id the workspace
 * is the pending-principal partition, which reaches no legacy data.
 */
export const memoryWorkspaceForOwner = (serverUrl: string, _email: string, accountId = ''): string =>
  serverUrl && validPrincipalId(accountId)
    ? syncPrincipal(serverUrl, accountId)
    : serverUrl
      ? `sync:${serverUrl}|pending-principal`
      : LOCAL_ONLY_WORKSPACE;

/** Memory workspace for a config: the token-bound principal, else local-only. */
export function memoryWorkspaceFor(
  config: Pick<SyncConfig, 'token' | 'tokenServerUrl' | 'tokenEmail' | 'principalId' | 'tokenPrincipalId'>,
): string {
  if (!config.token) return LOCAL_ONLY_WORKSPACE;
  const accountId =
    validPrincipalId(config.tokenPrincipalId) && config.principalId === config.tokenPrincipalId
      ? config.tokenPrincipalId
      : '';
  return memoryWorkspaceForOwner(config.tokenServerUrl, config.tokenEmail, accountId);
}

/**
 * Fail closed on a stale workspace (.30.1 P1-3): memory/history work
 * captured under account A must not collect or apply after a switch to
 * B (or sign-out), even if an upstream epoch check was missed.
 */
/** Resolve the legacy local-only label to the exact device-local
 *  principal when signed out (.30.9): a signed-out backup collects
 *  exactly this local principal's partition — never every local
 *  principal (wildcard) and never the empty legacy partition. */
export async function resolveSyncWorkspace(workspace: string): Promise<string> {
  if (workspace !== LOCAL_ONLY_WORKSPACE) return workspace;
  const config = await getSyncConfig();
  if (config.token) return workspace;
  return currentPrincipal();
}

async function assertWorkspaceCurrent(workspace: string, what: string): Promise<void> {
  const config = await getSyncConfig();
  const current = config.token ? memoryWorkspaceFor(config) : await currentPrincipal();
  const resolved = await resolveSyncWorkspace(workspace);
  const same = resolved === current;
  if (!same)
    throw new Error(
      `${what}: the account/workspace changed since this operation started — aborted; nothing was collected or applied under the new account. Retry under the current account.`,
    );
}

/**
 * Drop conversations owned by another workspace (and their entries /
 * blobs) from incoming history: applying B's backup must not overwrite
 * or merge into A's on-device conversation with the same ID.
 */
function scopeIncomingHistory(
  data: HistoryData,
  owners: Record<string, string>,
  workspace: string,
): { data: HistoryData; heldBack: number; includedIds: string[] } {
  const includedIds: string[] = [];
  let heldBack = 0;
  const conversations = data.conversations.filter(c => {
    const id = typeof c.id === 'string' ? c.id : '';
    // The record's own owner (.30.2) and any on-device record with the
    // same id both bind: another principal's conversation is held back
    // whoever presents the backup. Legacy/unowned records are included
    // only as quarantine (stamped by the caller), never as the
    // applying principal's own history.
    const recordOwner = typeof c.owner === 'string' ? c.owner : undefined;
    const localOwner = id ? owners[id] : undefined;
    const foreign = (o: string | undefined) =>
      !!o && isPrincipal(o) && !ownerVisibleTo(o, workspace) && !(isLocalPrincipal(o) && isLocalPrincipal(workspace));
    if (foreign(recordOwner) || foreign(localOwner)) {
      heldBack += 1;
      return false;
    }
    if (id) includedIds.push(id);
    return true;
  });
  if (!heldBack) return { data, heldBack, includedIds };
  const included = new Set(includedIds);
  return {
    data: {
      ...data,
      conversations,
      entries: data.entries.filter(e => included.has(e.conversationId as string)),
      blobs: data.blobs.filter(b => included.has(b.conversationId as string)),
    },
    heldBack,
    includedIds,
  };
}
export const SYNC_CONFIG_KEY = 'lt.sync.v1';
const DEFAULTS: SyncConfig = {
  serverUrl: '',
  email: '',
  token: '',
  tokenServerUrl: '',
  tokenEmail: '',
  principalId: '',
  tokenPrincipalId: '',
  deviceId: '',
  googleClientId: '',
  categories: { vault: true, memory: true, settings: true, history: false },
  versions: {},
  cursors: {},
};

const str = (v: unknown, max: number): string => (typeof v === 'string' && v.length <= max ? v : '');

function sanitizeCategories(raw: unknown): Record<SyncCategory, boolean> {
  const out = { ...DEFAULTS.categories };
  if (raw && typeof raw === 'object' && !Array.isArray(raw))
    for (const c of SYNC_CATEGORIES)
      if (typeof (raw as Record<string, unknown>)[c] === 'boolean') out[c] = (raw as Record<string, boolean>)[c];
  return out;
}
function sanitizeVersions(raw: unknown): Partial<Record<SyncCategory, number>> {
  const out: Partial<Record<SyncCategory, number>> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw))
    for (const c of SYNC_CATEGORIES) {
      const v = (raw as Record<string, unknown>)[c];
      if (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= SYNC_MAX_VERSION) out[c] = v as number;
    }
  return out;
}

/** Canonical server URL or '' (never persist a URL credentials may not go to). */
function canonicalServerUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const check = validateSyncServerUrl(raw);
  return check.ok ? check.url : '';
}

function sanitizeCursors(raw: unknown): Record<string, Partial<Record<SyncCategory, number>>> {
  const out: Record<string, Partial<Record<SyncCategory, number>>> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw))
    for (const [key, value] of Object.entries(raw as Record<string, unknown>).slice(-32)) {
      if (!key || key.length > 600 || !key.includes('|')) continue;
      out[key] = sanitizeVersions(value);
    }
  return out;
}

function sanitize(raw: unknown): SyncConfig {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Partial<SyncConfig>;
  const c: SyncConfig = {
    serverUrl: canonicalServerUrl(r.serverUrl),
    email: normalizeSyncEmail(str(r.email, 254)),
    token: str(r.token, 512),
    tokenServerUrl: canonicalServerUrl(r.tokenServerUrl),
    tokenEmail: normalizeSyncEmail(str(r.tokenEmail, 254)),
    principalId: validPrincipalId(r.principalId) ? r.principalId : '',
    tokenPrincipalId: validPrincipalId(r.tokenPrincipalId) ? r.tokenPrincipalId : '',
    deviceId: str(r.deviceId, 128),
    googleClientId: str(r.googleClientId, 256),
    categories: sanitizeCategories(r.categories),
    versions: sanitizeVersions(r.versions),
    cursors: sanitizeCursors(r.cursors),
  };
  // Fail closed: a token whose binding does not match the configured
  // server + account (including legacy unbound tokens) is dropped.
  if (c.token && !tokenBindingMatches({ serverUrl: c.tokenServerUrl, email: c.tokenEmail }, c.serverUrl, c.email)) {
    c.token = '';
    c.tokenServerUrl = '';
    c.tokenEmail = '';
    c.principalId = '';
    c.tokenPrincipalId = '';
  }
  if (!c.token) {
    c.tokenServerUrl = '';
    c.tokenEmail = '';
    c.principalId = '';
    c.tokenPrincipalId = '';
  }
  // A principal id that does not match the token's is not an identity.
  if (c.principalId !== c.tokenPrincipalId) c.principalId = c.tokenPrincipalId;
  return c;
}

export async function getSyncConfig(): Promise<SyncConfig> {
  const got = await chrome.storage.local.get(SYNC_CONFIG_KEY);
  const stored = got[SYNC_CONFIG_KEY] as Partial<SyncConfig> | undefined;
  const c = sanitize(stored);
  if (!c.deviceId) c.deviceId = crypto.randomUUID();
  // Persist the sanitized form when a stored config exists and differs
  // (dropped unbound token, canonical URL) so stale state cannot reappear.
  // An absent config is NOT written back: a read after delete-everything
  // (e.g. a late sync completion checking identity) must not resurrect
  // lt.sync.v1. The deviceId is persisted by the first real write.
  if (stored !== undefined && JSON.stringify(stored) !== JSON.stringify(c))
    await chrome.storage.local.set({ [SYNC_CONFIG_KEY]: c });
  return c;
}

export async function setSyncConfig(patch: Partial<SyncConfig>): Promise<SyncConfig> {
  const current = await getSyncConfig();
  const next = sanitize({ ...current, ...patch });
  const currentOwner = syncOwnerKey(current.serverUrl, current.email);
  const nextOwner = syncOwnerKey(next.serverUrl, next.email);
  // Preserve the outgoing owner's cursor in its partition.
  if (currentOwner) next.cursors = { ...next.cursors, [currentOwner]: current.versions };
  if (patch.versions !== undefined) {
    // Explicit cursor write belongs to the resulting owner only.
    if (nextOwner) next.cursors = { ...next.cursors, [nextOwner]: next.versions };
  } else if (nextOwner !== currentOwner) {
    // Account/server switch: load the new owner's partitioned cursor
    // (never inherit the previous account's, never lose it either).
    next.versions = next.cursors[nextOwner] ?? {};
  } else if (nextOwner) {
    next.cursors = { ...next.cursors, [nextOwner]: next.versions };
  }
  // Any identity change (server, account, token, category opt-ins)
  // invalidates in-flight sync work bound to the previous identity.
  const identityChanged =
    next.serverUrl !== current.serverUrl ||
    next.email !== current.email ||
    next.token !== current.token ||
    next.tokenServerUrl !== current.tokenServerUrl ||
    next.tokenEmail !== current.tokenEmail ||
    next.principalId !== current.principalId ||
    next.tokenPrincipalId !== current.tokenPrincipalId ||
    JSON.stringify(next.categories) !== JSON.stringify(current.categories);
  if (identityChanged) bumpIdentityEpoch();
  await chrome.storage.local.set({ [SYNC_CONFIG_KEY]: next });
  return next;
}

/**
 * Advance one owner's partitioned cursor (.25 C). Used for a push that was
 * dispatched under owner A and answered after a switch to B: the write
 * landed on A, so only A's partition moves; B's cursor is untouched.
 * Callers hold the data lock and have epoch-checked the commit.
 */
export async function commitSyncCursor(
  serverUrl: string,
  email: string,
  category: SyncCategory,
  version: number,
): Promise<void> {
  const owner = syncOwnerKey(serverUrl, email);
  if (!owner) return;
  const config = await getSyncConfig();
  const partition = { ...(config.cursors[owner] ?? {}) };
  partition[category] = Math.max(partition[category] ?? 0, version);
  const next: SyncConfig = { ...config, cursors: { ...config.cursors, [owner]: partition } };
  if (syncOwnerKey(config.serverUrl, config.email) === owner) next.versions = partition;
  await chrome.storage.local.set({ [SYNC_CONFIG_KEY]: sanitize(next) });
}

export interface CollectedCategory {
  plaintext: string;
  /** Human count for the result line, e.g. "3 conversation(s), 12 entries". */
  summary: string;
}

const b64encode = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
};

/**
 * Collect a category's plaintext + an honest count summary. History reads
 * the real IndexedDB conversations/entries/blobs (.24; it used to read
 * legacy chrome.storage keys that hold no conversations, so backups
 * silently contained 0 chats). Oversized history fails loudly here
 * instead of producing a backup that restores nothing.
 */
/**
 * Returns null for a category with nothing to collect yet (no vault):
 * first push/export skips it with an explanation instead of failing the
 * whole operation (.24; a new account's default push used to throw
 * "No vault exists to sync").
 */
export async function collectCategory(
  category: SyncCategory,
  workspace: string = LOCAL_ONLY_WORKSPACE,
): Promise<CollectedCategory | null> {
  switch (category) {
    case 'vault': {
      const record = await readVaultRecord();
      if (!record) return null;
      return { plaintext: JSON.stringify(record), summary: `${record.entryNames.length} vault entr(ies)` };
    }
    case 'memory': {
      workspace = await resolveSyncWorkspace(workspace);
      await assertWorkspaceCurrent(workspace, 'Memory sync');
      const facts = await listMemoryFacts(workspace);
      return { plaintext: JSON.stringify(facts), summary: `${facts.length} memory fact(s)` };
    }
    case 'settings': {
      const s = await settingsStorage.get();
      const { profileName, customInstructions, theme, uiLanguage, responseLanguage, dictationLanguage } = s;
      return {
        plaintext: JSON.stringify({
          profileName,
          customInstructions,
          theme,
          uiLanguage,
          responseLanguage,
          dictationLanguage,
        }),
        summary: 'settings',
      };
    }
    case 'history': {
      workspace = await resolveSyncWorkspace(workspace);
      await assertWorkspaceCurrent(workspace, 'History sync');
      await claimLegacyLocalConversations(workspace);
      const database = await db();
      // One read transaction: a consistent snapshot, not three reads
      // that can straddle a concurrent write (.25 E).
      const readTx = database.transaction(['conversations', 'entries', 'blobs'], 'readonly');
      const [allConversations, allEntries, allBlobs] = await Promise.all([
        readTx.objectStore('conversations').getAll(),
        readTx.objectStore('entries').getAll(),
        readTx.objectStore('blobs').getAll(),
      ]);
      await readTx.done;
      // Principal selection (.30.2): only conversations owned by this
      // principal collect. Another principal's are held back; legacy
      // unowned conversations are quarantined and are NEVER claimed by
      // the first account to collect — the user claims them explicitly
      // in Settings → Memory. No sidecar registry: the record's owner
      // field is authoritative and has no 10,000-row truncation.
      const conversations: typeof allConversations = [];
      let heldBack = 0;
      let quarantined = 0;
      for (const conversation of allConversations) {
        if (ownerVisibleTo(conversation.owner, workspace)) conversations.push(conversation);
        else if (isPrincipal(conversation.owner)) heldBack += 1;
        else quarantined += 1;
      }
      const includedIds = new Set(conversations.map(c => c.id));
      const entries = allEntries.filter(e => includedIds.has(e.conversationId));
      // Owner-blind blob guard (.30.9): a blob naming an included
      // conversation but owned by another principal never collects.
      const ownerByConversation = new Map(conversations.map(c => [c.id, c.owner]));
      const blobs = allBlobs.filter(
        b => includedIds.has(b.conversationId) && (!b.owner || b.owner === ownerByConversation.get(b.conversationId)),
      );
      const data: HistoryData = {
        kind: 'lumatrail-history',
        v: 2,
        conversations: conversations.map(c => ({ ...c, tabs: [] })),
        entries: entries as unknown as Array<Record<string, unknown>>,
        blobs: await Promise.all(
          blobs.map(async b => ({
            id: b.id,
            conversationId: b.conversationId,
            name: b.name,
            mimeType: b.mimeType,
            size: b.size,
            createdAt: b.createdAt,
            dataBase64: b64encode(new Uint8Array(await b.data.arrayBuffer())),
          })),
        ),
      };
      const plaintext = JSON.stringify(data);
      if (plaintext.length > SYNC_MAX_PLAINTEXT_CHARS)
        throw new Error(
          `history: ${conversations.length} conversation(s) are too large to sync/backup in one envelope ` +
            `(${plaintext.length} chars over the ${SYNC_MAX_PLAINTEXT_CHARS} cap) — nothing was exported for history. ` +
            'Delete large conversations/attachments or export them individually.',
        );
      return {
        plaintext,
        summary:
          `${conversations.length} conversation(s), ${entries.length} entries, ${blobs.length} attachment(s)` +
          (quarantined
            ? `; ${quarantined} legacy conversation(s) sealed (no proven owner; they cannot be viewed, claimed or discarded — only Delete everything removes them)`
            : '') +
          (heldBack ? `; ${heldBack} conversation(s) held back (another principal)` : ''),
      };
    }
    default:
      return null;
  }
}

/**
 * Apply decrypted plaintext for a category. The plaintext is parsed and
 * schema/allowlist-validated first (parseCategoryPlaintext); only the
 * validated data is written. Returns an honest count summary — history
 * from a pre-.24 backup reports 0 conversations restored, not success.
 * History merges by id into IndexedDB in one transaction; existing
 * conversations not in the backup are kept.
 */
export async function applyCategory(
  category: SyncCategory,
  plaintext: string,
  workspace: string = LOCAL_ONLY_WORKSPACE,
): Promise<string> {
  const parsed = parseCategoryPlaintext(category, plaintext);
  switch (parsed.category) {
    case 'vault':
      await writeVaultRecord(parsed.data);
      return `${parsed.data.entryNames.length} vault entr(ies)`;
    case 'memory':
      workspace = await resolveSyncWorkspace(workspace);
      await assertWorkspaceCurrent(workspace, 'Memory sync');
      await writeMemoryFacts(parsed.data, workspace);
      return `${parsed.data.length} memory fact(s)`;
    case 'settings': {
      const current = await settingsStorage.get();
      await settingsStorage.set(mergeSettings({ ...current, ...parsed.data }));
      return 'settings';
    }
    case 'history': {
      workspace = await resolveSyncWorkspace(workspace);
      await assertWorkspaceCurrent(workspace, 'History sync');
      const { legacyKeys } = parsed.data;
      if (legacyKeys !== undefined)
        return `0 conversation(s) restored — this is a pre-.24 history backup (${legacyKeys} legacy key(s), no conversations in it); re-export from the device that has the chats`;
      const database = await db();
      const localOwners: Record<string, string> = {};
      for (const c of await database.getAll('conversations')) if (c.owner) localOwners[c.id] = c.owner;
      const scoped = scopeIncomingHistory(parsed.data, localOwners, workspace);
      const tx = database.transaction(['conversations', 'entries', 'blobs'], 'readwrite');
      const [localConversations, localEntries, localBlobs] = await Promise.all([
        tx.objectStore('conversations').getAll(),
        tx.objectStore('entries').getAll(),
        tx.objectStore('blobs').getAll(),
      ]);
      // Conflict-safe merge (.25 E): stale/divergent rows keep the local
      // version; counts say added/unchanged/updated/conflict honestly.
      const plan = planHistoryMerge(
        {
          conversations: localConversations as unknown as Array<Record<string, unknown>>,
          entries: localEntries as unknown as Array<Record<string, unknown>>,
          blobs: localBlobs.map(b => ({
            id: b.id,
            conversationId: b.conversationId,
            name: b.name,
            mimeType: b.mimeType,
            size: b.size,
          })),
        },
        scoped.data,
      );
      for (const c of plan.writeConversations) await tx.objectStore('conversations').put(c as unknown as Conversation);
      // Foreign-id guards (.30.9): an incoming entry/blob whose id
      // already exists under a different conversation (another
      // principal's) is never overwritten/moved by a restore.
      const localEntryConversation = new Map(localEntries.map(e => [e.id, e.conversationId]));
      for (const e of plan.writeEntries) {
        const existingConversation = localEntryConversation.get(e.id as string);
        if (existingConversation && existingConversation !== e.conversationId) continue;
        await tx.objectStore('entries').put(e as unknown as Entry);
      }
      const localBlobById = new Map(localBlobs.map(b => [b.id, b]));
      const incomingConversationOwner = new Map(
        scoped.data.conversations.map(c => [c.id as string, typeof c.owner === 'string' ? c.owner : undefined]),
      );
      for (const b of plan.writeBlobs) {
        const existingBlob = localBlobById.get(b.id as string);
        if (existingBlob && existingBlob.conversationId && existingBlob.conversationId !== b.conversationId) continue;
        if (existingBlob?.owner && isPrincipal(existingBlob.owner) && !ownerVisibleTo(existingBlob.owner, workspace))
          continue;
        const bytes =
          b.dataBase64 === '' ? new Uint8Array(0) : decodeBase64Strict(b.dataBase64, 0, SYNC_MAX_PLAINTEXT_CHARS)!;
        // Owner-stamped blob (.30.9): the conversation's resolved
        // owner, never owner-blind.
        const recordOwner = incomingConversationOwner.get(b.conversationId as string);
        const blobOwner =
          isPrincipal(recordOwner) && ownerVisibleTo(recordOwner, workspace)
            ? recordOwner!
            : isLocalPrincipal(recordOwner) && isLocalPrincipal(workspace)
              ? workspace
              : QUARANTINE_OWNER;
        const blob: StoredBlob = {
          id: b.id as string,
          conversationId: b.conversationId as string,
          owner: blobOwner,
          name: b.name as string,
          mimeType: b.mimeType as string,
          size: b.size as number,
          createdAt: b.createdAt as string,
          data: new Blob([bytes as BlobPart], { type: b.mimeType as string }),
        };
        await tx.objectStore('blobs').put(blob);
      }
      await tx.done;
      // Stamp imported conversations by ownership (.30.2), inside the
      // same records the merge wrote: a record owned by this principal
      // keeps its owner; a local record restored by the local principal
      // (explicit file restore on a new device) becomes this device's;
      // a legacy/unowned record is quarantined for explicit claim —
      // never silently assigned to the applying account.
      let quarantined = 0;
      {
        const stampTx = database.transaction('conversations', 'readwrite');
        const incomingById = new Map(scoped.data.conversations.map(c => [c.id as string, c]));
        for (const id of scoped.includedIds) {
          const stored = await stampTx.store.get(id);
          if (!stored) continue;
          const recordOwner = incomingById.get(id)?.owner as string | undefined;
          let owner: string;
          if (isPrincipal(recordOwner) && ownerVisibleTo(recordOwner, workspace)) owner = recordOwner!;
          else if (isLocalPrincipal(recordOwner) && isLocalPrincipal(workspace)) owner = workspace;
          else if (isPrincipal(stored.owner) && ownerVisibleTo(stored.owner, workspace)) owner = stored.owner!;
          else {
            owner = QUARANTINE_OWNER;
            quarantined += 1;
          }
          if (stored.owner !== owner) await stampTx.store.put({ ...stored, owner });
        }
        await stampTx.done;
      }
      return (
        `history: ${plan.summary}` +
        (quarantined
          ? `; ${quarantined} legacy conversation(s) sealed (no proven owner; they cannot be viewed, claimed or discarded — only Delete everything removes them)`
          : '') +
        (scoped.heldBack ? `; ${scoped.heldBack} conversation(s) held back (another principal)` : '')
      );
    }
  }
}

/** Validate without applying (backup import pre-flight: all-or-nothing). */
export function validateCategoryPlaintext(category: SyncCategory, plaintext: string): void {
  parseCategoryPlaintext(category, plaintext);
}

/** Preview a history import without writing (.25 E): the same merge
 *  plan the apply would execute, so the UI can show added/unchanged/
 *  conflict counts before the user confirms. */
export async function previewHistoryImport(plaintext: string, workspace?: string): Promise<string> {
  const parsed = parseCategoryPlaintext('history', plaintext);
  if (parsed.category !== 'history') throw new Error('not history');
  if (parsed.data.legacyKeys !== undefined) return '0 conversation(s) — pre-.24 backup, nothing to import';
  // Default to the current workspace so the preview matches the apply
  // the caller will run (other-workspace conversations held back).
  const ws = await resolveSyncWorkspace(workspace ?? memoryWorkspaceFor(await getSyncConfig()));
  if (workspace !== undefined) await assertWorkspaceCurrent(ws, 'History sync');
  const localOwners: Record<string, string> = {};
  for (const c of await (await db()).getAll('conversations')) if (c.owner) localOwners[c.id] = c.owner;
  const scoped = scopeIncomingHistory(parsed.data, localOwners, ws);
  const database = await db();
  const tx = database.transaction(['conversations', 'entries', 'blobs'], 'readonly');
  const [conversations, entries, blobs] = await Promise.all([
    tx.objectStore('conversations').getAll(),
    tx.objectStore('entries').getAll(),
    tx.objectStore('blobs').getAll(),
  ]);
  await tx.done;
  return (
    planHistoryMerge(
      {
        conversations: conversations as unknown as Array<Record<string, unknown>>,
        entries: entries as unknown as Array<Record<string, unknown>>,
        blobs: blobs.map(b => ({
          id: b.id,
          conversationId: b.conversationId,
          name: b.name,
          mimeType: b.mimeType,
          size: b.size,
        })),
      },
      scoped.data,
    ).summary + (scoped.heldBack ? `; ${scoped.heldBack} conversation(s) held back (another workspace)` : '')
  );
}

// Immutable principal identity (.30.2, Codex .30.1 P0 ownership).
//
// Every conversation, watch partition, memory workspace, notice and
// inbox record is owned by a principal, never by an email address:
//  - signed in:  `sync:<server>|acct:<server account id>` — the account
//    id is issued by the server at registration and never reused, so
//    deleting an account and re-registering the same email yields a
//    different principal that inherits nothing.
//  - signed out: `local:<device principal id>` — a random id minted on
//    this device and kept across sign-in/out, so local work is its own
//    principal and is never claimed by the first account to sign in.
//  - a token with no principal id yet (pre-.30.2 session, or a server
//    too old to issue one): `sync:<server>|pending-principal`, a
//    partition of its own. Nothing legacy is reachable from it; the
//    worker backfills the real id from /v1/account before use.
//  - records with no owner, or an owner in the old email-keyed format
//    (`sync:<server>|<email>`), are legacy: quarantined, visible to no
//    principal, until the user explicitly claims or discards them.
export const LOCAL_PRINCIPAL_KEY = 'lt.localPrincipal.v1';
export const QUARANTINE_OWNER = 'quarantine:legacy';
export const SYNC_CONFIG_KEY = 'lt.sync.v1';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
export const validPrincipalId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);

let memoryLocalId = '';
let localIdPromise: Promise<string> | null = null;

/** The device-local principal id, minted once and persisted. */
export function localPrincipalId(): Promise<string> {
  if (memoryLocalId) return Promise.resolve(memoryLocalId);
  localIdPromise ??= (async () => {
    try {
      const stored = (await chrome.storage.local.get(LOCAL_PRINCIPAL_KEY))[LOCAL_PRINCIPAL_KEY];
      if (validPrincipalId(stored)) {
        memoryLocalId = stored;
        return stored;
      }
      const id = crypto.randomUUID();
      await chrome.storage.local.set({ [LOCAL_PRINCIPAL_KEY]: id });
      memoryLocalId = id;
      return id;
    } catch {
      // No chrome.storage (unit tests): one stable id per process.
      memoryLocalId ||= crypto.randomUUID();
      return memoryLocalId;
    }
  })();
  return localIdPromise;
}

/** Test/wipe hook: forget the cached local id (storage is the truth). */
export function forgetLocalPrincipalCache(): void {
  memoryLocalId = '';
  localIdPromise = null;
}

export const localPrincipal = (id: string): string => `local:${id}`;
export const syncPrincipal = (serverUrl: string, accountId: string): string => `sync:${serverUrl}|acct:${accountId}`;
export const pendingPrincipal = (serverUrl: string): string => `sync:${serverUrl}|pending-principal`;

export const isLocalPrincipal = (p: string | undefined): boolean =>
  p === 'local-only' || (typeof p === 'string' && p.startsWith('local:'));
export const isSyncPrincipal = (p: string | undefined): boolean =>
  typeof p === 'string' && p.startsWith('sync:') && p.includes('|acct:');
/** A principal that may own new records (not quarantine/pending/legacy). */
export const isPrincipal = (p: string | undefined): boolean => isLocalPrincipal(p) || isSyncPrincipal(p);
/** Legacy email-keyed workspace from .30/.30.1: quarantined, never current. */
export const isLegacyEmailWorkspace = (p: string | undefined): boolean =>
  typeof p === 'string' && p.startsWith('sync:') && p.includes('@') && !p.includes('|acct:');

/**
 * Principal for a raw stored sync config. Fail closed: a token whose
 * binding (server + email + principal) does not match the configured
 * account is not an identity. Returns null when signed out (caller
 * substitutes the local principal).
 */
export function principalFromRawConfig(raw: unknown): string | null {
  const c = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const token = str(c.token);
  const serverUrl = str(c.serverUrl);
  const email = str(c.email).trim().toLowerCase();
  if (!token || !serverUrl || !email) return null;
  if (str(c.tokenServerUrl) !== serverUrl || str(c.tokenEmail).trim().toLowerCase() !== email) return null;
  const accountId = str(c.tokenPrincipalId);
  if (validPrincipalId(accountId) && str(c.principalId) === accountId) return syncPrincipal(serverUrl, accountId);
  return pendingPrincipal(serverUrl);
}

/** The current principal: token-bound account, else the local principal. */
export async function currentPrincipal(): Promise<string> {
  let raw: unknown;
  try {
    raw = (await chrome.storage.local.get(SYNC_CONFIG_KEY))[SYNC_CONFIG_KEY];
  } catch {
    raw = undefined;
  }
  return principalFromRawConfig(raw) ?? localPrincipal(await localPrincipalId());
}

/**
 * Whether `owner` records are visible to `principal`. Exact match only,
 * except local principals: the pre-.30.2 `local-only` label and any
 * `local:<id>` are the same device space until the local principal is
 * explicitly deleted/rotated (which purges its records first).
 */
export function ownerVisibleTo(owner: string | undefined, principal: string): boolean {
  if (!owner) return false;
  if (owner === principal) return true;
  // The legacy `local-only` label is the same device space as the local
  // principal; two different local ids are different principals.
  return (
    isLocalPrincipal(owner) && isLocalPrincipal(principal) && (owner === 'local-only' || principal === 'local-only')
  );
}

/**
 * The one legacy email-keyed workspace the current session may claim
 * (.30.2 eval): only the partition for this exact server+email, and
 * only with a confirmed principal. Claiming/discarding every partition
 * let account B (or signed-out local) absorb/delete account A's held
 * data. Other partitions stay quarantined until that account signs in;
 * delete-everything still erases all.
 */
export function legacyWorkspaceFromRawConfig(raw: unknown): string | null {
  const principal = principalFromRawConfig(raw);
  if (!principal || !isSyncPrincipal(principal)) return null;
  const c = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const serverUrl = typeof c.serverUrl === 'string' ? c.serverUrl : '';
  const email = typeof c.email === 'string' ? c.email.trim().toLowerCase() : '';
  return serverUrl && email ? `sync:${serverUrl}|${email}` : null;
}

/** Short stable fingerprint of a previewed plan's inputs (stale-preview guard). */
export function planFingerprint(parts: readonly string[]): string {
  let h = 0x811c9dc5;
  const text = parts.join('\n');
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${text.length}:${(h >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Whether a sync-config change is a principal switch that must stop
 * active runs / recreate watch alarms (.30.2 eval). Resolving a
 * pending principal to its account id (same server) is not a switch;
 * sign-in, sign-out and account-to-account are.
 */
export function principalSwitch(oldRaw: unknown, newRaw: unknown): boolean {
  const before = principalFromRawConfig(oldRaw);
  const after = principalFromRawConfig(newRaw);
  if (before === after) return false;
  const pendingToAccount =
    before?.endsWith('|pending-principal') && after?.startsWith(before.replace('|pending-principal', '|acct:'));
  const accountToPending =
    after?.endsWith('|pending-principal') && before?.startsWith(after.replace('|pending-principal', '|acct:'));
  return !(pendingToAccount || accountToPending);
}

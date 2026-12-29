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
// Generation guard (.30.9): a forget/rotation during an in-flight
// read/mint invalidates that read — its stale result must never
// resurrect the dead principal into the cache.
let localIdGeneration = 0;
// Mint suppression (.30.11): Delete everything clears the stored
// local principal, and every open context refreshes on the storage
// change. A refresh that mints+persist a fresh id during the wipe
// makes the wipe verify fail ("Delete everything incomplete: keys
// remain: lt.localPrincipal.v1") and recreates identity state the
// user just deleted. Minting is suppressed from the erase (worker)
// and from the removal event (every other context) for a short
// window; reads never mint at all (see currentPrincipal), and only
// explicit record creation ensures a principal after the window.
let mintSuppressedUntil = 0;
export function suppressLocalPrincipalMint(ms = 15_000): void {
  mintSuppressedUntil = Math.max(mintSuppressedUntil, Date.now() + ms);
  forgetLocalPrincipalCache();
}
export const localPrincipalMintSuppressed = (): boolean => Date.now() < mintSuppressedUntil;

/**
 * The device-local principal id, minted once and persisted. Returns
 * '' while minting is suppressed (.30.11 wipe window) and no id is
 * stored/cached — callers must treat that as the unminted local-only
 * partition, never persist a fresh id mid-wipe.
 */
export function localPrincipalId(): Promise<string> {
  if (memoryLocalId) return Promise.resolve(memoryLocalId);
  if (localPrincipalMintSuppressed()) {
    return (async () => {
      try {
        const stored = (await chrome.storage.local.get(LOCAL_PRINCIPAL_KEY))[LOCAL_PRINCIPAL_KEY];
        if (validPrincipalId(stored) && !localPrincipalMintSuppressed()) {
          memoryLocalId = stored;
          return stored;
        }
        return validPrincipalId(stored) ? stored : '';
      } catch {
        return '';
      }
    })();
  }
  const generation = localIdGeneration;
  localIdPromise ??= (async () => {
    try {
      const stored = (await chrome.storage.local.get(LOCAL_PRINCIPAL_KEY))[LOCAL_PRINCIPAL_KEY];
      if (generation !== localIdGeneration) {
        // Rotated/forgotten while reading: discard and re-read fresh.
        localIdPromise = null;
        return localPrincipalId();
      }
      if (validPrincipalId(stored)) {
        memoryLocalId = stored;
        return stored;
      }
      const id = crypto.randomUUID();
      await chrome.storage.local.set({ [LOCAL_PRINCIPAL_KEY]: id });
      if (generation !== localIdGeneration) {
        localIdPromise = null;
        return localPrincipalId();
      }
      memoryLocalId = id;
      return id;
    } catch {
      if (generation !== localIdGeneration) {
        localIdPromise = null;
        return localPrincipalId();
      }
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
  localIdGeneration += 1;
}

export const localPrincipal = (id: string): string => `local:${id}`;

// Cache invalidation (.30.8 P0-18): a wipe/rotation in another context
// changes the stored local id; the in-memory cache must not keep
// minting records under the dead principal.
try {
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local') return;
    const change = changes[LOCAL_PRINCIPAL_KEY];
    if (!change) return;
    // Removal (.30.11): a wipe deleted the local principal. Suppress
    // minting in this context too, so the refresh this event triggers
    // cannot recreate lt.localPrincipal.v1 during/after the wipe.
    if (typeof change.oldValue === 'string' && change.newValue === undefined) suppressLocalPrincipalMint();
    else if (change.newValue !== memoryLocalId) forgetLocalPrincipalCache();
  });
} catch {
  /* no chrome.storage in unit tests */
}
/**
 * Export/download commit check (.30.11): an export built under
 * principal A must not download after a switch to B, however late
 * the worker/scrub reply lands. Callers capture the owner at start,
 * await this as the LAST await, then click synchronously — no await
 * between this check and the click, so no switch can interleave.
 * Legacy local-only exports remain downloadable by the exact local
 * principal that claimed that partition (ownerVisibleTo semantics).
 */
export async function principalStillCurrent(owner: string): Promise<boolean> {
  if (!owner) return false;
  return ownerVisibleTo(owner, await peekPrincipal());
}

export const syncPrincipal = (serverUrl: string, accountId: string): string => `sync:${serverUrl}|acct:${accountId}`;
export const pendingPrincipal = (serverUrl: string): string => `sync:${serverUrl}|pending-principal`;

/** Human label for a workspace/principal (.31 P1-08): never expose a
 *  raw local UUID or account id as an account name. */
export function principalDisplayName(workspace: string | undefined): string {
  if (!workspace || workspace === 'local-only' || workspace.startsWith('local:'))
    return 'this device only (not signed in)';
  if (workspace.startsWith('sync:')) return 'your signed-in account';
  return 'this device only (not signed in)';
}

/** Same-owner initialization transition (.31 P1-08): an unminted
 *  local-only read binding becoming the exact local partition on
 *  explicit write intent. Every other workspace change is a true
 *  owner change and must discard drafts. */
export function isLocalInitialization(from: string | undefined, to: string | undefined): boolean {
  return from === 'local-only' && typeof to === 'string' && to.startsWith('local:');
}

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

/** Current principal without minting a local id (.30.8): notification
 *  owner capture must not write lt.localPrincipal.v1 during a wipe. */
export async function peekPrincipal(): Promise<string> {
  try {
    const got = await chrome.storage.local.get([SYNC_CONFIG_KEY, LOCAL_PRINCIPAL_KEY]);
    const sync = principalFromRawConfig(got[SYNC_CONFIG_KEY]);
    if (sync) return sync;
    const id = got[LOCAL_PRINCIPAL_KEY];
    return validPrincipalId(id) ? localPrincipal(id) : memoryLocalId ? localPrincipal(memoryLocalId) : 'local-only';
  } catch {
    return memoryLocalId ? localPrincipal(memoryLocalId) : 'local-only';
  }
}

/**
 * The current principal: token-bound account, else the stored local
 * principal, else the unminted 'local-only' partition. Reads NEVER
 * mint or persist an id (.30.11): listing/refreshing/exporting after
 * Delete everything must not recreate lt.localPrincipal.v1, and a
 * read during the wipe must not make its verify report incomplete.
 */
export async function currentPrincipal(): Promise<string> {
  return peekPrincipal();
}

/**
 * The principal for CREATING records (.30.11): like currentPrincipal,
 * but mints+persists the device-local id when signed out and none
 * exists yet, so new records get an exact local partition. During
 * the wipe suppression window it returns 'local-only' without
 * persisting anything.
 */
export async function ensurePrincipal(): Promise<string> {
  let raw: unknown;
  try {
    raw = (await chrome.storage.local.get(SYNC_CONFIG_KEY))[SYNC_CONFIG_KEY];
  } catch {
    raw = undefined;
  }
  const sync = principalFromRawConfig(raw);
  if (sync) return sync;
  const id = await localPrincipalId();
  return id ? localPrincipal(id) : 'local-only';
}

/**
 * Whether `owner` records are visible to `principal` (.30.9): exact
 * match only. The legacy `local-only` label is its own partition —
 * treating it as a wildcard over every `local:<id>` let a signed-out
 * backup collect every local principal's records. Legacy partitions
 * reach an exact local principal only through the locked claim-once
 * migration, never through visibility.
 */
export function ownerVisibleTo(owner: string | undefined, principal: string): boolean {
  if (!owner) return false;
  if (owner === principal) return true;
  // Legacy label -> exact local principal only (claim-once semantics:
  // the first exact local claims/stamps these records). The reverse
  // never holds: a local-only reader sees no exact local's records,
  // and two exact locals never see each other.
  return owner === 'local-only' && principal.startsWith('local:');
}

/**
 * The one legacy email-keyed workspace the current session may claim
 * (.30.2 eval): only the partition for this exact server+email, and
 * only with a confirmed principal. Claiming/discarding every partition
 * let account B (or signed-out local) absorb/delete account A's held
 * data. Other partitions stay quarantined until that account signs in;
 * delete-everything still erases all.
 */
export function legacyWorkspaceFromRawConfig(_raw: unknown): string | null {
  // .30.3 P0-02: an email address is never an ownership key. A deleted
  // account re-registered with the same email is a different lifetime
  // with a different account id, and nothing stored locally proves
  // continuity with the old lifetime — so no legacy email-keyed
  // partition is claimable by anyone, including a returning account
  // with the same email. Records stay sealed (see SEALED_LEGACY_MESSAGE)
  // until a recovery mechanism with proof tied to the old account
  // lifetime exists; they are never reassigned or purged by claim.
  return null;
}

/** Honest sealed-legacy explanation shown wherever claim used to be. */
export const SEALED_LEGACY_MESSAGE =
  'Earlier data from before account separation is sealed on this device. ' +
  'It has no proven owner, so no account — including one re-registered with the same email — can view, claim, export, sync or discard it. ' +
  'Nothing was moved or deleted. Recovery needs proof tied to the original account, which this data does not carry; ' +
  'the only way to remove it is Delete everything on this device.';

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
  // Account -> pending (.30.9) IS a switch: the confirmed identity
  // was lost, so runs/grants bound to it must stop. Only the
  // pending -> account backfill (same server) is not a switch.
  return !pendingToAccount;
}

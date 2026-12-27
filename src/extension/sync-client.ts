// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// Sync client: push/pull ciphertext envelopes. Sync passphrase never
// leaves this device; account password is auth only.
//
// Security invariants:
// - The session token is bound to its server base URL + account email
//   (store/sync.ts) and is sent only to that exact base. Auth requests
//   to a (possibly different) server never carry the saved token, and
//   server/account are persisted only after a successful sign-in, so a
//   failed switch cannot leak the old token or relabel it.
// - Every request has a timeout and refuses redirects (a 307 would
//   replay the password/token body to another origin).
// - Owner+generation binding (.25 Phase 1C): every push/pull/decrypt/
//   apply/cursor commit is bound to the immutable identity (server,
//   account, token, categories, cursor partition) and the wipe/identity
//   epochs captured at start. Requests carry the captured base+token —
//   never a reloaded config — and the epochs are re-checked before
//   encryption, dispatch, after the response, after decryption, and
//   inside the data lock that serializes apply+cursor against a switch
//   or wipe. A late response for account A is rejected after switching
//   to B; a push already dispatched to A only ever advances A's cursor
//   partition.
// - Session revision (.27 P0): status issues an opaque revision bound
//   to server + owner + session token + categories. Every account
//   operation from a view carries the revision that view displayed when
//   the user decided; the worker recomputes it from the CURRENT config
//   and rejects a stale view before collecting data or sending any
//   request. A Settings tab still showing account A after another tab
//   signed in as B can therefore never push/pull/delete under B.
// - Server responses are size-capped while streaming (reader cancelled
//   at the cap, never buffered whole first) and schema-validated before
//   use; pulled envelopes must match the requested category and their
//   plaintext must pass the category schema before anything is applied.
import {
  decryptSyncBlob,
  encryptSyncBlob,
  makeBackup,
  parseBackup,
  SYNC_CATEGORIES,
  tombstone,
  validateSyncEnvelope,
} from '@src/lumatrail/sync';
import type { SyncCategory, SyncEnvelope } from '@src/lumatrail/sync';
import {
  applyCategory,
  collectCategory,
  commitSyncCursor,
  getSyncConfig,
  memoryWorkspaceFor,
  memoryWorkspaceForOwner,
  setSyncConfig,
  syncOwnerKey,
  previewHistoryImport,
  validateCategoryPlaintext,
} from '@src/store/sync';
import { removeMemoryWorkspaceFacts } from '@src/store/long-term-memory';
import { purgePrincipalConversations } from '@src/store/conversations';
import { eraseWatchWorkspace } from '@src/store/watches';
import { purgePrincipalNotifications } from '@src/store/notifications';
import { syncPrincipal, validPrincipalId } from '@src/store/principal';
import {
  assertIdentityEpoch,
  assertWipeEpoch,
  bumpIdentityEpoch,
  currentIdentityEpoch,
  currentWipeEpoch,
  withDataLock,
} from '@src/store/generation';
import {
  normalizeSyncEmail,
  tokenBindingMatches,
  validateSyncServerUrl,
  validSyncEmail,
} from '@src/lumatrail/sync-config';
import {
  buildGoogleSignInUrl,
  generateRecoveryKey,
  unwrapSyncPassphrase,
  validateRecoveryWrap,
  wrapSyncPassphrase,
} from '@src/lumatrail/auth';
import { parseAuthRedirect, pkceChallenge, randomToken } from '@src/lumatrail/google-calendar';
import { readTextCapped } from '@src/lumatrail/connector-apis';

const AUTH_TIMEOUT_MS = 15_000;
const BLOB_TIMEOUT_MS = 30_000;
// Byte caps (envelopes/tokens are ASCII base64/JSON, so bytes ≈ chars;
// multibyte text is capped stricter, never looser).
const MAX_AUTH_RESPONSE_BYTES = 65_536;
const MAX_BLOB_RESPONSE_BYTES = 2_200_000;

/** Normalized server URL or a clear error; never persists a bad URL. */
function checkedServerUrl(raw: string): string {
  const check = validateSyncServerUrl(raw);
  if (!check.ok) throw new Error(check.error);
  return check.url;
}

function checkedEmail(raw: string): string {
  const email = normalizeSyncEmail(raw);
  if (!validSyncEmail(email)) throw new Error('Enter a valid account email');
  return email;
}
function checkedPassword(password: string): string {
  if (typeof password !== 'string' || password.length < 10 || password.length > 256)
    throw new Error('Account password must be 10–256 characters');
  return password;
}
function checkedPassphrase(passphrase: string): string {
  if (typeof passphrase !== 'string' || passphrase.length < 10)
    throw new Error('Sync passphrase must be at least 10 characters');
  if (passphrase.length > 1024) throw new Error('Sync passphrase too long');
  return passphrase;
}

/**
 * One sync-server request to an explicit base with an explicit token.
 * The config is never reloaded here: reloading was how a push dispatched
 * for account A could be sent with account B's token after a switch.
 * Anonymous auth requests pass no token.
 */
async function api(
  base: string,
  path: string,
  init: RequestInit = {},
  options: { token?: string; timeoutMs?: number } = {},
): Promise<Response> {
  const checkedBase = checkedServerUrl(base);
  try {
    return await fetch(checkedBase + path, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(options.timeoutMs ?? AUTH_TIMEOUT_MS),
      headers: {
        'content-type': 'application/json',
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(init.headers ?? {}),
      },
    });
  } catch (e) {
    if (e instanceof DOMException && (e.name === 'TimeoutError' || e.name === 'AbortError'))
      throw new Error(
        `Sync server did not answer within ${Math.round((options.timeoutMs ?? AUTH_TIMEOUT_MS) / 1000)}s`,
      );
    throw new Error(`Could not reach sync server: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Immutable owner+generation snapshot one sync operation is bound to. */
interface SyncIdentity {
  serverUrl: string;
  email: string;
  /** Immutable account id (.30.2); '' for a pre-.30.2 session. */
  principalId: string;
  /** Token to send: only when its stored binding matched this owner. */
  token: string;
  deviceId: string;
  categories: Record<SyncCategory, boolean>;
  versions: Partial<Record<SyncCategory, number>>;
  wipeEpoch: number;
  identityEpoch: number;
}

async function captureIdentity(): Promise<SyncIdentity> {
  let config = await getSyncConfig();
  // Backfill (.30.2): a pre-.30.2 session has a token but no principal
  // id. Ask the server who this token belongs to and bind it; until
  // then the workspace is the pending-principal partition, which
  // reaches no legacy or other-account data.
  if (
    config.token &&
    !config.principalId &&
    config.tokenServerUrl === config.serverUrl &&
    normalizeSyncEmail(config.tokenEmail) === config.email
  ) {
    const epochs = captureEpochs();
    const asked = { serverUrl: config.serverUrl, email: config.email, token: config.token };
    try {
      const res = await api(config.serverUrl, '/v1/account', {}, { token: config.token });
      const j = res.ok ? await readJson(res) : {};
      if (validPrincipalId(j.principalId) && normalizeSyncEmail(String(j.email ?? '')) === config.email) {
        const principalId = j.principalId;
        // Race (.30.2 eval): the account may have switched/signed out
        // while /v1/account was in flight. Persisting unconditionally
        // bound the NEW account's token to the OLD principal, giving it
        // the old partition. Re-read inside the data lock and write
        // only if the exact session we asked about is still current.
        config = await withDataLock(async () => {
          assertWipeEpoch(epochs.wipeEpoch, 'Principal backfill');
          assertIdentityEpoch(epochs.identityEpoch, 'Principal backfill');
          const current = await getSyncConfig();
          if (
            current.serverUrl !== asked.serverUrl ||
            current.email !== asked.email ||
            current.token !== asked.token ||
            current.principalId
          )
            return current;
          return setSyncConfig({ principalId, tokenPrincipalId: principalId });
        });
      }
    } catch {
      // Offline/old server or identity changed mid-backfill: stay
      // pending-principal / current identity, fail closed.
      config = await getSyncConfig().catch(() => config);
    }
  }
  const bound =
    !!config.token &&
    tokenBindingMatches({ serverUrl: config.tokenServerUrl, email: config.tokenEmail }, config.serverUrl, config.email);
  return {
    serverUrl: config.serverUrl,
    email: config.email,
    principalId: bound && config.principalId === config.tokenPrincipalId ? config.principalId : '',
    token: bound ? config.token : '',
    deviceId: config.deviceId,
    categories: { ...config.categories },
    versions: { ...config.versions },
    wipeEpoch: currentWipeEpoch(),
    identityEpoch: currentIdentityEpoch(),
  };
}

/**
 * Opaque worker-issued revision of the authenticated identity a view
 * is showing: hash of server + owner + session token + categories.
 * The token itself never leaves the worker; any sign-in, sign-out,
 * server change or category change yields a different revision.
 */
async function revisionOf(
  id: Pick<SyncIdentity, 'serverUrl' | 'email' | 'principalId' | 'token' | 'categories'>,
): Promise<string> {
  const material = JSON.stringify([id.serverUrl, id.email, id.principalId, id.token, id.categories]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
  return [...new Uint8Array(digest)]
    .slice(0, 16)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Current identity + revision for the status reply a view renders. */
export async function syncIdentityStatus(): Promise<{
  revision: string;
  connected: boolean;
  authenticatedEmail: string;
  authenticatedServerUrl: string;
}> {
  const id = await captureIdentity();
  return {
    revision: await revisionOf(id),
    connected: !!id.token,
    authenticatedEmail: id.token ? id.email : '',
    authenticatedServerUrl: id.token ? id.serverUrl : '',
  };
}

/**
 * Reject a stale view before anything is collected or sent. `expected`
 * is the revision the deciding view displayed; undefined is only for
 * internal callers with no view (the worker dispatch always passes the
 * view's revision, '' when the view sent none, which never matches).
 */
async function assertExpectedRevision(id: SyncIdentity, expected: string | undefined, what: string): Promise<void> {
  if (expected === undefined) return;
  if (expected !== (await revisionOf(id)))
    throw new Error(
      `${what}: the sync account changed since this view loaded — stale view, nothing was sent or applied. ` +
        'The view has been refreshed to the current account; check it and retry.',
    );
}

/**
 * The operation is still running under the identity it started with.
 * Epochs are checked first (no storage read/write after a wipe), then the
 * persisted identity is compared in case a write bypassed the epoch bump.
 */
async function assertIdentity(id: SyncIdentity): Promise<void> {
  assertWipeEpoch(id.wipeEpoch, 'Sync operation');
  assertIdentityEpoch(id.identityEpoch, 'Sync operation');
  const config = await getSyncConfig();
  if (
    config.serverUrl !== id.serverUrl ||
    config.email !== id.email ||
    (id.principalId && config.principalId !== id.principalId) ||
    (id.token && config.token !== id.token) ||
    JSON.stringify(config.categories) !== JSON.stringify(id.categories)
  )
    throw new Error(
      'Sync operation: the sync account changed during the operation — aborted; nothing further was sent or applied. Retry under the current account.',
    );
}

/** Authenticated request bound to the captured identity; checked before dispatch. */
async function apiForIdentity(
  id: SyncIdentity,
  path: string,
  init: RequestInit = {},
  timeoutMs: number = AUTH_TIMEOUT_MS,
): Promise<Response> {
  await assertIdentity(id);
  return api(id.serverUrl, path, init, { token: id.token || undefined, timeoutMs });
}

/**
 * Size-capped JSON body, capped while streaming: at most `maxBytes`
 * are ever held and the reader is cancelled the moment the cap is
 * exceeded, so a hostile/broken server cannot OOM the worker by
 * sending an unbounded body that is only measured after buffering.
 * A declared Content-Length over the cap is refused before reading.
 * Exported for tests.
 */
export async function readJson(res: Response, maxBytes = MAX_AUTH_RESPONSE_BYTES): Promise<Record<string, unknown>> {
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel?.().catch(() => undefined);
    throw new Error('Sync server response too large');
  }
  const { text, truncated } = await readTextCapped(res, maxBytes);
  if (truncated) throw new Error('Sync server response too large');
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function serverError(j: Record<string, unknown>, fallback: string): string {
  const msg = typeof j.reason === 'string' ? j.reason : typeof j.error === 'string' ? j.error : '';
  return (msg || fallback).slice(0, 300);
}

interface CapturedEpochs {
  wipeEpoch: number;
  identityEpoch: number;
}
const captureEpochs = (): CapturedEpochs => ({
  wipeEpoch: currentWipeEpoch(),
  identityEpoch: currentIdentityEpoch(),
});

/**
 * Validate an auth success body and persist the bound token. Serialized
 * on the data lock against sync apply+cursor commits and the erase
 * clear, and epoch-checked: a sign-in that completes after a wipe or
 * after another account switch must not persist its session over the
 * newer state.
 */
async function persistSession(
  serverUrl: string,
  email: string,
  j: Record<string, unknown>,
  epochs: CapturedEpochs,
  extra: { googleClientId?: string } = {},
): Promise<string> {
  const token = j.token;
  if (typeof token !== 'string' || token.length < 16 || token.length > 512)
    throw new Error('Sync server returned an invalid session token');
  const accountEmail = checkedEmail(typeof j.email === 'string' && j.email ? j.email : email);
  // Fail closed (.30.2): without the immutable account id this session
  // cannot own local data safely (email is reusable). Old servers must
  // be updated; nothing is persisted for such a session.
  if (!validPrincipalId(j.principalId))
    throw new Error(
      'This sync server is too old: it did not return an account id, so sign-in was refused rather than keying your data by email. Update the server and sign in again.',
    );
  const principalId = j.principalId;
  await withDataLock(async () => {
    assertWipeEpoch(epochs.wipeEpoch, 'Sign-in');
    assertIdentityEpoch(epochs.identityEpoch, 'Sign-in');
    await setSyncConfig({
      serverUrl,
      email: accountEmail,
      token,
      tokenServerUrl: serverUrl,
      tokenEmail: accountEmail,
      principalId,
      tokenPrincipalId: principalId,
      ...(extra.googleClientId ? { googleClientId: extra.googleClientId } : {}),
    });
  });
  return accountEmail;
}

const deviceLabel = () => `Chrome extension ${navigator.platform || ''}`.trim().slice(0, 80);

export async function syncAuth(
  op: 'register' | 'login',
  serverUrl: string,
  email: string,
  password: string,
): Promise<void> {
  const base = checkedServerUrl(serverUrl);
  const accountEmail = checkedEmail(email);
  const epochs = captureEpochs();
  // Anonymous request to the target server; persist only on success.
  const res = await api(base, `/v1/${op}`, {
    method: 'POST',
    body: JSON.stringify({ email: accountEmail, password: checkedPassword(password), deviceLabel: deviceLabel() }),
  });
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Sync ${op} failed (${res.status})`));
  await persistSession(base, accountEmail, j, epochs);
}

export async function syncPush(passphrase: string, expectedRevision?: string): Promise<string[]> {
  checkedPassphrase(passphrase);
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Push');
  const done: string[] = [];
  for (const category of SYNC_CATEGORIES) {
    if (!id.categories[category]) continue;
    const version = (id.versions[category] ?? 0) + 1;
    const collected = await collectCategory(category, memoryWorkspaceForOwner(id.serverUrl, id.email, id.principalId));
    if (!collected) {
      done.push(
        `${category} skipped (no vault exists yet — create one in Settings → Memory → Vault, or turn vault sync off)`,
      );
      continue;
    }
    await assertIdentity(id); // before encryption
    const env = await encryptSyncBlob({
      category,
      version,
      deviceId: id.deviceId,
      passphrase,
      plaintext: collected.plaintext,
    });
    // Dispatch is bound to the captured owner: base + token from `id`,
    // re-checked immediately before sending.
    const res = await apiForIdentity(
      id,
      `/v1/blobs/${category}`,
      { method: 'PUT', body: JSON.stringify(env) },
      BLOB_TIMEOUT_MS,
    );
    const j = await readJson(res);
    if (res.status === 409) throw new Error(`${category}: newer version on server — pull first, then push`);
    if (!res.ok) throw new Error(serverError(j, `${category}: push failed (${res.status})`));
    // The write landed on the captured owner even if the user switched
    // meanwhile: advance only that owner's cursor partition (never the
    // new account's), unless a wipe intervened — then write nothing.
    await withDataLock(async () => {
      assertWipeEpoch(id.wipeEpoch, 'Sync operation');
      await commitSyncCursor(id.serverUrl, id.email, category, version);
    });
    id.versions[category] = version;
    // A switch during dispatch invalidates the rest of the operation:
    // no further category is encrypted or sent under either account.
    await assertIdentity(id);
    done.push(`${category} v${version} (${collected.summary})`);
  }
  return done;
}

export async function syncPull(passphrase: string, expectedRevision?: string): Promise<string[]> {
  checkedPassphrase(passphrase);
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Pull');
  const done: string[] = [];
  for (const category of SYNC_CATEGORIES) {
    if (!id.categories[category]) continue;
    const res = await apiForIdentity(id, `/v1/blobs/${category}`, {}, BLOB_TIMEOUT_MS);
    if (res.status === 404) {
      await assertIdentity(id);
      continue;
    }
    if (!res.ok) throw new Error(`${category}: pull failed (${res.status})`);
    // Expected-category + schema check before version/decrypt/apply:
    // a valid envelope for another category is a replay, refused here.
    const env = validateSyncEnvelope(await readJson(res, MAX_BLOB_RESPONSE_BYTES), category);
    // The response belongs to the captured owner; if the account changed
    // while it was in flight it is rejected before decrypt/apply/cursor.
    await assertIdentity(id);
    if (env.version <= (id.versions[category] ?? 0)) continue;
    // Version poisoning (.30.2 eval): a stolen session / hostile server
    // tombstone at version 2^31-1 would pin the cursor forever. A jump
    // no honest device makes (one version per push) is refused and the
    // cursor is not committed.
    if (env.version > (id.versions[category] ?? 0) + 100_000)
      throw new Error(
        `${category}: server version ${env.version} is implausibly far ahead of this device (${id.versions[category] ?? 0}) — refused as poisoned; nothing applied. Delete the category on a trusted device or contact the server operator.`,
      );
    if (env.tombstone) {
      await withDataLock(async () => {
        await assertIdentity(id);
        await commitSyncCursor(id.serverUrl, id.email, category, env.version);
      });
      id.versions[category] = env.version;
      done.push(`${category} tombstone v${env.version} (not applied locally)`);
      continue;
    }
    const plaintext = await decryptSyncBlob(env, passphrase, category);
    await assertIdentity(id); // after decryption, before apply
    // Apply + cursor commit are one locked section, serialized against
    // an account switch persisting and against the erase clear; the
    // final identity check inside the lock is the linearization point.
    const summary = await withDataLock(async () => {
      await assertIdentity(id);
      const applied = await applyCategory(
        category,
        plaintext,
        memoryWorkspaceForOwner(id.serverUrl, id.email, id.principalId),
      ); // schema/allowlist inside
      await commitSyncCursor(id.serverUrl, id.email, category, env.version);
      return applied;
    });
    id.versions[category] = env.version;
    done.push(`${category} v${env.version} (${summary})`);
  }
  return done;
}

export async function syncDeleteCategory(category: SyncCategory, expectedRevision?: string): Promise<void> {
  if (!SYNC_CATEGORIES.includes(category)) throw new Error(`Unknown sync category ${String(category)}`);
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Delete category');
  const version = (id.versions[category] ?? 0) + 1;
  const res = await apiForIdentity(
    id,
    `/v1/blobs/${category}`,
    { method: 'PUT', body: JSON.stringify(tombstone(category, version, id.deviceId)) },
    BLOB_TIMEOUT_MS,
  );
  if (!res.ok) throw new Error(`Delete failed (${res.status})`);
  await withDataLock(async () => {
    assertWipeEpoch(id.wipeEpoch, 'Sync operation');
    await commitSyncCursor(id.serverUrl, id.email, category, version);
  });
  await assertIdentity(id);
}

/**
 * Encrypted backup export/import — same envelopes, no server needed.
 * Export returns per-category counts with the file text so the UI can
 * say exactly what the backup contains (a history backup with
 * 0 conversations says so before the user relies on it).
 */
export async function exportBackup(passphrase: string): Promise<{ text: string; done: string[] }> {
  checkedPassphrase(passphrase);
  const wipeEpoch = currentWipeEpoch();
  const config = await getSyncConfig();
  const blobs: SyncEnvelope[] = [];
  const done: string[] = [];
  for (const category of SYNC_CATEGORIES) {
    if (!config.categories[category]) continue;
    const collected = await collectCategory(category, memoryWorkspaceFor(config));
    if (!collected) {
      done.push(`${category} skipped (no vault exists yet)`);
      continue;
    }
    blobs.push(
      await encryptSyncBlob({
        category,
        version: (config.versions[category] ?? 0) + 1,
        deviceId: config.deviceId,
        passphrase,
        plaintext: collected.plaintext,
      }),
    );
    done.push(`${category} (${collected.summary})`);
  }
  if (!blobs.length)
    throw new Error('No sync categories are enabled — the backup would be empty. Enable at least one category first.');
  assertWipeEpoch(wipeEpoch, 'Backup export');
  return { text: makeBackup(blobs), done };
}
export async function importBackup(text: string, passphrase: string): Promise<string[]> {
  checkedPassphrase(passphrase);
  const wipeEpoch = currentWipeEpoch();
  const backup = parseBackup(text);
  const config = await getSyncConfig();
  // Pre-flight everything (decrypt + category schema) before applying
  // anything, so a bad blob cannot leave a half-imported state. A
  // category the user has not opted into (history by default) is
  // refused rather than silently applied from a file.
  const ready: Array<{ category: SyncCategory; plaintext: string }> = [];
  for (const env of backup.blobs) {
    if (env.tombstone) continue;
    if (!config.categories[env.category])
      throw new Error(
        `Backup contains ${env.category}, which is not enabled in sync categories — enable it first if you want to import it`,
      );
    const plaintext = await decryptSyncBlob(env, passphrase, env.category);
    validateCategoryPlaintext(env.category, plaintext);
    ready.push({ category: env.category, plaintext });
  }
  const done: string[] = [];
  for (const { category, plaintext } of ready) {
    // A wipe during decrypt/pre-flight blocks every apply; each apply is
    // serialized against the erase clear on the data lock.
    const summary = await withDataLock(async () => {
      assertWipeEpoch(wipeEpoch, 'Backup import');
      return applyCategory(category, plaintext, memoryWorkspaceFor(config));
    });
    done.push(`${category} (${summary})`);
  }
  return done;
}

/** Preview a backup import without writing (.25 E): history shows the
 *  added/unchanged/conflict plan; other categories are validated. */
export async function previewBackup(text: string, passphrase: string): Promise<string[]> {
  checkedPassphrase(passphrase);
  const backup = parseBackup(text);
  const out: string[] = [];
  for (const env of backup.blobs) {
    if (env.tombstone) continue;
    const plaintext = await decryptSyncBlob(env, passphrase, env.category);
    validateCategoryPlaintext(env.category, plaintext);
    out.push(
      env.category === 'history' ? `history (${await previewHistoryImport(plaintext)})` : `${env.category} (validated)`,
    );
  }
  return out;
}

// ---- account auth: Google / magic link / sessions / recovery ----------

export interface AuthMethods {
  emailPassword: boolean;
  google: { configured: boolean };
  magicLink: { configured: boolean; reason?: string };
}

/**
 * Explicit probe only: callers invoke this from a user action (Check
 * sign-in methods / sign-in click), never on typing. Anonymous, timed
 * out, redirect-refusing, and the typed URL is not persisted.
 */
export async function syncAuthMethods(serverUrl: string): Promise<AuthMethods> {
  const res = await api(checkedServerUrl(serverUrl), '/v1/auth/methods');
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Auth methods failed (${res.status})`));
  const google = j.google as Record<string, unknown> | undefined;
  const magic = j.magicLink as Record<string, unknown> | undefined;
  if (!google || typeof google.configured !== 'boolean' || !magic || typeof magic.configured !== 'boolean')
    throw new Error('Sync server returned an invalid auth-methods response');
  return {
    emailPassword: j.emailPassword === true,
    google: { configured: google.configured },
    magicLink: {
      configured: magic.configured,
      ...(typeof magic.reason === 'string' ? { reason: magic.reason.slice(0, 300) } : {}),
    },
  };
}

export interface ClaimOptions {
  /** Existing account password, proving ownership so Google/magic links
   *  to the password account and keeps its synced data (.24). */
  password?: string;
  /** Explicit confirmed claim of an account the user did not create:
   *  old data is quarantined server-side for 30 days, never deleted. */
  confirmPurge?: boolean;
}
const claimBody = (o: ClaimOptions = {}) => ({
  ...(o.password ? { password: o.password } : {}),
  ...(o.confirmPurge ? { confirmPurge: 'purge-unverified-account' } : {}),
});

/** Google sign-in: PKCE in the extension; the server exchanges the code
 *  and verifies the ID token. BYO client ID must match the server's.
 *  Already signed in to this server: links Google to the current account
 *  instead (authenticated linking, data untouched). Meeting an unverified
 *  password account without proof returns the server's link-required
 *  explanation — nothing is purged. */
export async function syncGoogleAuth(serverUrl: string, clientId: string, claim: ClaimOptions = {}): Promise<string> {
  const cleanServer = checkedServerUrl(serverUrl);
  const epochs = captureEpochs();
  if (!clientId.trim() || clientId.trim().length > 256)
    throw new Error('Google setup incomplete: paste your Google OAuth client ID in the one-time setup.');
  if (!chrome.identity?.getRedirectURL || !chrome.identity?.launchWebAuthFlow)
    throw new Error('Identity permission was not granted; Google sign-in needs it. Allow it and try again.');
  // Explicit user action (sign-in click): probing here is intended.
  const methods = await syncAuthMethods(cleanServer);
  if (!methods.google.configured)
    throw new Error(
      'Google is not configured on this server (GOOGLE_CLIENT_ID is not set there). Email sign-in still works.',
    );
  const verifier = randomToken(48);
  const state = randomToken(24);
  const redirectUri = chrome.identity.getRedirectURL();
  const url = buildGoogleSignInUrl({ clientId, redirectUri, state, codeChallenge: await pkceChallenge(verifier) });
  const redirect = await new Promise<string>((resolve, reject) =>
    chrome.identity.launchWebAuthFlow({ url, interactive: true }, r =>
      chrome.runtime.lastError || !r
        ? reject(
            new Error(
              chrome.runtime.lastError?.message
                ? `Google account chooser failed: ${chrome.runtime.lastError.message}. Check the authorized redirect URI and client ID in setup.`
                : 'Google sign-in was cancelled — no account was connected.',
            ),
          )
        : resolve(r),
    ),
  );
  const { code } = parseAuthRedirect(redirect, state);
  const config = await getSyncConfig();
  const signedInHere =
    !!config.token &&
    tokenBindingMatches({ serverUrl: config.tokenServerUrl, email: config.tokenEmail }, cleanServer, config.email);
  if (signedInHere) {
    // Authenticated linking is bound to the account signed in at capture;
    // a switch/wipe during the chooser aborts instead of linking Google
    // to the wrong account.
    const id = await captureIdentity();
    if (id.serverUrl !== cleanServer || !id.token)
      throw new Error('Sync account changed during Google sign-in — aborted; nothing was linked.');
    const res = await apiForIdentity(id, '/v1/auth/link-google', {
      method: 'POST',
      body: JSON.stringify({ code, codeVerifier: verifier, redirectUri, clientId: clientId.trim() }),
    });
    const j = await readJson(res);
    if (!res.ok) throw new Error(serverError(j, `Google sign-in failed (${res.status})`));
    await assertIdentity(id);
    await setSyncConfig({ googleClientId: clientId.trim() });
    return id.email;
  }
  const res = await api(cleanServer, '/v1/auth/google', {
    method: 'POST',
    body: JSON.stringify({
      code,
      codeVerifier: verifier,
      redirectUri,
      clientId: clientId.trim(),
      deviceLabel: deviceLabel(),
      ...claimBody(claim),
    }),
  });
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Google sign-in failed (${res.status})`));
  return persistSession(cleanServer, typeof j.email === 'string' ? j.email : '', j, epochs, {
    googleClientId: clientId.trim(),
  });
}

export async function syncMagicLink(serverUrl: string, email: string): Promise<void> {
  const base = checkedServerUrl(serverUrl);
  const accountEmail = checkedEmail(email);
  const epochs = captureEpochs();
  const res = await api(base, '/v1/auth/magic-link', {
    method: 'POST',
    body: JSON.stringify({ email: accountEmail }),
  });
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Magic link failed (${res.status})`));
  // The consume step needs to know which server/account the code is
  // for. Persisting the (explicitly submitted) server+email clears any
  // token bound to a different server/account via setSyncConfig — but
  // only if no wipe/switch intervened while the request was in flight.
  await withDataLock(async () => {
    assertWipeEpoch(epochs.wipeEpoch, 'Magic link');
    assertIdentityEpoch(epochs.identityEpoch, 'Magic link');
    await setSyncConfig({ serverUrl: base, email: accountEmail });
  });
}
export async function syncMagicConsume(code: string, claim: ClaimOptions = {}): Promise<string> {
  const token = typeof code === 'string' ? code.trim() : '';
  if (token.length < 16 || token.length > 256) throw new Error('Magic-link code looks incomplete');
  const epochs = captureEpochs();
  const config = await getSyncConfig();
  const base = checkedServerUrl(config.serverUrl);
  const res = await api(base, '/v1/auth/magic-link/consume', {
    method: 'POST',
    body: JSON.stringify({ token, deviceLabel: deviceLabel(), ...claimBody(claim) }),
  });
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Magic link sign-in failed (${res.status})`));
  return persistSession(base, config.email, j, epochs);
}

export interface SyncSession {
  id: string;
  deviceLabel: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  current: boolean;
}
export async function syncSessions(expectedRevision?: string): Promise<SyncSession[]> {
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Sessions');
  const res = await apiForIdentity(id, '/v1/sessions');
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Sessions failed (${res.status})`));
  await assertIdentity(id);
  if (!Array.isArray(j.sessions)) throw new Error('Sync server returned an invalid sessions response');
  return j.sessions
    .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && !Array.isArray(s))
    .slice(0, 100)
    .map(s => ({
      id: typeof s.id === 'string' ? s.id.slice(0, 128) : '',
      deviceLabel: typeof s.deviceLabel === 'string' ? s.deviceLabel.slice(0, 80) : '',
      createdAt: typeof s.createdAt === 'number' && Number.isFinite(s.createdAt) ? s.createdAt : 0,
      lastSeenAt: typeof s.lastSeenAt === 'number' && Number.isFinite(s.lastSeenAt) ? s.lastSeenAt : 0,
      expiresAt: typeof s.expiresAt === 'number' && Number.isFinite(s.expiresAt) ? s.expiresAt : 0,
      current: s.current === true,
    }))
    .filter(s => s.id);
}
export async function syncRevokeSession(sessionId: string, expectedRevision?: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error('Invalid session id');
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Revoke session');
  const res = await apiForIdentity(id, `/v1/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`Revoke failed (${res.status})`);
  await assertIdentity(id);
}
export async function syncRevokeOthers(expectedRevision?: string): Promise<number> {
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Revoke other devices');
  const res = await apiForIdentity(id, '/v1/sessions/revoke-others', { method: 'POST', body: '{}' });
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Revoke others failed (${res.status})`));
  await assertIdentity(id);
  return typeof j.revoked === 'number' && Number.isInteger(j.revoked) && j.revoked >= 0 ? j.revoked : 0;
}
export async function syncLogout(expectedRevision?: string): Promise<void> {
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Logout');
  // Invalidate pending sync work first; the logout request itself uses
  // the captured base+token, and the local clear only touches the
  // session if it is still the captured one (a late logout must never
  // sign out the account switched to meanwhile).
  bumpIdentityEpoch();
  if (id.serverUrl && id.token)
    await api(id.serverUrl, '/v1/logout', { method: 'POST', body: '{}' }, { token: id.token }).catch(() => undefined);
  await withDataLock(async () => {
    const config = await getSyncConfig();
    if (
      config.token &&
      config.token === id.token &&
      syncOwnerKey(config.serverUrl, config.email) === syncOwnerKey(id.serverUrl, id.email)
    )
      await setSyncConfig({ token: '', tokenServerUrl: '', tokenEmail: '', principalId: '', tokenPrincipalId: '' });
  });
}

/** Create a recovery key, wrap the sync passphrase, upload only the wrap.
 *  The key is returned once for the user to store offline. */
export async function syncCreateRecovery(passphrase: string, expectedRevision?: string): Promise<string> {
  checkedPassphrase(passphrase);
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Recovery key');
  const recoveryKey = generateRecoveryKey();
  const wrap = await wrapSyncPassphrase(passphrase, recoveryKey);
  const res = await apiForIdentity(id, '/v1/recovery-wrap', { method: 'PUT', body: JSON.stringify(wrap) });
  if (!res.ok) throw new Error(`Recovery upload failed (${res.status}) — sign in first`);
  await assertIdentity(id);
  return recoveryKey;
}
export async function syncRecoverPassphrase(recoveryKey: string, expectedRevision?: string): Promise<string> {
  if (typeof recoveryKey !== 'string' || recoveryKey.length > 256) throw new Error('Recovery key looks incomplete');
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Recover passphrase');
  const res = await apiForIdentity(id, '/v1/recovery-wrap');
  if (res.status === 404) throw new Error('No recovery wrap on this account');
  if (!res.ok) throw new Error(`Recovery download failed (${res.status}) — sign in first`);
  const wrap = validateRecoveryWrap(await readJson(res));
  await assertIdentity(id);
  return unwrapSyncPassphrase(wrap, recoveryKey);
}

export async function syncDeleteAccount(expectedRevision?: string): Promise<void> {
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Delete account');
  await assertIdentity(id);
  bumpIdentityEpoch(); // pending work for this account is invalidated now
  const res = await api(
    id.serverUrl,
    '/v1/account',
    { method: 'DELETE', body: JSON.stringify({ confirm: 'delete-my-account' }) },
    { token: id.token || undefined },
  );
  if (!res.ok) throw new Error(`Account delete failed (${res.status})`);
  await withDataLock(async () => {
    assertWipeEpoch(id.wipeEpoch, 'Account delete');
    const config = await getSyncConfig();
    if (syncOwnerKey(config.serverUrl, config.email) !== syncOwnerKey(id.serverUrl, id.email)) return;
    // Purge the deleted owner's cursor partition too: a re-registered
    // account starts at version 1 and must not inherit a stale cursor.
    const cursors = { ...config.cursors };
    delete cursors[syncOwnerKey(id.serverUrl, id.email)];
    if (id.principalId) delete cursors[syncPrincipal(id.serverUrl, id.principalId)];
    // .30 P0-1: the deleted account's local facts go with it; other
    // workspaces (local-only, other accounts) are untouched.
    await removeMemoryWorkspaceFacts(memoryWorkspaceForOwner(id.serverUrl, id.email, id.principalId));
    // Purge the deleted principal's local records (.30.2): conversations,
    // watches/notices and inbox alerts go with the account, so a new
    // account at the same email inherits none of them. Other principals
    // and quarantined legacy records are untouched.
    if (id.principalId) {
      const principal = syncPrincipal(id.serverUrl, id.principalId);
      await purgePrincipalConversations(principal).catch(() => 0);
      await eraseWatchWorkspace(principal).catch(() => undefined);
      await purgePrincipalNotifications(principal).catch(() => 0);
    }
    await setSyncConfig({
      token: '',
      tokenServerUrl: '',
      tokenEmail: '',
      principalId: '',
      tokenPrincipalId: '',
      email: '',
      versions: {},
      cursors,
    });
  });
}

export interface AccountStatus {
  email?: string;
  emailVerified: boolean;
  quarantine: { quarantined: boolean; blobs?: number; recovery?: boolean; quarantinedAt?: number; expiresAt?: number };
}
/** Verified + quarantine status for the signed-in account (.25 F). */
export async function syncAccountStatus(expectedRevision?: string): Promise<AccountStatus> {
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Account status');
  const res = await apiForIdentity(id, '/v1/account');
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Account status failed (${res.status})`));
  await assertIdentity(id);
  const q = (j.quarantine ?? {}) as Record<string, unknown>;
  return {
    email: typeof j.email === 'string' ? j.email : undefined,
    emailVerified: j.emailVerified === true,
    quarantine: {
      quarantined: q.quarantined === true,
      blobs: typeof q.blobs === 'number' ? q.blobs : undefined,
      recovery: q.recovery === true,
      quarantinedAt: typeof q.quarantinedAt === 'number' ? q.quarantinedAt : undefined,
      expiresAt: typeof q.expiresAt === 'number' ? q.expiresAt : undefined,
    },
  };
}
/** Restore quarantined pre-claim data with the OLD account password. */
export async function syncQuarantineRestore(password: string, expectedRevision?: string): Promise<number> {
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Quarantine restore');
  const res = await apiForIdentity(id, '/v1/account/quarantine/restore', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Quarantine restore failed (${res.status})`));
  await assertIdentity(id);
  return typeof j.restored === 'number' ? j.restored : 0;
}
/** Forgot password: email code/link to the account email (honest 501
 *  from the server when SMTP is not configured). */
export async function syncForgotPassword(serverUrl: string, email: string): Promise<void> {
  const base = checkedServerUrl(serverUrl);
  const accountEmail = checkedEmail(email);
  const res = await api(base, '/v1/auth/forgot-password', {
    method: 'POST',
    body: JSON.stringify({ email: accountEmail }),
  });
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Forgot password failed (${res.status})`));
}
export async function syncChangePassword(newPassword: string, expectedRevision?: string): Promise<number> {
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Change password');
  const res = await apiForIdentity(id, '/v1/account/password', {
    method: 'POST',
    body: JSON.stringify({ newPassword }),
  });
  const j = await readJson(res);
  if (!res.ok) throw new Error(serverError(j, `Password change failed (${res.status})`));
  await assertIdentity(id);
  return typeof j.revokedOtherSessions === 'number' ? j.revokedOtherSessions : 0;
}

/** Category opt-ins from a view, bound to the revision it displayed:
 *  a stale tab must not change the current account's categories. */
export async function syncSetCategories(
  categories: Record<SyncCategory, boolean>,
  expectedRevision?: string,
): Promise<void> {
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Sync categories');
  await setSyncConfig({ categories });
}

/** Save server/Google setup from a view, revision-bound like the rest:
 *  a stale tab must not relabel the current session's server. */
export async function syncSaveGoogleSetup(
  serverUrl: string,
  clientId: string,
  expectedRevision?: string,
): Promise<void> {
  const check = validateSyncServerUrl(serverUrl);
  if (!check.ok) throw new Error(check.error);
  const id = await captureIdentity();
  await assertExpectedRevision(id, expectedRevision, 'Save setup');
  await setSyncConfig({ serverUrl: check.url, googleClientId: clientId.trim() });
}

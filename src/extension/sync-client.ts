// Sync client: push/pull ciphertext envelopes. Sync passphrase never
// leaves this device; account password is auth only.
import { decryptSyncBlob, encryptSyncBlob, makeBackup, parseBackup, SYNC_CATEGORIES, tombstone } from '@src/lumatrail/sync';
import type { SyncCategory, SyncEnvelope } from '@src/lumatrail/sync';
import { applyCategory, collectCategory, getSyncConfig, setSyncConfig } from '@src/store/sync';

async function api(path: string, init: RequestInit = {}): Promise<Response> {
  const { serverUrl, token } = await getSyncConfig();
  if (!serverUrl) throw new Error('Set a sync server URL first');
  return fetch(serverUrl.replace(/\/$/, '') + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.headers ?? {}) },
  });
}

export async function syncAuth(op: 'register' | 'login', serverUrl: string, email: string, password: string): Promise<void> {
  await setSyncConfig({ serverUrl, email });
  const res = await api(`/v1/${op}`, { method: 'POST', body: JSON.stringify({ email, password, deviceLabel: `Chrome extension ${navigator.platform || ''}`.trim() }) });
  const j = (await res.json().catch(() => ({}))) as { token?: string; error?: string };
  if (!res.ok || !j.token) throw new Error(j.error ?? `Sync ${op} failed (${res.status})`);
  await setSyncConfig({ token: j.token });
}

export async function syncPush(passphrase: string): Promise<string[]> {
  const config = await getSyncConfig();
  const done: string[] = [];
  for (const category of SYNC_CATEGORIES) {
    if (!config.categories[category]) continue;
    const version = (config.versions[category] ?? 0) + 1;
    const env = await encryptSyncBlob({
      category, version, deviceId: config.deviceId, passphrase,
      plaintext: await collectCategory(category),
    });
    const res = await api(`/v1/blobs/${category}`, { method: 'PUT', body: JSON.stringify(env) });
    if (res.status === 409) throw new Error(`${category}: newer version on server — pull first, then push`);
    if (!res.ok) throw new Error(`${category}: push failed (${res.status})`);
    config.versions[category] = version;
    done.push(`${category} v${version}`);
  }
  await setSyncConfig({ versions: config.versions });
  return done;
}

export async function syncPull(passphrase: string): Promise<string[]> {
  const config = await getSyncConfig();
  const done: string[] = [];
  for (const category of SYNC_CATEGORIES) {
    if (!config.categories[category]) continue;
    const res = await api(`/v1/blobs/${category}`);
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`${category}: pull failed (${res.status})`);
    const env = (await res.json()) as SyncEnvelope;
    if (env.version <= (config.versions[category] ?? 0)) continue;
    if (env.tombstone) { config.versions[category] = env.version; done.push(`${category} tombstone v${env.version} (not applied locally)`); continue; }
    await applyCategory(category, await decryptSyncBlob(env, passphrase));
    config.versions[category] = env.version;
    done.push(`${category} v${env.version}`);
  }
  await setSyncConfig({ versions: config.versions });
  return done;
}

export async function syncDeleteCategory(category: SyncCategory): Promise<void> {
  const config = await getSyncConfig();
  const version = (config.versions[category] ?? 0) + 1;
  const res = await api(`/v1/blobs/${category}`, { method: 'PUT', body: JSON.stringify(tombstone(category, version, config.deviceId)) });
  if (!res.ok) throw new Error(`Delete failed (${res.status})`);
  config.versions[category] = version;
  await setSyncConfig({ versions: config.versions });
}

/** Encrypted backup export/import — same envelopes, no server needed. */
export async function exportBackup(passphrase: string): Promise<string> {
  const config = await getSyncConfig();
  const blobs: SyncEnvelope[] = [];
  for (const category of SYNC_CATEGORIES) {
    if (!config.categories[category]) continue;
    blobs.push(await encryptSyncBlob({
      category, version: (config.versions[category] ?? 0) + 1, deviceId: config.deviceId,
      passphrase, plaintext: await collectCategory(category),
    }));
  }
  return makeBackup(blobs);
}
export async function importBackup(text: string, passphrase: string): Promise<string[]> {
  const backup = parseBackup(text);
  const done: string[] = [];
  for (const env of backup.blobs) {
    if (env.tombstone) continue;
    await applyCategory(env.category, await decryptSyncBlob(env, passphrase));
    done.push(env.category);
  }
  return done;
}

// ---- account auth: Google / magic link / sessions / recovery ----------
import { buildGoogleSignInUrl, generateRecoveryKey, unwrapSyncPassphrase, wrapSyncPassphrase } from '@src/lumatrail/auth';
import type { RecoveryWrap } from '@src/lumatrail/auth';
import { parseAuthRedirect, pkceChallenge, randomToken } from '@src/lumatrail/google-calendar';

const deviceLabel = () => `Chrome extension ${navigator.platform || ''}`.trim();

export interface AuthMethods {
  emailPassword: boolean;
  google: { configured: boolean };
  magicLink: { configured: boolean; reason?: string };
}
export async function syncAuthMethods(serverUrl: string): Promise<AuthMethods> {
  await setSyncConfig({ serverUrl });
  const res = await api('/v1/auth/methods');
  if (!res.ok) throw new Error(`Auth methods failed (${res.status})`);
  return (await res.json()) as AuthMethods;
}

/** Google sign-in: PKCE in the extension; the server exchanges the code
 *  and verifies the ID token. BYO client ID must match the server's. */
export async function syncGoogleAuth(serverUrl: string, clientId: string): Promise<string> {
  await setSyncConfig({ serverUrl, googleClientId: clientId.trim() });
  const verifier = randomToken(48);
  const state = randomToken(24);
  const redirectUri = chrome.identity.getRedirectURL();
  const url = buildGoogleSignInUrl({ clientId, redirectUri, state, codeChallenge: await pkceChallenge(verifier) });
  const redirect = await new Promise<string>((resolve, reject) =>
    chrome.identity.launchWebAuthFlow({ url, interactive: true }, r =>
      chrome.runtime.lastError || !r
        ? reject(new Error(chrome.runtime.lastError?.message ?? 'Google sign-in was cancelled'))
        : resolve(r),
    ),
  );
  const { code } = parseAuthRedirect(redirect, state);
  const res = await api('/v1/auth/google', {
    method: 'POST',
    body: JSON.stringify({ code, codeVerifier: verifier, redirectUri, clientId: clientId.trim(), deviceLabel: deviceLabel() }),
  });
  const j = (await res.json().catch(() => ({}))) as { token?: string; email?: string; error?: string; reason?: string };
  if (!res.ok || !j.token) throw new Error(j.reason ?? j.error ?? `Google sign-in failed (${res.status})`);
  await setSyncConfig({ token: j.token, email: j.email ?? '' });
  return j.email ?? '';
}

export async function syncMagicLink(serverUrl: string, email: string): Promise<void> {
  await setSyncConfig({ serverUrl, email });
  const res = await api('/v1/auth/magic-link', { method: 'POST', body: JSON.stringify({ email }) });
  const j = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
  if (!res.ok) throw new Error(j.reason ?? j.error ?? `Magic link failed (${res.status})`);
}
export async function syncMagicConsume(code: string): Promise<string> {
  const res = await api('/v1/auth/magic-link/consume', {
    method: 'POST',
    body: JSON.stringify({ token: code.trim(), deviceLabel: deviceLabel() }),
  });
  const j = (await res.json().catch(() => ({}))) as { token?: string; email?: string; error?: string };
  if (!res.ok || !j.token) throw new Error(j.error ?? `Magic link sign-in failed (${res.status})`);
  await setSyncConfig({ token: j.token, email: j.email ?? '' });
  return j.email ?? '';
}

export interface SyncSession {
  id: string; deviceLabel: string; createdAt: number; lastSeenAt: number; expiresAt: number; current: boolean;
}
export async function syncSessions(): Promise<SyncSession[]> {
  const res = await api('/v1/sessions');
  const j = (await res.json().catch(() => ({}))) as { sessions?: SyncSession[]; error?: string };
  if (!res.ok) throw new Error(j.error ?? `Sessions failed (${res.status})`);
  return j.sessions ?? [];
}
export async function syncRevokeSession(id: string): Promise<void> {
  const res = await api(`/v1/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`Revoke failed (${res.status})`);
}
export async function syncRevokeOthers(): Promise<number> {
  const res = await api('/v1/sessions/revoke-others', { method: 'POST', body: '{}' });
  const j = (await res.json().catch(() => ({}))) as { revoked?: number };
  if (!res.ok) throw new Error(`Revoke others failed (${res.status})`);
  return j.revoked ?? 0;
}
export async function syncLogout(): Promise<void> {
  await api('/v1/logout', { method: 'POST', body: '{}' }).catch(() => undefined);
  await setSyncConfig({ token: '' });
}

/** Create a recovery key, wrap the sync passphrase, upload only the wrap.
 *  The key is returned once for the user to store offline. */
export async function syncCreateRecovery(passphrase: string): Promise<string> {
  const recoveryKey = generateRecoveryKey();
  const wrap = await wrapSyncPassphrase(passphrase, recoveryKey);
  const res = await api('/v1/recovery-wrap', { method: 'PUT', body: JSON.stringify(wrap) });
  if (!res.ok) throw new Error(`Recovery upload failed (${res.status}) — sign in first`);
  return recoveryKey;
}
export async function syncRecoverPassphrase(recoveryKey: string): Promise<string> {
  const res = await api('/v1/recovery-wrap');
  if (res.status === 404) throw new Error('No recovery wrap on this account');
  if (!res.ok) throw new Error(`Recovery download failed (${res.status}) — sign in first`);
  return unwrapSyncPassphrase((await res.json()) as RecoveryWrap, recoveryKey);
}

export async function syncDeleteAccount(): Promise<void> {
  const res = await api('/v1/account', {
    method: 'DELETE',
    body: JSON.stringify({ confirm: 'delete-my-account' }),
  });
  if (!res.ok) throw new Error(`Account delete failed (${res.status})`);
  await setSyncConfig({ token: '', email: '' });
}

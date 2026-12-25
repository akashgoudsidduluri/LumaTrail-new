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
  const res = await api(`/v1/${op}`, { method: 'POST', body: JSON.stringify({ email, password }) });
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

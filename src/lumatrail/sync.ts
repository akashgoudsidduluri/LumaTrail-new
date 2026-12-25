/**
 * E2E sync + encrypted backup envelopes. The server (server/) stores only
 * these ciphertext blobs; it never sees plaintext or the sync passphrase.
 * Key: PBKDF2-HMAC-SHA-256 600k → AES-GCM-256, AAD binds category+version
 * so a blob cannot be replayed into another category.
 */
export const SYNC_CATEGORIES = ['vault', 'memory', 'settings', 'history'] as const;
export type SyncCategory = (typeof SYNC_CATEGORIES)[number];

export interface SyncEnvelope {
  v: 1;
  kind: 'lumatrail-sync';
  category: SyncCategory;
  version: number;
  updatedAt: number;
  deviceId: string;
  salt: string;
  iv: string;
  ciphertext: string;
  tombstone?: boolean;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: 600_000 },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptSyncBlob(o: {
  category: SyncCategory;
  version: number;
  deviceId: string;
  passphrase: string;
  plaintext: string;
  now?: number;
}): Promise<SyncEnvelope> {
  if (o.passphrase.length < 10) throw new Error('Sync passphrase must be at least 10 characters');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(o.passphrase, salt);
  const aad = enc.encode(`lumatrail-sync:${o.category}:v${o.version}`);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad }, key, enc.encode(o.plaintext));
  return {
    v: 1, kind: 'lumatrail-sync', category: o.category, version: o.version,
    updatedAt: o.now ?? Date.now(), deviceId: o.deviceId,
    salt: b64(salt), iv: b64(iv), ciphertext: b64(new Uint8Array(ct)),
  };
}

export function tombstone(category: SyncCategory, version: number, deviceId: string): SyncEnvelope {
  return { v: 1, kind: 'lumatrail-sync', category, version, updatedAt: Date.now(), deviceId, salt: '', iv: '', ciphertext: '', tombstone: true };
}

export async function decryptSyncBlob(env: SyncEnvelope, passphrase: string): Promise<string> {
  if (env.kind !== 'lumatrail-sync' || env.v !== 1) throw new Error('Not a LumaTrail sync envelope');
  if (env.tombstone) throw new Error('Tombstone: category was deleted');
  const key = await deriveKey(passphrase, unb64(env.salt));
  const aad = enc.encode(`lumatrail-sync:${env.category}:v${env.version}`);
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(env.iv) as BufferSource, additionalData: aad }, key, unb64(env.ciphertext) as BufferSource);
    return dec.decode(pt);
  } catch {
    throw new Error('Sync decrypt failed: wrong passphrase or corrupted/tampered blob');
  }
}

/** Backup file = one envelope per category, same crypto as sync. */
export interface BackupFile { kind: 'lumatrail-backup'; v: 1; exportedAt: number; blobs: SyncEnvelope[] }
export function makeBackup(blobs: SyncEnvelope[]): string {
  return JSON.stringify({ kind: 'lumatrail-backup', v: 1, exportedAt: Date.now(), blobs } satisfies BackupFile, null, 2);
}
export function parseBackup(text: string): BackupFile {
  const j = JSON.parse(text) as BackupFile;
  if (j.kind !== 'lumatrail-backup' || j.v !== 1 || !Array.isArray(j.blobs)) throw new Error('Not a LumaTrail backup file');
  for (const b of j.blobs) if (!SYNC_CATEGORIES.includes(b.category)) throw new Error(`Unknown backup category ${String(b.category)}`);
  return j;
}

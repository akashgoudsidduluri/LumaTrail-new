/**
 * Account auth helpers: Google sign-in URL (PKCE, BYO client ID) and the
 * recovery key that wraps the sync passphrase.
 *
 * Recovery design: a random 256-bit recovery key is shown to the user
 * ONCE. The sync passphrase is encrypted under a key derived from it
 * (PBKDF2-HMAC-SHA-256 600k → AES-GCM-256, AAD bound) and only that
 * opaque wrap is uploaded. The server cannot unwrap it; losing both the
 * passphrase and the recovery key loses synced data (by design).
 */
import { GOOGLE_AUTH_ENDPOINT, validClientId } from './google-calendar';
import { decodeBase64Strict } from './sync';

export const GOOGLE_SIGNIN_SCOPE = 'openid email profile';

export function buildGoogleSignInUrl(o: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  if (!o.state || o.state.length > 256 || !o.codeChallenge || o.codeChallenge.length > 256)
    throw new Error('Google sign-in state/challenge invalid');
  if (!validClientId(o.clientId))
    throw new Error('That does not look like a Google OAuth client ID (…apps.googleusercontent.com)');
  const u = new URL(GOOGLE_AUTH_ENDPOINT);
  u.searchParams.set('client_id', o.clientId.trim());
  u.searchParams.set('redirect_uri', o.redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', GOOGLE_SIGNIN_SCOPE);
  u.searchParams.set('state', o.state);
  u.searchParams.set('code_challenge', o.codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('prompt', 'select_account');
  return u.toString();
}

// ---- recovery key ------------------------------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** 256-bit recovery key, grouped for copying: LT-XXXX-XXXX-… */
export function generateRecoveryKey(): string {
  const raw = base32(crypto.getRandomValues(new Uint8Array(32)));
  return 'LT-' + (raw.match(/.{1,4}/g) ?? []).join('-');
}

export function normalizeRecoveryKey(key: string): string {
  return key
    .trim()
    .toUpperCase()
    .replace(/[^A-Z2-7]/g, '')
    .replace(/^LT/, '');
}

export interface RecoveryWrap {
  v: 1;
  kind: 'lumatrail-recovery-wrap';
  salt: string;
  iv: string;
  ciphertext: string;
  createdAt: number;
}

async function recoveryAesKey(recoveryKey: string, salt: Uint8Array): Promise<CryptoKey> {
  const normalized = normalizeRecoveryKey(recoveryKey);
  if (normalized.length < 40 || normalized.length > 128) throw new Error('Recovery key looks incomplete');
  const base = await crypto.subtle.importKey('raw', enc.encode(normalized), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: 600_000 },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

const RECOVERY_AAD = enc.encode('lumatrail-recovery-wrap:v1');

export async function wrapSyncPassphrase(passphrase: string, recoveryKey: string): Promise<RecoveryWrap> {
  if (typeof passphrase !== 'string' || passphrase.length < 10)
    throw new Error('Sync passphrase must be at least 10 characters');
  if (passphrase.length > 1024) throw new Error('Sync passphrase too long');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await recoveryAesKey(recoveryKey, salt);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: RECOVERY_AAD },
    key,
    enc.encode(passphrase),
  );
  return {
    v: 1,
    kind: 'lumatrail-recovery-wrap',
    salt: b64(salt),
    iv: b64(iv),
    ciphertext: b64(new Uint8Array(ct)),
    createdAt: Date.now(),
  };
}

/** Strict recovery-wrap schema (server-supplied JSON is untrusted):
 *  exact salt/iv sizes, bounded ciphertext, no junk fields relied on. */
export function validateRecoveryWrap(raw: unknown): RecoveryWrap {
  const w = raw as Partial<RecoveryWrap> | null;
  if (
    !w ||
    typeof w !== 'object' ||
    Array.isArray(w) ||
    w.kind !== 'lumatrail-recovery-wrap' ||
    w.v !== 1 ||
    !decodeBase64Strict(w.salt, 16, 16) ||
    !decodeBase64Strict(w.iv, 12, 12) ||
    !decodeBase64Strict(w.ciphertext, 17, 4096) ||
    typeof w.createdAt !== 'number' ||
    !Number.isFinite(w.createdAt) ||
    w.createdAt <= 0
  )
    throw new Error('Not a LumaTrail recovery wrap');
  return {
    v: 1,
    kind: 'lumatrail-recovery-wrap',
    salt: w.salt as string,
    iv: w.iv as string,
    ciphertext: w.ciphertext as string,
    createdAt: w.createdAt,
  };
}

export async function unwrapSyncPassphrase(rawWrap: RecoveryWrap, recoveryKey: string): Promise<string> {
  const wrap = validateRecoveryWrap(rawWrap);
  const key = await recoveryAesKey(recoveryKey, unb64(wrap.salt));
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(wrap.iv) as BufferSource, additionalData: RECOVERY_AAD },
      key,
      unb64(wrap.ciphertext) as BufferSource,
    );
    return dec.decode(pt);
  } catch {
    throw new Error('Recovery failed: wrong recovery key or corrupted wrap');
  }
}

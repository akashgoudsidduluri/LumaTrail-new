/**
 * Experimental encrypted local vault (Stage 3 trust layer).
 *
 * AES-GCM-256 with a key derived from the user's passphrase via
 * PBKDF2-HMAC-SHA-256. Only ciphertext (plus entry *names* as metadata)
 * is persisted; the passphrase and plaintext live only in memory while
 * unlocked, and the session auto-locks after a timeout.
 *
 * UNAUDITED: this has not had a security audit and is NOT a replacement
 * for the browser's password manager. Vault contents must never be sent
 * to a model — `scrubVaultValues` exists so any text leaving the device
 * can be checked against unlocked values. Synthetic secrets only in tests.
 */

export const VAULT_UNAUDITED_LABEL =
  'Experimental, unaudited vault — not a password-manager replacement. Keep real passwords in your browser password manager.';
export const VAULT_DEFAULT_ITERATIONS = 600_000;
export const VAULT_DEFAULT_LOCK_MS = 5 * 60_000;

export interface VaultRecord {
  v: 1;
  kdf: 'PBKDF2-SHA-256';
  iterations: number;
  /** base64 */
  salt: string;
  /** base64, fresh per encryption */
  iv: string;
  /** base64 AES-GCM ciphertext of JSON {entries} */
  ciphertext: string;
  /** Entry names only (metadata, not values) so locked UI can list what exists. */
  entryNames: string[];
  createdAt: string;
  updatedAt: string;
  /**
   * Vault lifecycle generation (.25): minted at creation, preserved across
   * put/remove re-encryptions, replaced only by erase + fresh creation (or
   * an external record replace). A session/editor bound to an older
   * generation must never persist over a newer vault. Absent on pre-.25
   * records; vaultGenerationOf derives a stable legacy fingerprint.
   */
  generation?: string;
}

/** The generation a record belongs to (legacy records: stable fingerprint). */
export function vaultGenerationOf(record: VaultRecord): string {
  return typeof record.generation === 'string' && record.generation
    ? record.generation
    : `legacy:${record.createdAt}:${record.salt}`;
}

export type VaultEntries = Record<string, string>;

export class VaultUnlockError extends Error {
  constructor() {
    super('Vault unlock failed: wrong passphrase or corrupted vault');
    this.name = 'VaultUnlockError';
  }
}
export class VaultLockedError extends Error {
  constructor() {
    super('Vault is locked');
    this.name = 'VaultLockedError';
  }
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptVault(
  passphrase: string,
  entries: VaultEntries,
  options: { iterations?: number; createdAt?: string; generation?: string } = {},
): Promise<VaultRecord> {
  if (!passphrase) throw new Error('Vault passphrase must not be empty');
  const iterations = options.iterations ?? VAULT_DEFAULT_ITERATIONS;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(passphrase, salt, iterations);
  const plaintext = enc.encode(JSON.stringify({ entries }));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, plaintext as BufferSource),
  );
  const now = new Date().toISOString();
  return {
    v: 1,
    kdf: 'PBKDF2-SHA-256',
    iterations,
    salt: b64(salt),
    iv: b64(iv),
    ciphertext: b64(cipher),
    entryNames: Object.keys(entries).sort(),
    createdAt: options.createdAt ?? now,
    updatedAt: now,
    generation: options.generation ?? crypto.randomUUID(),
  };
}

export async function decryptVault(record: VaultRecord, passphrase: string): Promise<VaultEntries> {
  try {
    const key = await deriveKey(passphrase, unb64(record.salt), record.iterations);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(record.iv) as BufferSource },
      key,
      unb64(record.ciphertext) as BufferSource,
    );
    const parsed = JSON.parse(dec.decode(plain)) as { entries?: unknown };
    if (!parsed.entries || typeof parsed.entries !== 'object') throw new Error('bad shape');
    const entries: VaultEntries = {};
    for (const [k, v] of Object.entries(parsed.entries as Record<string, unknown>)) {
      if (typeof v !== 'string') throw new Error('bad entry');
      entries[k] = v;
    }
    return entries;
  } catch {
    throw new VaultUnlockError();
  }
}

/** Encoded forms of a vault value (.30.9): base64 (standard/urlsafe,
 *  padded or not), hex, URL-encoded, JSON-escaped and spaced-out
 *  spellings must not smuggle the value past the scrub. */
export function vaultValueVariants(value: string): string[] {
  const variants = new Set<string>([value]);
  if (value.length < 4) return [...variants];
  try {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    const b64 = btoa(binary);
    variants.add(b64);
    variants.add(b64.replace(/=+$/, ''));
    variants.add(b64.replace(/\+/g, '-').replace(/\//g, '_'));
    variants.add(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
    variants.add([...bytes].map(b => b.toString(16).padStart(2, '0')).join(''));
    variants.add([...bytes].map(b => b.toString(16).padStart(2, '0').toUpperCase()).join(''));
  } catch {
    /* encoding unavailable: exact form still scrubbed */
  }
  try {
    variants.add(encodeURIComponent(value));
  } catch {
    /* ignore */
  }
  variants.add(JSON.stringify(value).slice(1, -1));
  if (value.length >= 6) variants.add([...value].join(' '));
  return [...variants].filter(v => v.length >= 4).sort((a, b) => b.length - a.length);
}

/** Replace every unlocked vault value in text. Values never go to a model. */
export function scrubVaultValues(text: string, entries: VaultEntries): { text: string; scrubbed: number } {
  let out = text;
  let scrubbed = 0;
  for (const value of Object.values(entries)) {
    if (!value) continue;
    for (const variant of vaultValueVariants(value)) {
      const parts = out.split(variant);
      if (parts.length > 1) {
        scrubbed += parts.length - 1;
        out = parts.join('[redacted:vault]');
      }
    }
  }
  return { text: out, scrubbed };
}

/** In-memory unlocked session with auto-lock. Plaintext dies on lock. */
export class VaultSession {
  #entries: VaultEntries | null = null;
  #passphrase: string | null = null;
  #iterations: number | undefined;
  #generation: string | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  readonly lockMs: number;
  onLock: (() => void) | null = null;

  constructor(lockMs: number = VAULT_DEFAULT_LOCK_MS) {
    this.lockMs = lockMs;
  }
  get unlocked(): boolean {
    return this.#entries !== null;
  }
  /** Generation of the unlocked vault, or null while locked. */
  get generation(): string | null {
    return this.#entries ? this.#generation : null;
  }
  #arm() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.lock(), this.lockMs);
  }
  async unlock(record: VaultRecord, passphrase: string): Promise<void> {
    const entries = await decryptVault(record, passphrase);
    this.#entries = entries;
    this.#passphrase = passphrase;
    this.#iterations = record.iterations;
    this.#generation = vaultGenerationOf(record);
    this.#arm();
  }
  /** Create a fresh vault and leave it unlocked. Caller persists the record. */
  async create(passphrase: string, entries: VaultEntries = {}, iterations?: number): Promise<VaultRecord> {
    const record = await encryptVault(passphrase, entries, { iterations });
    this.#entries = { ...entries };
    this.#passphrase = passphrase;
    this.#iterations = iterations;
    this.#generation = record.generation ?? null;
    this.#arm();
    return record;
  }
  lock(): void {
    const was = this.unlocked;
    this.#entries = null;
    this.#passphrase = null;
    this.#iterations = undefined;
    this.#generation = null;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    if (was) this.onLock?.();
  }
  #require(): VaultEntries {
    if (!this.#entries) throw new VaultLockedError();
    this.#arm(); // activity extends the unlock window
    return this.#entries;
  }
  names(): string[] {
    return Object.keys(this.#require()).sort();
  }
  get(name: string): string | undefined {
    return this.#require()[name];
  }
  entriesSnapshot(): VaultEntries {
    return { ...this.#require() };
  }
  /** Mutate and return the re-encrypted record for the caller to persist. */
  async put(name: string, value: string, createdAt?: string): Promise<VaultRecord> {
    const entries = this.#require();
    entries[name] = value;
    return encryptVault(this.#passphrase!, entries, {
      createdAt,
      iterations: this.#iterations,
      generation: this.#generation ?? undefined,
    });
  }
  async remove(name: string, createdAt?: string): Promise<VaultRecord> {
    const entries = this.#require();
    delete entries[name];
    return encryptVault(this.#passphrase!, entries, {
      createdAt,
      iterations: this.#iterations,
      generation: this.#generation ?? undefined,
    });
  }
}

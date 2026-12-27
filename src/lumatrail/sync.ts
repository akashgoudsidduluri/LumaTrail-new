/**
 * E2E sync + encrypted backup envelopes. The server (server/) stores only
 * these ciphertext blobs; it never sees plaintext or the sync passphrase.
 * Key: PBKDF2-HMAC-SHA-256 600k → AES-GCM-256, AAD binds category+version
 * so a blob cannot be replayed into another category.
 *
 * Replay defence is layered, because AAD alone is not enough: a hostile
 * or confused server can return a *valid* envelope for category B when
 * category A was requested (its AAD verifies for B). Pull therefore
 * requires the envelope category to equal the requested category
 * (decryptSyncBlob's expectedCategory), the envelope schema is strictly
 * validated before any crypto, and the decrypted plaintext must match
 * the category's schema/allowlist before it is applied — history in
 * particular may only ever write its own storage keys, never arbitrary
 * chrome.storage keys (sync config, vault, provider keys…).
 */
import { activeMemoryFacts, MEMORY_MAX_FACTS } from './long-term-memory';
import type { MemoryFact } from './long-term-memory';
import type { VaultRecord } from './vault';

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

/** Plaintext cap: the server body cap is 2 MiB and base64 inflates by
 *  4/3, so anything larger could never round-trip anyway. */
export const SYNC_MAX_PLAINTEXT_CHARS = 1_200_000;
export const SYNC_MAX_VERSION = 2_147_483_647;
const MAX_CIPHERTEXT_B64 = 1_800_000;

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (b: Uint8Array): string => {
  // Chunked: String.fromCharCode(...b) overflows the stack on big blobs.
  let out = '';
  for (let i = 0; i < b.length; i += 0x8000) out += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(out);
};
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** Strict base64 decode with a bounded decoded length, or null. */
export function decodeBase64Strict(s: unknown, minBytes: number, maxBytes: number): Uint8Array | null {
  if (typeof s !== 'string' || !s || s.length % 4 !== 0 || !B64_RE.test(s)) return null;
  try {
    const bytes = Uint8Array.from(atob(s), c => c.charCodeAt(0));
    return bytes.length >= minBytes && bytes.length <= maxBytes ? bytes : null;
  } catch {
    return null;
  }
}
const unb64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

const ENVELOPE_KEYS = new Set([
  'v',
  'kind',
  'category',
  'version',
  'updatedAt',
  'deviceId',
  'salt',
  'iv',
  'ciphertext',
  'tombstone',
]);

/**
 * Strict envelope schema. Returns a clean copy (allowlisted fields only)
 * or throws. When expectedCategory is given the envelope must be for
 * exactly that category — the cross-category replay check.
 */
export function validateSyncEnvelope(raw: unknown, expectedCategory?: SyncCategory): SyncEnvelope {
  const bad = (why: string): never => {
    throw new Error(`Invalid sync envelope: ${why}`);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('not an object');
  const env = raw as Record<string, unknown>;
  for (const k of Object.keys(env)) if (!ENVELOPE_KEYS.has(k)) bad(`unknown field ${k}`);
  if (env.kind !== 'lumatrail-sync' || env.v !== 1) bad('not a LumaTrail sync envelope');
  if (!SYNC_CATEGORIES.includes(env.category as SyncCategory)) bad('unknown category');
  const category = env.category as SyncCategory;
  if (expectedCategory && category !== expectedCategory)
    bad(`category mismatch: expected ${expectedCategory}, got ${category} (cross-category replay refused)`);
  if (!Number.isInteger(env.version) || (env.version as number) < 1 || (env.version as number) > SYNC_MAX_VERSION)
    bad('version out of range');
  if (typeof env.updatedAt !== 'number' || !Number.isFinite(env.updatedAt) || env.updatedAt <= 0)
    bad('updatedAt invalid');
  if (typeof env.deviceId !== 'string' || !env.deviceId || env.deviceId.length > 128) bad('deviceId invalid');
  const base: SyncEnvelope = {
    v: 1,
    kind: 'lumatrail-sync',
    category,
    version: env.version as number,
    updatedAt: env.updatedAt as number,
    deviceId: env.deviceId as string,
    salt: '',
    iv: '',
    ciphertext: '',
  };
  if (env.tombstone !== undefined && typeof env.tombstone !== 'boolean') bad('tombstone invalid');
  if (env.tombstone === true) {
    if (env.salt !== '' || env.iv !== '' || env.ciphertext !== '') bad('tombstone must carry no ciphertext');
    return { ...base, tombstone: true };
  }
  if (!decodeBase64Strict(env.salt, 16, 16)) bad('salt must be 16 bytes of base64');
  if (!decodeBase64Strict(env.iv, 12, 12)) bad('iv must be 12 bytes of base64');
  if (typeof env.ciphertext !== 'string' || env.ciphertext.length > MAX_CIPHERTEXT_B64) bad('ciphertext too large');
  // AES-GCM tag alone is 16 bytes; plaintext cap bounds the rest.
  if (!decodeBase64Strict(env.ciphertext, 17, SYNC_MAX_PLAINTEXT_CHARS + 64)) bad('ciphertext invalid');
  return { ...base, salt: env.salt as string, iv: env.iv as string, ciphertext: env.ciphertext as string };
}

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

function checkPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length < 10)
    throw new Error('Sync passphrase must be at least 10 characters');
  if (passphrase.length > 1024) throw new Error('Sync passphrase too long');
}

export async function encryptSyncBlob(o: {
  category: SyncCategory;
  version: number;
  deviceId: string;
  passphrase: string;
  plaintext: string;
  now?: number;
}): Promise<SyncEnvelope> {
  if (!SYNC_CATEGORIES.includes(o.category)) throw new Error(`Unknown sync category ${String(o.category)}`);
  if (!Number.isInteger(o.version) || o.version < 1 || o.version > SYNC_MAX_VERSION)
    throw new Error('Sync version out of range');
  if (!o.deviceId || o.deviceId.length > 128) throw new Error('Sync deviceId invalid');
  checkPassphrase(o.passphrase);
  if (typeof o.plaintext !== 'string' || o.plaintext.length > SYNC_MAX_PLAINTEXT_CHARS)
    throw new Error('Sync category too large to sync (over 1.2M characters)');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(o.passphrase, salt);
  const aad = enc.encode(`lumatrail-sync:${o.category}:v${o.version}`);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad },
    key,
    enc.encode(o.plaintext),
  );
  return {
    v: 1,
    kind: 'lumatrail-sync',
    category: o.category,
    version: o.version,
    updatedAt: o.now ?? Date.now(),
    deviceId: o.deviceId,
    salt: b64(salt),
    iv: b64(iv),
    ciphertext: b64(new Uint8Array(ct)),
  };
}

export function tombstone(category: SyncCategory, version: number, deviceId: string): SyncEnvelope {
  if (!SYNC_CATEGORIES.includes(category)) throw new Error(`Unknown sync category ${String(category)}`);
  if (!Number.isInteger(version) || version < 1 || version > SYNC_MAX_VERSION)
    throw new Error('Sync version out of range');
  if (!deviceId || deviceId.length > 128) throw new Error('Sync deviceId invalid');
  return {
    v: 1,
    kind: 'lumatrail-sync',
    category,
    version,
    updatedAt: Date.now(),
    deviceId,
    salt: '',
    iv: '',
    ciphertext: '',
    tombstone: true,
  };
}

export async function decryptSyncBlob(
  rawEnv: SyncEnvelope,
  passphrase: string,
  expectedCategory?: SyncCategory,
): Promise<string> {
  const env = validateSyncEnvelope(rawEnv, expectedCategory);
  if (env.tombstone) throw new Error('Tombstone: category was deleted');
  checkPassphrase(passphrase);
  const key = await deriveKey(passphrase, unb64(env.salt));
  const aad = enc.encode(`lumatrail-sync:${env.category}:v${env.version}`);
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: unb64(env.iv) as BufferSource, additionalData: aad },
      key,
      unb64(env.ciphertext) as BufferSource,
    );
    const text = dec.decode(pt);
    if (text.length > SYNC_MAX_PLAINTEXT_CHARS) throw new Error('too large');
    return text;
  } catch {
    throw new Error('Sync decrypt failed: wrong passphrase or corrupted/tampered blob');
  }
}

// ---- category plaintext schemas (apply-side allowlists) -----------------

export interface SyncedSettings {
  profileName?: string;
  customInstructions?: string;
  theme?: 'system' | 'light' | 'dark';
  uiLanguage?: 'auto' | 'en' | 'zh_CN' | 'zh_TW';
  responseLanguage?: string;
  dictationLanguage?: string;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Legacy history keys (pre-.24): collect wrote these chrome.storage
 *  keys while real conversations lived in IndexedDB, so old backups
 *  restored 0 conversations while reporting success. They are still
 *  recognised on import so the result can be reported honestly
 *  (0 conversations restored), never written as if they were history. */
export const HISTORY_KEY_RE = /^nb\.conversation(?:s|\.[A-Za-z0-9_-]{1,128}(?:\.[A-Za-z0-9_-]{1,64})?)$/;
export function isHistorySyncKey(key: string): boolean {
  return HISTORY_KEY_RE.test(key);
}

/**
 * History plaintext v2 (.24): the real IndexedDB records — conversations,
 * their entry trees, and attachment blobs (base64). Merge-by-id on apply;
 * run records and tab ids are device-local and never synced (status is
 * normalised to idle, tabs cleared). Counts travel with every result so
 * "history done" always says how many conversations it means.
 */
export interface HistoryData {
  kind: 'lumatrail-history';
  v: 2;
  conversations: Array<Record<string, unknown>>;
  entries: Array<Record<string, unknown>>;
  blobs: Array<Record<string, unknown>>;
  /** Set only for a pre-.24 backup: legacy keys found, 0 conversations in it. */
  legacyKeys?: number;
}
export const HISTORY_MAX_CONVERSATIONS = 500;
export const HISTORY_MAX_ENTRIES = 20_000;
export const HISTORY_MAX_BLOBS = 500;
const ENTRY_TYPES = new Set(['message', 'ui', 'intent', 'context_edit', 'compaction', 'model_change', 'mode_change']);
const CONVERSATION_STATUSES = new Set([
  'idle',
  'running',
  'awaiting_user',
  'interrupted',
  'done',
  'failed',
  'stopped',
  'capped',
]);

function parseHistory(data: Record<string, unknown>): HistoryData {
  const bad = (why: string): never => {
    throw new Error(`history: ${why} (refused)`);
  };
  if (data.kind !== 'lumatrail-history' || data.v !== 2) {
    // Pre-.24 shape: a map of legacy storage keys. Anything else is refused;
    // legacy keys are counted, not applied — they hold no conversations.
    const keys = Object.keys(data);
    if (keys.length > 500) bad('too many history keys');
    for (const key of keys)
      if (!isHistorySyncKey(key)) bad(`key ${key} is not a history key — history sync cannot write other storage`);
    return { kind: 'lumatrail-history', v: 2, conversations: [], entries: [], blobs: [], legacyKeys: keys.length };
  }
  const conversations = data.conversations as Array<Record<string, unknown>>;
  const entries = data.entries as Array<Record<string, unknown>>;
  const blobs = data.blobs as Array<Record<string, unknown>>;
  if (!Array.isArray(conversations) || conversations.length > HISTORY_MAX_CONVERSATIONS)
    bad('conversations list missing or too large');
  if (!Array.isArray(entries) || entries.length > HISTORY_MAX_ENTRIES) bad('entries list missing or too large');
  if (!Array.isArray(blobs) || blobs.length > HISTORY_MAX_BLOBS) bad('blobs list missing or too large');
  const idOk = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128;
  const dateOk = (v: unknown): v is string => typeof v === 'string' && !Number.isNaN(Date.parse(v));
  const convIds = new Set<string>();
  const cleanConversations = conversations.map(raw => {
    if (!isPlainObject(raw) || !idOk(raw.id) || convIds.has(raw.id)) bad('conversation record invalid or duplicated');
    convIds.add(raw.id as string);
    if (
      typeof raw.title !== 'string' ||
      raw.title.length > 500 ||
      !dateOk(raw.createdAt) ||
      !dateOk(raw.updatedAt) ||
      !(raw.leafId === null || idOk(raw.leafId)) ||
      (raw.mode !== 'ask' && raw.mode !== 'auto') ||
      !CONVERSATION_STATUSES.has(String(raw.status))
    )
      bad('conversation record failed schema validation');
    return {
      id: raw.id,
      // Owning principal (.30.2) travels with the record; absent/invalid
      // means legacy and the applying side quarantines it.
      ...(typeof raw.owner === 'string' && raw.owner.length <= 600 ? { owner: raw.owner } : {}),
      title: raw.title,
      ...(raw.titleByUser === true ? { titleByUser: true } : {}),
      createdAt: raw.createdAt,
      updatedAt: raw.updatedAt,
      leafId: raw.leafId,
      mode: raw.mode,
      tabs: [] as number[],
      status: raw.status === 'running' || raw.status === 'awaiting_user' ? 'interrupted' : raw.status,
    };
  });
  const entryIds = new Set<string>();
  const cleanEntries = entries.map(raw => {
    if (
      !isPlainObject(raw) ||
      !idOk(raw.id) ||
      entryIds.has(raw.id) ||
      !idOk(raw.conversationId) ||
      !convIds.has(raw.conversationId) ||
      !(raw.parentId === null || idOk(raw.parentId)) ||
      !ENTRY_TYPES.has(String(raw.type)) ||
      !dateOk(raw.at)
    )
      bad('entry record invalid, duplicated, or for an unknown conversation');
    entryIds.add(raw.id as string);
    return raw;
  });
  // Ancestry (.25 E): a parent must exist AND belong to the same
  // conversation; the chain must be acyclic; the leaf must be an entry
  // of that conversation (never silently cleared).
  const entryById = new Map(cleanEntries.map(e => [e.id as string, e]));
  for (const e of cleanEntries) {
    if (e.parentId === null) continue;
    const parent = entryById.get(e.parentId as string);
    if (!parent) bad('entry parent is missing from the backup');
    if (parent!.conversationId !== e.conversationId) bad('entry parent belongs to another conversation');
  }
  for (const e of cleanEntries) {
    const seen = new Set<string>();
    let cur: Record<string, unknown> | undefined = e;
    while (cur && cur.parentId !== null) {
      if (seen.has(cur.id as string)) bad('entry ancestry contains a cycle');
      seen.add(cur.id as string);
      cur = entryById.get(cur.parentId as string);
      if (seen.size > cleanEntries.length) bad('entry ancestry contains a cycle');
    }
  }
  for (const c of cleanConversations) {
    if (c.leafId === null) continue;
    const leaf = entryById.get(c.leafId as string);
    if (!leaf) bad('conversation leaf is missing from the backup');
    if (leaf!.conversationId !== c.id) bad('conversation leaf belongs to another conversation');
  }
  const blobIds = new Set<string>();
  const cleanBlobs = blobs.map(raw => {
    if (
      !isPlainObject(raw) ||
      !idOk(raw.id) ||
      blobIds.has(raw.id) ||
      !idOk(raw.conversationId) ||
      !convIds.has(raw.conversationId) ||
      typeof raw.name !== 'string' ||
      raw.name.length > 500 ||
      typeof raw.mimeType !== 'string' ||
      raw.mimeType.length > 200 ||
      !Number.isInteger(raw.size) ||
      (raw.size as number) < 0 ||
      !dateOk(raw.createdAt) ||
      !(raw.dataBase64 === '' ? raw.size === 0 : decodeBase64Strict(raw.dataBase64, 0, SYNC_MAX_PLAINTEXT_CHARS))
    )
      bad('attachment blob record failed schema validation');
    blobIds.add(raw.id as string);
    const bytes =
      raw.dataBase64 === '' ? new Uint8Array(0) : decodeBase64Strict(raw.dataBase64, 0, SYNC_MAX_PLAINTEXT_CHARS)!;
    if (bytes.length !== raw.size) bad('attachment blob size does not match its data');
    return raw;
  });
  // Attachment references (.25 E): every attachment part in a message
  // entry must resolve to a blob of the same conversation in this backup.
  const blobById = new Map(cleanBlobs.map(b => [b.id as string, b]));
  for (const e of cleanEntries) {
    const message = isPlainObject(e.message) ? e.message : null;
    const parts = message && Array.isArray(message.parts) ? message.parts : [];
    for (const part of parts) {
      if (!isPlainObject(part) || part.type !== 'attachment') continue;
      if (!idOk(part.id)) bad('attachment part has no valid id');
      const blob = blobById.get(part.id as string);
      if (!blob) bad('entry references an attachment missing from the backup');
      if (blob!.conversationId !== e.conversationId) bad('entry attachment belongs to another conversation');
    }
  }
  // No prototype-polluting keys anywhere in entry bodies (iterative: a
  // deeply nested crafted entry must not overflow the stack).
  const stack: unknown[] = [...cleanEntries];
  let nodes = 0;
  while (stack.length) {
    const v = stack.pop();
    if (++nodes > 500_000) bad('history data too deeply nested');
    if (Array.isArray(v)) stack.push(...v);
    else if (isPlainObject(v)) {
      for (const [k, child] of Object.entries(v)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') bad(`forbidden key ${k} in entry data`);
        stack.push(child);
      }
    }
  }
  return {
    kind: 'lumatrail-history',
    v: 2,
    conversations: cleanConversations as Array<Record<string, unknown>>,
    entries: cleanEntries,
    blobs: cleanBlobs,
  };
}

export type CategoryPlaintext =
  | { category: 'vault'; data: VaultRecord }
  | { category: 'memory'; data: MemoryFact[] }
  | { category: 'settings'; data: SyncedSettings }
  | { category: 'history'; data: HistoryData };

/**
 * Parse + schema-validate decrypted plaintext for a category, returning
 * only allowlisted, type-checked data. Throws on any mismatch, so a
 * blob replayed across categories (or crafted by whoever holds the
 * passphrase / a pre-registered account) cannot smuggle arbitrary
 * settings, storage keys, vault records or memory facts.
 */
export function parseCategoryPlaintext(category: SyncCategory, plaintext: string): CategoryPlaintext {
  if (plaintext.length > SYNC_MAX_PLAINTEXT_CHARS) throw new Error(`${category}: synced data too large`);
  let data: unknown;
  try {
    data = JSON.parse(plaintext);
  } catch {
    throw new Error(`${category}: synced data is not valid JSON (refused)`);
  }
  switch (category) {
    case 'vault': {
      if (!isPlainObject(data)) throw new Error('vault: synced data is not a vault record (refused)');
      const r = data;
      // Iterations bounded both ways: too low weakens the vault, too
      // high is a CPU DoS on unlock. Created records use 600k.
      if (
        r.v !== 1 ||
        r.kdf !== 'PBKDF2-SHA-256' ||
        !Number.isInteger(r.iterations) ||
        (r.iterations as number) < 100_000 ||
        (r.iterations as number) > 2_000_000 ||
        !decodeBase64Strict(r.salt, 16, 64) ||
        !decodeBase64Strict(r.iv, 12, 32) ||
        !decodeBase64Strict(r.ciphertext, 17, 512_000) ||
        !Array.isArray(r.entryNames) ||
        r.entryNames.length > 1000 ||
        !r.entryNames.every(n => typeof n === 'string' && n.length > 0 && n.length <= 256) ||
        typeof r.createdAt !== 'string' ||
        typeof r.updatedAt !== 'string' ||
        (r.generation !== undefined &&
          (typeof r.generation !== 'string' || !r.generation || r.generation.length > 128)) ||
        Number.isNaN(Date.parse(r.createdAt)) ||
        Number.isNaN(Date.parse(r.updatedAt))
      )
        throw new Error('vault: synced vault record failed schema validation (refused)');
      return {
        category,
        data: {
          v: 1,
          kdf: 'PBKDF2-SHA-256',
          iterations: r.iterations as number,
          salt: r.salt as string,
          iv: r.iv as string,
          ciphertext: r.ciphertext as string,
          entryNames: [...(r.entryNames as string[])],
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          ...(typeof r.generation === 'string' ? { generation: r.generation } : {}),
        },
      };
    }
    case 'memory': {
      if (!Array.isArray(data) || data.length > MEMORY_MAX_FACTS * 4)
        throw new Error('memory: synced data is not a memory fact list (refused)');
      // activeMemoryFacts strict-validates each fact (source/scope/
      // expiry/sensitive) and drops malformed ones; a list where every
      // entry is invalid is a schema mismatch, not a memory sync.
      const facts = activeMemoryFacts(data);
      if (data.length > 0 && facts.length === 0)
        throw new Error('memory: no valid memory facts in synced data (refused)');
      return { category, data: facts };
    }
    case 'settings': {
      if (!isPlainObject(data)) throw new Error('settings: synced data is not a settings object (refused)');
      const out: SyncedSettings = {};
      const str = (key: string, max: number): string | undefined => {
        const v = data[key];
        if (v === undefined) return undefined;
        if (typeof v !== 'string' || v.length > max)
          throw new Error(`settings: ${key} failed schema validation (refused)`);
        return v;
      };
      // Allowlist only: synced settings can never flip safety switches
      // (allowRemoteScreenshots, defaultMode, analytics, …).
      out.profileName = str('profileName', 200);
      out.customInstructions = str('customInstructions', 10_000);
      out.responseLanguage = str('responseLanguage', 64);
      out.dictationLanguage = str('dictationLanguage', 64);
      const theme = data.theme;
      if (theme !== undefined) {
        if (theme !== 'system' && theme !== 'light' && theme !== 'dark')
          throw new Error('settings: theme failed schema validation (refused)');
        out.theme = theme;
      }
      // Older builds wrote `language`; accept it as uiLanguage.
      const lang = data.uiLanguage ?? data.language;
      if (lang !== undefined) {
        if (lang !== 'auto' && lang !== 'en' && lang !== 'zh_CN' && lang !== 'zh_TW')
          throw new Error('settings: uiLanguage failed schema validation (refused)');
        out.uiLanguage = lang;
      }
      for (const k of Object.keys(out) as Array<keyof SyncedSettings>) if (out[k] === undefined) delete out[k];
      return { category, data: out };
    }
    case 'history': {
      if (!isPlainObject(data)) throw new Error('history: synced data is not a history object (refused)');
      return { category, data: parseHistory(data) };
    }
  }
}

/** Backup file = one envelope per category, same crypto as sync. */
export interface BackupFile {
  kind: 'lumatrail-backup';
  v: 1;
  exportedAt: number;
  blobs: SyncEnvelope[];
}
export const BACKUP_MAX_CHARS = 10_000_000;
export function makeBackup(blobs: SyncEnvelope[]): string {
  const clean = blobs.map(b => validateSyncEnvelope(b));
  if (new Set(clean.map(b => b.category)).size !== clean.length) throw new Error('Backup has duplicate categories');
  return JSON.stringify(
    { kind: 'lumatrail-backup', v: 1, exportedAt: Date.now(), blobs: clean } satisfies BackupFile,
    null,
    2,
  );
}
export function parseBackup(text: string): BackupFile {
  if (typeof text !== 'string' || text.length > BACKUP_MAX_CHARS) throw new Error('Backup file too large');
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error('Not a LumaTrail backup file');
  }
  if (!isPlainObject(j) || j.kind !== 'lumatrail-backup' || j.v !== 1 || !Array.isArray(j.blobs))
    throw new Error('Not a LumaTrail backup file');
  if (typeof j.exportedAt !== 'number' || !Number.isFinite(j.exportedAt) || j.exportedAt <= 0)
    throw new Error('Not a LumaTrail backup file');
  if (j.blobs.length > SYNC_CATEGORIES.length) throw new Error('Backup has too many blobs');
  const blobs = j.blobs.map(b => validateSyncEnvelope(b));
  if (new Set(blobs.map(b => b.category)).size !== blobs.length) throw new Error('Backup has duplicate categories');
  return { kind: 'lumatrail-backup', v: 1, exportedAt: j.exportedAt, blobs };
}

/** Conflict-safe history merge plan (.25 E). Pure: given the local rows
 *  and a validated incoming backup, decide per row whether it is added,
 *  unchanged, updated, or in conflict. Conflicts keep the local row —
 *  reimporting an older backup can never roll the active branch back,
 *  and a divergent branch is preserved locally while its new entries
 *  still merge in. */
export interface HistoryMergePlan {
  added: number;
  unchanged: number;
  updated: number;
  conflicts: number;
  conflictIds: string[];
  writeConversations: Array<Record<string, unknown>>;
  writeEntries: Array<Record<string, unknown>>;
  writeBlobs: Array<Record<string, unknown>>;
  summary: string;
}

export function planHistoryMerge(
  existing: {
    conversations: Array<Record<string, unknown>>;
    entries: Array<Record<string, unknown>>;
    blobs: Array<Record<string, unknown>>;
  },
  incoming: HistoryData,
): HistoryMergePlan {
  let added = 0,
    unchanged = 0,
    updated = 0,
    conflicts = 0;
  const conflictIds: string[] = [];
  const writeConversations: Array<Record<string, unknown>> = [];
  const writeEntries: Array<Record<string, unknown>> = [];
  const writeBlobs: Array<Record<string, unknown>> = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  const localEntries = new Map(existing.entries.map(e => [e.id as string, e]));
  for (const e of incoming.entries) {
    const local = localEntries.get(e.id as string);
    if (!local) {
      added++;
      writeEntries.push(e);
    } else if (same(local, e)) unchanged++;
    else {
      conflicts++;
      conflictIds.push(e.id as string);
    }
  }
  const localBlobs = new Map(existing.blobs.map(b => [b.id as string, b]));
  for (const b of incoming.blobs) {
    const local = localBlobs.get(b.id as string);
    if (!local) {
      added++;
      writeBlobs.push(b);
    } else if (
      local.conversationId === b.conversationId &&
      local.size === b.size &&
      local.name === b.name &&
      local.mimeType === b.mimeType
    )
      unchanged++;
    else {
      conflicts++;
      conflictIds.push(b.id as string);
    }
  }
  // Ancestry over the merged tree (local rows win on conflict).
  const parentOf = new Map<string, string | null>();
  for (const e of incoming.entries) parentOf.set(e.id as string, (e.parentId as string | null) ?? null);
  for (const e of existing.entries) parentOf.set(e.id as string, (e.parentId as string | null) ?? null);
  const isDescendantOrEqual = (leaf: string | null, ancestor: string | null): boolean => {
    if (ancestor === null) return true;
    let cur: string | null = leaf;
    const seen = new Set<string>();
    while (cur !== null && !seen.has(cur)) {
      if (cur === ancestor) return true;
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
    return false;
  };
  const localConvs = new Map(existing.conversations.map(c => [c.id as string, c]));
  for (const c of incoming.conversations) {
    const local = localConvs.get(c.id as string);
    if (!local) {
      added++;
      writeConversations.push(c);
      continue;
    }
    const localLeaf = (local.leafId as string | null) ?? null;
    const incomingLeaf = (c.leafId as string | null) ?? null;
    if (localLeaf === incomingLeaf && local.updatedAt === c.updatedAt && local.title === c.title) {
      unchanged++;
    } else if (isDescendantOrEqual(incomingLeaf, localLeaf) && String(c.updatedAt) >= String(local.updatedAt)) {
      updated++;
      writeConversations.push(c);
    } else {
      // Stale or divergent: preserve the local (newer) branch.
      conflicts++;
      conflictIds.push(c.id as string);
    }
  }
  const summary =
    `${added} added, ${unchanged} unchanged, ${updated} updated, ${conflicts} conflict(s) kept local` +
    (conflicts ? ` (${conflictIds.slice(0, 5).join(', ')}${conflictIds.length > 5 ? ', …' : ''})` : '');
  return { added, unchanged, updated, conflicts, conflictIds, writeConversations, writeEntries, writeBlobs, summary };
}

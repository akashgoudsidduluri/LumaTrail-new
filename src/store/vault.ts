// Vault persistence + the worker's unlocked session. Ciphertext only in
// chrome.storage.local; plaintext/passphrase in memory only, auto-locked.
// Experimental and unaudited (see src/lumatrail/vault.ts).
//
// Sole-writer rule (.25 Phase 1A): the service worker owns the unlocked
// session and every vault mutation. Options/panel pages hold no vault
// session and no entries; they send VAULT_REQUEST messages to the worker
// (src/extension/vault-request.ts) carrying the generation their editor
// was opened under. Every mutation here is serialized on the data lock
// and generation-checked against the stored record immediately before
// persisting, so a stale editor/session — e.g. a second Settings tab
// left unlocked across a delete-everything — is rejected and locked
// instead of rewriting the old vault over the wipe or over a fresh vault.
import { VaultSession, scrubVaultValues, vaultGenerationOf } from '../lumatrail/vault';
import type { VaultRecord } from '../lumatrail/vault';
import { providerKeys, removeProviderKey } from './settings';
import { assertWipeEpoch, currentWipeEpoch, StaleOperationError, withDataLock } from './generation';

export const VAULT_STORAGE_KEY = 'lt.vault.v1';
export const providerKeyEntry = (providerId: string) => `provider:${providerId}:apiKey`;

/** The worker's session. Other contexts must not unlock or mutate through it. */
export const vaultSession = new VaultSession();

export async function readVaultRecord(): Promise<VaultRecord | null> {
  const got = await chrome.storage.local.get(VAULT_STORAGE_KEY);
  const record = got[VAULT_STORAGE_KEY] as VaultRecord | undefined;
  return record && record.v === 1 ? record : null;
}

async function writeRaw(record: VaultRecord): Promise<void> {
  await chrome.storage.local.set({ [VAULT_STORAGE_KEY]: record });
}

/**
 * External replace (sync pull / backup import): the incoming record is a
 * different vault state than any unlocked session holds, so the session
 * locks — a later put from stale in-memory entries must never overwrite
 * the pulled vault. Callers hold the data lock + epoch checks.
 */
export async function writeVaultRecord(record: VaultRecord): Promise<void> {
  vaultSession.lock();
  await writeRaw(record);
}

export interface VaultStatus {
  exists: boolean;
  unlocked: boolean;
  names: string[];
  /** Generation editors must echo back on mutations; null when no vault. */
  generation: string | null;
}

export async function vaultStatus(): Promise<VaultStatus> {
  const record = await readVaultRecord();
  if (!record) {
    if (vaultSession.unlocked) vaultSession.lock();
    return { exists: false, unlocked: false, names: [], generation: null };
  }
  const generation = vaultGenerationOf(record);
  if (vaultSession.unlocked && vaultSession.generation !== generation) vaultSession.lock();
  return {
    exists: true,
    unlocked: vaultSession.unlocked,
    names: vaultSession.unlocked ? vaultSession.names() : record.entryNames,
    generation,
  };
}

const staleVault = (detail: string) =>
  new StaleOperationError(
    `Vault ${detail} — this editor/session is stale and has been locked. Reopen the vault settings; nothing was written.`,
  );

/** The stored record must still be the vault this session unlocked. */
async function assertSessionCurrent(): Promise<VaultRecord> {
  const record = await readVaultRecord();
  if (!record) {
    vaultSession.lock();
    throw staleVault('was erased');
  }
  if (!vaultSession.unlocked || vaultSession.generation !== vaultGenerationOf(record)) {
    vaultSession.lock();
    throw staleVault('generation changed (erased and recreated, or replaced by sync)');
  }
  return record;
}

function assertEditorGeneration(expected: string | undefined): void {
  // Reject the stale editor without locking the (possibly fresh) shared
  // worker session: one stale tab must not lock everyone else out.
  if (expected !== undefined && expected !== vaultSession.generation)
    throw staleVault('generation changed (erased and recreated, or replaced by sync)');
}

/** Serialize a vault mutation; a wipe that lands first invalidates it. */
function vaultOp<T>(fn: () => Promise<T>): Promise<T> {
  const epoch = currentWipeEpoch();
  return withDataLock(async () => {
    assertWipeEpoch(epoch, 'Vault operation');
    return fn();
  });
}

/** Erase the vault entirely and lock the session. Stale editors cannot erase a fresh vault. */
export async function eraseVault(expectedGeneration?: string): Promise<void> {
  await vaultOp(async () => {
    const record = await readVaultRecord();
    if (expectedGeneration !== undefined && record && vaultGenerationOf(record) !== expectedGeneration)
      throw staleVault('generation changed (a fresh vault exists)');
    vaultSession.lock();
    await chrome.storage.local.remove(VAULT_STORAGE_KEY);
    if (await readVaultRecord()) throw new Error('Vault erase incomplete: the record is still stored.');
  });
}

export async function createVault(passphrase: string): Promise<VaultRecord> {
  return vaultOp(async () => {
    if (await readVaultRecord()) throw new Error('A vault already exists; erase it first');
    const record = await vaultSession.create(passphrase);
    try {
      // Re-check immediately before persisting: a vault created meanwhile
      // (another tab through the worker is serialized out, but a direct
      // storage write is not) must never be overwritten by this creation.
      if (await readVaultRecord()) throw new Error('A vault already exists; erase it first');
      await writeRaw(record);
      const stored = await readVaultRecord();
      if (!stored || vaultGenerationOf(stored) !== vaultGenerationOf(record))
        throw new Error('Vault creation incomplete: the stored record does not match.');
    } catch (error) {
      vaultSession.lock();
      throw error;
    }
    return record;
  });
}

export async function unlockVault(passphrase: string, expectedGeneration?: string): Promise<string[]> {
  return vaultOp(async () => {
    const record = await readVaultRecord();
    if (!record) throw new Error('No vault exists yet');
    if (expectedGeneration !== undefined && vaultGenerationOf(record) !== expectedGeneration)
      throw staleVault('generation changed (erased and recreated, or replaced by sync)');
    await vaultSession.unlock(record, passphrase); // wrong passphrase throws VaultUnlockError
    const now = await readVaultRecord();
    if (!now || vaultGenerationOf(now) !== vaultGenerationOf(record)) {
      vaultSession.lock();
      throw staleVault('was erased while unlocking');
    }
    return vaultSession.names();
  });
}
export function lockVault(): void {
  vaultSession.lock();
}

async function persistMutation(record: VaultRecord): Promise<void> {
  // Final check immediately before the write, inside the data lock.
  const current = await readVaultRecord();
  if (!current || vaultGenerationOf(current) !== vaultGenerationOf(record)) {
    vaultSession.lock();
    throw staleVault('was erased or its generation changed');
  }
  await writeRaw(record);
}

export async function vaultPut(name: string, value: string, expectedGeneration?: string): Promise<void> {
  await vaultOp(async () => {
    assertEditorGeneration(expectedGeneration);
    const existing = await assertSessionCurrent();
    await persistMutation(await vaultSession.put(name, value, existing.createdAt));
  });
}
export async function vaultRemove(name: string, expectedGeneration?: string): Promise<void> {
  await vaultOp(async () => {
    assertEditorGeneration(expectedGeneration);
    const existing = await assertSessionCurrent();
    await persistMutation(await vaultSession.remove(name, existing.createdAt));
  });
}

/**
 * Move a provider's API key from plain keys storage into the vault
 * (requires the unlocked worker session), then delete the plain copy.
 */
export async function moveProviderKeyToVault(providerId: string, expectedGeneration?: string): Promise<void> {
  await vaultOp(async () => {
    assertEditorGeneration(expectedGeneration);
    const existing = await assertSessionCurrent();
    const keys = await providerKeys();
    const key = keys[providerId];
    if (!key) throw new Error('No plain-stored key for this provider');
    await persistMutation(await vaultSession.put(providerKeyEntry(providerId), key, existing.createdAt));
    await removeProviderKey(providerId);
  });
}

/**
 * Resolve a provider API key: plain storage first (existing behaviour),
 * else the unlocked vault session. Returns 'locked' when the vault holds
 * the key but the session is locked, so callers can ask for unlock.
 */
export async function resolveProviderKey(providerId: string): Promise<{ key?: string; vaultLocked?: boolean }> {
  const keys = await providerKeys();
  if (keys[providerId]) return { key: keys[providerId] };
  const record = await readVaultRecord();
  if (!record?.entryNames.includes(providerKeyEntry(providerId))) {
    if (!record && vaultSession.unlocked) vaultSession.lock();
    return {};
  }
  if (!vaultSession.unlocked || vaultSession.generation !== vaultGenerationOf(record)) {
    if (vaultSession.unlocked) vaultSession.lock();
    return { vaultLocked: true };
  }
  return { key: vaultSession.get(providerKeyEntry(providerId)) };
}

/** Scrub unlocked vault values out of text bound for a model/export.
 *  Locked fails closed (.30.9): returning the text unchanged would
 *  export vault values verbatim. Callers with no vault record at all
 *  handle that case before calling. */
export function scrubForModel(text: string): string {
  if (!vaultSession.unlocked)
    throw new Error('Vault is locked — unlock it before exporting so values can be scrubbed.');
  const entries = vaultSession.entriesSnapshot();
  // Login passwords/usernames hide inside the encrypted `logins` JSON value;
  // scrub each one individually too, not just whole entry values.
  const expanded: Record<string, string> = { ...entries };
  try {
    const logins = JSON.parse(entries['logins'] ?? '[]') as { username?: string; password?: string }[];
    logins.forEach((l, i) => {
      if (l.password) expanded[`login-password-${i}`] = l.password;
      if (l.username) expanded[`login-username-${i}`] = l.username;
    });
  } catch {
    /* not JSON: whole-value scrub still applies */
  }
  return scrubVaultValues(text, expanded).text;
}

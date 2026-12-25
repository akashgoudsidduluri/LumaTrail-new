// Vault persistence + the worker's unlocked session. Ciphertext only in
// chrome.storage.local; plaintext/passphrase in memory only, auto-locked.
// Experimental and unaudited (see src/lumatrail/vault.ts).
import { VaultSession, scrubVaultValues } from '../lumatrail/vault';
import type { VaultRecord } from '../lumatrail/vault';
import { keysStorage } from './settings';

export const VAULT_STORAGE_KEY = 'lt.vault.v1';
export const providerKeyEntry = (providerId: string) => `provider:${providerId}:apiKey`;

/** One session per JS context (worker / options page each hold their own). */
export const vaultSession = new VaultSession();

export async function readVaultRecord(): Promise<VaultRecord | null> {
  const got = await chrome.storage.local.get(VAULT_STORAGE_KEY);
  const record = got[VAULT_STORAGE_KEY] as VaultRecord | undefined;
  return record && record.v === 1 ? record : null;
}
export async function writeVaultRecord(record: VaultRecord): Promise<void> {
  await chrome.storage.local.set({ [VAULT_STORAGE_KEY]: record });
}
/** Erase the vault entirely and lock this context's session. */
export async function eraseVault(): Promise<void> {
  vaultSession.lock();
  await chrome.storage.local.remove(VAULT_STORAGE_KEY);
}

export async function createVault(passphrase: string): Promise<VaultRecord> {
  if (await readVaultRecord()) throw new Error('A vault already exists; erase it first');
  const record = await vaultSession.create(passphrase);
  await writeVaultRecord(record);
  return record;
}
export async function unlockVault(passphrase: string): Promise<string[]> {
  const record = await readVaultRecord();
  if (!record) throw new Error('No vault exists yet');
  await vaultSession.unlock(record, passphrase); // wrong passphrase throws VaultUnlockError
  return vaultSession.names();
}
export function lockVault(): void {
  vaultSession.lock();
}

async function persistMutation(record: VaultRecord): Promise<void> {
  await writeVaultRecord(record);
}
export async function vaultPut(name: string, value: string): Promise<void> {
  const existing = await readVaultRecord();
  await persistMutation(await vaultSession.put(name, value, existing?.createdAt));
}
export async function vaultRemove(name: string): Promise<void> {
  const existing = await readVaultRecord();
  await persistMutation(await vaultSession.remove(name, existing?.createdAt));
}

/**
 * Move a provider's API key from plain keys storage into the vault
 * (requires unlocked session in this context), then delete the plain copy.
 */
export async function moveProviderKeyToVault(providerId: string): Promise<void> {
  const keys = await keysStorage.get();
  const key = keys[providerId];
  if (!key) throw new Error('No plain-stored key for this provider');
  await vaultPut(providerKeyEntry(providerId), key);
  await keysStorage.set(({ [providerId]: _moved, ...rest }) => rest);
}

/**
 * Resolve a provider API key: plain storage first (existing behaviour),
 * else the unlocked vault session. Returns 'locked' when the vault holds
 * the key but this context is locked, so callers can ask for unlock.
 */
export async function resolveProviderKey(providerId: string): Promise<{ key?: string; vaultLocked?: boolean }> {
  const keys = await keysStorage.get();
  if (keys[providerId]) return { key: keys[providerId] };
  const record = await readVaultRecord();
  if (!record?.entryNames.includes(providerKeyEntry(providerId))) return {};
  if (!vaultSession.unlocked) return { vaultLocked: true };
  return { key: vaultSession.get(providerKeyEntry(providerId)) };
}

/** Scrub unlocked vault values out of text bound for a model/export. Locked = nothing to scrub with. */
export function scrubForModel(text: string): string {
  if (!vaultSession.unlocked) return text;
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

// Vault login CRUD over the encrypted vault. All reads require the
// unlocked session in this context; locked = VaultLockedError, no metadata
// beyond the vault entry name "logins" ever reaches storage.
import {
  LOGINS_VAULT_ENTRY,
  maskedLogin,
  parseLogins,
  serializeLogins,
  validateLoginInput,
} from '../lumatrail/vault-logins';
import type { MaskedLogin, VaultLogin } from '../lumatrail/vault-logins';
import { vaultPut, vaultSession } from './vault';
import { newId } from './conversations';

export function listLogins(): VaultLogin[] {
  return parseLogins(vaultSession.get(LOGINS_VAULT_ENTRY)); // throws when locked
}
export function listMaskedLogins(): MaskedLogin[] {
  return listLogins().map(maskedLogin);
}

async function save(logins: VaultLogin[], generation?: string): Promise<void> {
  await vaultPut(LOGINS_VAULT_ENTRY, serializeLogins(logins), generation);
}

export async function addLogin(
  input: {
    origin: string;
    username: string;
    password: string;
    permission?: string;
  },
  generation?: string,
): Promise<MaskedLogin> {
  const checked = validateLoginInput(input);
  if (!checked.ok) throw new Error(checked.reason);
  const now = new Date().toISOString();
  const login: VaultLogin = { id: newId(), ...checked, createdAt: now, updatedAt: now };
  await save([...listLogins(), login], generation);
  return maskedLogin(login);
}

export async function updateLogin(
  id: string,
  patch: { origin?: string; username?: string; password?: string; permission?: string },
  generation?: string,
): Promise<MaskedLogin> {
  const logins = listLogins();
  const existing = logins.find(l => l.id === id);
  if (!existing) throw new Error('Login not found');
  const checked = validateLoginInput({
    origin: patch.origin ?? existing.origin,
    username: patch.username ?? existing.username,
    // Empty password field in the edit form means "keep the stored one".
    password: patch.password ? patch.password : existing.password,
    permission: patch.permission ?? existing.permission,
  });
  if (!checked.ok) throw new Error(checked.reason);
  const updated: VaultLogin = { ...existing, ...checked, updatedAt: new Date().toISOString() };
  await save(
    logins.map(l => (l.id === id ? updated : l)),
    generation,
  );
  return maskedLogin(updated);
}

export async function removeLogin(id: string, generation?: string): Promise<void> {
  await save(
    listLogins().filter(l => l.id !== id),
    generation,
  );
}

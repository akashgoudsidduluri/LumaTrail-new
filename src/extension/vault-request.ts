// Worker-side vault requests (.25 Phase 1A): the service worker is the
// sole owner of the unlocked vault session and the sole vault writer.
// Options/panel pages hold no session and no entries; every create /
// unlock / put / remove / erase / login mutation arrives here carrying
// the generation the editor was opened under, and stale generations are
// rejected by the store layer instead of persisting over a wipe or a
// fresh vault. Passphrases/values transit only inside this extension,
// never stored or logged; replies carry names/status only.
import { redactCredentials } from '@src/lumatrail/redaction';
import {
  createVault,
  eraseVault,
  lockVault,
  moveProviderKeyToVault,
  readVaultRecord,
  scrubForModel,
  unlockVault,
  vaultPut,
  vaultRemove,
  vaultStatus,
} from '@src/store/vault';
import { addLogin, listMaskedLogins, removeLogin, updateLogin } from '@src/store/vault-logins';
import { providerKeys, providersStorage } from '@src/store/settings';

export interface VaultRequestMessage {
  op?: string;
  passphrase?: string;
  name?: string;
  value?: string;
  generation?: string;
  id?: string;
  text?: string;
  login?: { origin: string; username: string; password: string; permission?: string };
}

function requireGeneration(message: VaultRequestMessage): string {
  if (typeof message.generation !== 'string' || !message.generation)
    throw new Error('Vault editor is out of date (no generation) — reopen the vault settings; nothing was written.');
  return message.generation;
}

export async function handleVaultRequest(message: VaultRequestMessage): Promise<Record<string, unknown>> {
  switch (message.op) {
    case 'status':
      return { ok: true, ...(await vaultStatus()) };
    case 'create': {
      if (typeof message.passphrase !== 'string' || message.passphrase.length < 8)
        throw new Error('Use at least 8 characters');
      await createVault(message.passphrase);
      return { ok: true, ...(await vaultStatus()) };
    }
    case 'unlock': {
      await unlockVault(message.passphrase ?? '', message.generation);
      return { ok: true, ...(await vaultStatus()) };
    }
    case 'lock':
      lockVault();
      return { ok: true, ...(await vaultStatus()) };
    case 'put': {
      const generation = requireGeneration(message);
      if (!message.name?.trim() || !message.value) throw new Error('Name and value required');
      if (message.name.length > 256 || message.value.length > 100_000) throw new Error('Entry name/value too long');
      await vaultPut(message.name.trim(), message.value, generation);
      return { ok: true, ...(await vaultStatus()) };
    }
    case 'remove': {
      const generation = requireGeneration(message);
      if (!message.name) throw new Error('Missing entry name');
      await vaultRemove(message.name, generation);
      return { ok: true, ...(await vaultStatus()) };
    }
    case 'erase': {
      const generation = requireGeneration(message);
      await eraseVault(generation);
      return { ok: true, ...(await vaultStatus()) };
    }
    case 'move-provider-keys': {
      const generation = requireGeneration(message);
      const [providers, keys] = await Promise.all([providersStorage.get(), providerKeys()]);
      const movable = providers.filter(p => keys[p.id]);
      if (!movable.length) throw new Error('No plain-stored provider keys to move');
      for (const p of movable) await moveProviderKeyToVault(p.id, generation);
      return { ok: true, moved: movable.length, ...(await vaultStatus()) };
    }
    case 'login-list':
      return { ok: true, logins: listMaskedLogins(), ...(await vaultStatus()) };
    case 'login-add': {
      const generation = requireGeneration(message);
      if (!message.login) throw new Error('Missing login');
      const login = await addLogin(message.login, generation);
      return { ok: true, login, ...(await vaultStatus()) };
    }
    case 'login-update': {
      const generation = requireGeneration(message);
      if (!message.id || !message.login) throw new Error('Missing login');
      const login = await updateLogin(message.id, message.login, generation);
      return { ok: true, login, ...(await vaultStatus()) };
    }
    case 'login-remove': {
      const generation = requireGeneration(message);
      if (!message.id) throw new Error('Missing login id');
      await removeLogin(message.id, generation);
      return { ok: true, ...(await vaultStatus()) };
    }
    case 'scrub': {
      // Redacted export: the worker scrubs unlocked vault values out of
      // text the options page built, so plaintext never leaves the worker.
      if (typeof message.text !== 'string' || message.text.length > 5_000_000)
        throw new Error('Export text missing or too large to scrub');
      // No vault record: nothing vault-held to scrub, but credential
      // patterns still come out. A locked vault fails closed (.30.9)
      // instead of exporting its values verbatim.
      if (!(await readVaultRecord())) return { ok: true, text: redactCredentials(message.text).text };
      try {
        return { ok: true, text: scrubForModel(message.text) };
      } catch (e) {
        // Distinct locked signal (.31 P1-05) so the options page can
        // tell locked from malformed/unavailable without string luck.
        if (e instanceof Error && /vault is locked/i.test(e.message))
          return { ok: false, code: 'vault-locked', error: e.message };
        throw e;
      }
    }
    default:
      throw new Error('unknown vault request');
  }
}

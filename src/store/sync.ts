// Sync category collect/apply. Per-category opt-in; history off by
// default. Plaintext exists only on this device, inside the envelope.
import type { SyncCategory } from '../lumatrail/sync';
import { listMemoryFacts, writeMemoryFacts } from './long-term-memory';
import { settingsStorage, mergeSettings } from './settings';
import { readVaultRecord, writeVaultRecord } from './vault';
import type { VaultRecord } from '../lumatrail/vault';

export interface SyncConfig {
  serverUrl: string;
  email: string;
  token: string;
  deviceId: string;
  googleClientId: string;
  categories: Record<SyncCategory, boolean>;
  versions: Partial<Record<SyncCategory, number>>;
}
export const SYNC_CONFIG_KEY = 'lt.sync.v1';
const DEFAULTS: SyncConfig = {
  serverUrl: '', email: '', token: '', deviceId: '', googleClientId: '',
  categories: { vault: true, memory: true, settings: true, history: false },
  versions: {},
};
export async function getSyncConfig(): Promise<SyncConfig> {
  const got = await chrome.storage.local.get(SYNC_CONFIG_KEY);
  const c = { ...DEFAULTS, ...((got[SYNC_CONFIG_KEY] as Partial<SyncConfig>) ?? {}) };
  if (!c.deviceId) {
    c.deviceId = crypto.randomUUID();
    await chrome.storage.local.set({ [SYNC_CONFIG_KEY]: c });
  }
  return c;
}
export async function setSyncConfig(patch: Partial<SyncConfig>): Promise<SyncConfig> {
  const next = { ...(await getSyncConfig()), ...patch };
  await chrome.storage.local.set({ [SYNC_CONFIG_KEY]: next });
  return next;
}

export async function collectCategory(category: SyncCategory): Promise<string> {
  switch (category) {
    case 'vault': {
      const record = await readVaultRecord();
      if (!record) throw new Error('No vault exists to sync');
      return JSON.stringify(record); // already ciphertext; envelope adds E2E layer
    }
    case 'memory':
      return JSON.stringify(await listMemoryFacts());
    case 'settings': {
      const s = await settingsStorage.get();
      const { profileName, customInstructions, theme, language } = s as unknown as Record<string, unknown>;
      return JSON.stringify({ profileName, customInstructions, theme, language });
    }
    case 'history': {
      const all = await chrome.storage.local.get(null);
      const picked: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(all)) if (k.startsWith('nb.conversation') || k === 'nb.conversations') picked[k] = v;
      return JSON.stringify(picked);
    }
  }
}

export async function applyCategory(category: SyncCategory, plaintext: string): Promise<void> {
  const data = JSON.parse(plaintext) as unknown;
  switch (category) {
    case 'vault':
      await writeVaultRecord(data as VaultRecord);
      return;
    case 'memory':
      await writeMemoryFacts(data as Parameters<typeof writeMemoryFacts>[0]);
      return;
    case 'settings': {
      const current = await settingsStorage.get();
      await settingsStorage.set(mergeSettings({ ...current, ...(data as object) }));
      return;
    }
    case 'history':
      await chrome.storage.local.set(data as Record<string, unknown>);
      return;
  }
}

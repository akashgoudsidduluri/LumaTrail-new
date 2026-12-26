// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
import type { StoredConnectorTokens } from '../lumatrail/connector-apis';
import { vaultPut, vaultRemove, vaultSession, readVaultRecord } from './vault';
export type ConnectorKey = 'gmail' | 'drive' | 'github';
const clientKey = (k: ConnectorKey) => `lt.connector.${k}.clientId`;
const entry = (k: ConnectorKey) => `connector:${k}:tokens`;
export async function getConnectorClientId(k: ConnectorKey): Promise<string> {
  const g = await chrome.storage.local.get(clientKey(k));
  return typeof g[clientKey(k)] === 'string' ? (g[clientKey(k)] as string) : '';
}
export async function setConnectorClientId(k: ConnectorKey, id: string) {
  if (id.trim()) await chrome.storage.local.set({ [clientKey(k)]: id.trim() });
  else await chrome.storage.local.remove(clientKey(k));
}
export async function connectorConnected(k: ConnectorKey) {
  const r = await readVaultRecord();
  return !!r?.entryNames.includes(entry(k));
}
/**
 * Stored token record, or null. Legacy records may lack the client/account
 * binding — callers must check `tokenBindingOk` before any use.
 */
export function readConnectorTokens(k: ConnectorKey): Partial<StoredConnectorTokens> | null {
  const raw = vaultSession.get(entry(k));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Partial<StoredConnectorTokens>;
  } catch {
    return null;
  }
}
export async function writeConnectorTokens(k: ConnectorKey, t: StoredConnectorTokens) {
  await vaultPut(entry(k), JSON.stringify(t));
}
/**
 * Removes the token record. Returns false when the vault is locked and
 * nothing was removed — a locked disconnect must never report success.
 */
export async function clearConnectorTokens(k: ConnectorKey): Promise<boolean> {
  if (!vaultSession.unlocked) return false;
  await vaultRemove(entry(k));
  return true;
}

/** Bound account id for a connector, or '' when unknown/vault locked (.30 P1). */
export function connectorAccountId(k: ConnectorKey): string {
  try {
    if (!vaultSession.unlocked) return '';
    const t = readConnectorTokens(k);
    return typeof t?.accountId === 'string' ? t.accountId : '';
  } catch {
    return '';
  }
}

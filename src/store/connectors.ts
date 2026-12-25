
import type { OAuthTokens } from '../lumatrail/connector-apis';
import { vaultPut, vaultRemove, vaultSession, readVaultRecord } from './vault';
export type ConnectorKey='gmail'|'drive'|'github';
const clientKey=(k:ConnectorKey)=>`lt.connector.${k}.clientId`;
const entry=(k:ConnectorKey)=>`connector:${k}:tokens`;
export async function getConnectorClientId(k:ConnectorKey):Promise<string>{const g=await chrome.storage.local.get(clientKey(k));return typeof g[clientKey(k)]==='string'?(g[clientKey(k)] as string):'';}
export async function setConnectorClientId(k:ConnectorKey,id:string){if(id.trim())await chrome.storage.local.set({[clientKey(k)]:id.trim()});else await chrome.storage.local.remove(clientKey(k));}
export async function connectorConnected(k:ConnectorKey){const r=await readVaultRecord();return !!r?.entryNames.includes(entry(k));}
export function readConnectorTokens(k:ConnectorKey):OAuthTokens|null{const raw=vaultSession.get(entry(k));if(!raw)return null;try{return JSON.parse(raw)}catch{return null}}
export async function writeConnectorTokens(k:ConnectorKey,t:OAuthTokens){await vaultPut(entry(k),JSON.stringify(t));}
export async function clearConnectorTokens(k:ConnectorKey){if(vaultSession.unlocked)await vaultRemove(entry(k));}

// Relay settings (Stage 6): URL + extension token in chrome.storage.local.
// Token is a bearer secret for the local relay only; never sent to a model.
export interface RelaySettings {
  enabled: boolean;
  url: string;
  token: string;
}
export const RELAY_KEY = 'lt.relay.v1';
export async function readRelaySettings(): Promise<RelaySettings> {
  const s = (await chrome.storage.local.get(RELAY_KEY))[RELAY_KEY] as Partial<RelaySettings> | undefined;
  return {
    enabled: !!s?.enabled,
    url: typeof s?.url === 'string' ? s.url : '',
    token: typeof s?.token === 'string' ? s.token : '',
  };
}
export async function writeRelaySettings(s: RelaySettings): Promise<void> {
  await chrome.storage.local.set({ [RELAY_KEY]: s });
}

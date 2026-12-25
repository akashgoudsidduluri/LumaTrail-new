// Relay settings: URL + extension token + explicit cloud consent in
// chrome.storage.local. Token is a bearer credential for the relay only;
// never sent to a model. Cloud consent is bound to one exact origin: a
// different cloud URL needs a fresh explicit consent in Settings.
export interface RelaySettings {
  enabled: boolean;
  url: string;
  token: string;
  /** Origin the user explicitly consented to as a cloud relay, or ''. */
  cloudConsentOrigin: string;
  /** When that consent was given (ms epoch), 0 when none. */
  cloudConsentAt: number;
}
export const RELAY_KEY = 'lt.relay.v1';
export async function readRelaySettings(): Promise<RelaySettings> {
  const s = (await chrome.storage.local.get(RELAY_KEY))[RELAY_KEY] as Partial<RelaySettings> | undefined;
  return {
    enabled: !!s?.enabled,
    url: typeof s?.url === 'string' ? s.url : '',
    token: typeof s?.token === 'string' ? s.token : '',
    cloudConsentOrigin: typeof s?.cloudConsentOrigin === 'string' ? s.cloudConsentOrigin : '',
    cloudConsentAt: typeof s?.cloudConsentAt === 'number' ? s.cloudConsentAt : 0,
  };
}
export async function writeRelaySettings(s: RelaySettings): Promise<void> {
  await chrome.storage.local.set({ [RELAY_KEY]: s });
}

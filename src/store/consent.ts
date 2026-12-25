// Remembered model-consent grants ("Allow", 30-day expiry, until revoked/changed/expired) in
// chrome.storage.local. Records hold no content, credentials or private
// data — provider/model/origin/endpoint/categories/expiry only. The
// worker validates every record strictly before trusting it
// (validateRememberedGrant); the settings page lists and revokes them.
import { createStorage } from './storage';

export const REMEMBERED_CONSENT_KEY = 'lt.rememberedConsent.v1';

/** Raw stored records; validation happens in the worker, never assumed. */
export const rememberedConsentStorage = createStorage<unknown[]>(REMEMBERED_CONSENT_KEY, [], { liveUpdate: true });

// Durable remembered-consent host: persists explicit remembered "Allow"
// grants in chrome.storage.local so later runs with the exact same
// provider/model/destination/categories/screenshot binding do not re-ask.
// Every record is strictly validated on read; expired or malformed records
// are pruned and never trusted. Revocation deletes the record, so the next
// run asks again before anything is released.
import { isConnectorCategory, rememberedGrantCovers, validateRememberedGrant } from '@src/lumatrail/provider-consent';
import type { ConsentProposal, ProviderGrant } from '@src/lumatrail/provider-consent';
import { REMEMBERED_CONSENT_KEY } from '@src/store/consent';
import { currentIdentityEpoch, currentWipeEpoch } from '@src/store/generation';

const MAX_GRANTS = 20;

export interface ConsentStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove?(key: string): Promise<void>;
}

export interface RememberedConsentStore {
  /** Valid remembered grants (malformed pruned; 30-day expiry). */
  list(now?: number): Promise<ProviderGrant[]>;
  /** The remembered grant covering this proposal, or null to ask again. */
  find(proposal: ConsentProposal, options?: { requirePresent?: boolean; now?: number }): Promise<ProviderGrant | null>;
  /** Persists a remembered grant, replacing any for the same binding. */
  save(grant: ProviderGrant): Promise<void>;
  /** Deletes grants matching this binding (explicit revoke). */
  revoke(binding: { providerId: string; model: string; endpoint: string }): Promise<void>;
  revokeAll(): Promise<void>;
}

const sameBinding = (a: ProviderGrant, b: { providerId: string; model: string; endpoint: string }) =>
  a.providerId === b.providerId && a.model === b.model && a.endpoint === b.endpoint;

export function createRememberedConsentStore(storage: ConsentStorage): RememberedConsentStore {
  let queue: Promise<unknown> = Promise.resolve();
  // Revocation barrier (.30.9): revoke/revokeAll bump this
  // synchronously at call time; a save that started before the
  // revocation (or before a wipe/identity change) must not land
  // after it and resurrect the grant.
  let revocationGeneration = 0;
  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn);
    queue = next.catch(() => undefined);
    return next;
  };

  const read = async (now: number): Promise<ProviderGrant[]> => {
    const stored = (await storage.get(REMEMBERED_CONSENT_KEY))[REMEMBERED_CONSENT_KEY];
    const raw = Array.isArray(stored) ? stored : [];
    const grants = raw.map(r => validateRememberedGrant(r, now)).filter((g): g is ProviderGrant => g !== null);
    if (grants.length !== raw.length) await write(grants);
    return grants;
  };
  const write = async (grants: ProviderGrant[]): Promise<void> => {
    await storage.set({
      [REMEMBERED_CONSENT_KEY]: grants.map(g => ({ ...g, dataClasses: [...g.dataClasses] })),
    });
  };

  return {
    list: (now = Date.now()) => run(() => read(now)),
    find: (proposal, options) =>
      run(async () => {
        const grants = await read(options?.now ?? Date.now());
        return grants.find(g => rememberedGrantCovers(g, proposal, options)) ?? null;
      }),
    save: grant => {
      const generation = revocationGeneration;
      const wipeEpoch = currentWipeEpoch();
      const identityEpoch = currentIdentityEpoch();
      const stale = () =>
        generation !== revocationGeneration ||
        wipeEpoch !== currentWipeEpoch() ||
        identityEpoch !== currentIdentityEpoch();
      return run(async () => {
        if (stale()) return;
        // Connector grants are run-only: never persist, and purge any
        // legacy record for this binding (.28 A2).
        if (!grant.remembered || grant.dataClasses.some(isConnectorCategory)) {
          const kept = (await read(Date.now())).filter(g => !sameBinding(g, grant));
          await write(kept);
          return;
        }
        const grants = (await read(Date.now())).filter(g => !sameBinding(g, grant));
        grants.push(grant);
        if (stale()) return;
        await write(grants.slice(-MAX_GRANTS));
        // The write itself crossed a wipe/revocation (blocked in
        // storage while erase cleared everything): roll it back.
        if (stale()) {
          if (storage.remove) await storage.remove(REMEMBERED_CONSENT_KEY);
          else await write([]);
        }
      });
    },
    revoke: binding => {
      revocationGeneration += 1;
      return run(async () => {
        const grants = await read(Date.now());
        await write(grants.filter(g => !sameBinding(g, binding)));
      });
    },
    revokeAll: () => {
      revocationGeneration += 1;
      return run(async () => {
        if (storage.remove) await storage.remove(REMEMBERED_CONSENT_KEY);
        else await write([]);
      });
    },
  };
}

let shared: RememberedConsentStore | null = null;
/** The extension-wide durable store (chrome.storage.local). */
export function rememberedConsentStore(): RememberedConsentStore {
  shared ??= createRememberedConsentStore({
    get: key => chrome.storage.local.get(key),
    set: items => chrome.storage.local.set(items),
    remove: key => chrome.storage.local.remove(key),
  });
  return shared;
}

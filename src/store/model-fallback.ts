// Fallback chain config + local usage ledger storage (build .18).
// chrome.storage.local only; never synced, never sent anywhere. The
// ledger holds counts and user-entered prices — no keys, no prompts.
import { recordUsage, validateFallbackConfig, validateUsageLedger } from '@src/lumatrail/model-fallback';
import type { FallbackConfig, UsageEvent, UsageRow } from '@src/lumatrail/model-fallback';

export const FALLBACK_CONFIG_KEY = 'lt.model-fallback.v1';
export const USAGE_LEDGER_KEY = 'lt.usage-ledger.v1';

export async function readFallbackConfig(): Promise<FallbackConfig> {
  const raw = (await chrome.storage.local.get(FALLBACK_CONFIG_KEY))[FALLBACK_CONFIG_KEY];
  return validateFallbackConfig(raw);
}

export async function writeFallbackConfig(config: FallbackConfig): Promise<FallbackConfig> {
  const clean = validateFallbackConfig(config);
  await chrome.storage.local.set({ [FALLBACK_CONFIG_KEY]: clean });
  return clean;
}

export async function readUsageLedger(): Promise<UsageRow[]> {
  const raw = (await chrome.storage.local.get(USAGE_LEDGER_KEY))[USAGE_LEDGER_KEY];
  return validateUsageLedger(raw);
}

let queue: Promise<unknown> = Promise.resolve();

/** Serialized append so concurrent turns cannot lose each other's rows. */
export function appendUsage(event: UsageEvent): Promise<void> {
  const next = queue.then(async () => {
    const rows = recordUsage(await readUsageLedger(), event);
    await chrome.storage.local.set({ [USAGE_LEDGER_KEY]: rows });
  });
  queue = next.catch(() => undefined);
  return next;
}

export async function clearUsageLedger(): Promise<void> {
  await chrome.storage.local.set({ [USAGE_LEDGER_KEY]: [] });
}

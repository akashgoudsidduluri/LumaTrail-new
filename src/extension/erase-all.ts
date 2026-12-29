// Delete everything (Settings → Data), worker side. The old implementation
// removed an allowlist of storage keys, so every feature added after the
// list was written (vault, sync config + token, relay token, connector
// client IDs, model-fallback config, usage ledger, remembered consent,
// outcome journal, notifications…) survived a "delete everything" —
// including a synthetic GitHub connection that still read as connected.
//
// Root-cause fix: clear the stores wholesale instead of enumerating keys.
// chrome.storage.local + session are cleared entirely (the analytics
// wrapper re-writes only the user's two privacy switches + a fresh
// install-week marker afterwards), every IndexedDB store is cleared, all
// alarms and desktop notifications are dropped, and in-memory caches that
// could rewrite deleted state (vault session, outcome journal, tab scope,
// panel journal, relay) are reset. A future feature's keys are deleted by
// construction, not by remembering to extend a list.
//
// Wipe barrier (.25 Phase 1B): the wipe epoch is bumped BEFORE anything
// is cleared, invalidating every pending watch/relay/connector/sync/
// vault operation; their late completions re-check the epoch before any
// persist/notify and abort instead of repopulating deleted state. The
// clear itself runs on the data lock, serialized against sync
// apply+cursor commits and vault mutations. Afterwards the
// postconditions are verified (local/session empty, IndexedDB empty,
// zero alarms/notifications) and any failure is reported as an honest
// partial failure instead of being swallowed.
//
// Scope honesty: this deletes data on THIS device/profile only. Copies on
// a sync server, at Google/GitHub, or in an exported backup are separate
// and are named as such in Settings; deleting the sync account is its own
// action there.
import { suppressLocalPrincipalMint } from '@src/store/principal';
import { db } from '@src/store/db';
import { vaultSession } from '@src/store/vault';
import { bumpWipeEpoch, withDataLock } from '@src/store/generation';
import { withNotificationsLock } from '@src/store/notifications';
import { outcomeStore } from './outcomes';

export interface EraseAllHooks {
  /** Panel journal windows (RunManager owns the Journal instance). */
  forgetJournals?: () => void;
  /** Relay client + tab scope live in modules that import RunManager; passed in to avoid cycles. */
  stopRelay?: () => void;
  clearScope?: () => Promise<void>;
}

export async function eraseAllLocalData(hooks: EraseAllHooks = {}): Promise<void> {
  // Barrier first: pending work captured the old epoch and must abort
  // before its next persist/notify, even if cancellation arrives late.
  bumpWipeEpoch();
  const failures: string[] = [];
  const attempt = async (label: string, fn: () => Promise<void> | void): Promise<void> => {
    try {
      await fn();
    } catch (error) {
      failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // Stop anything that could write state back while/after we clear.
  await attempt('stop relay', () => hooks.stopRelay?.());
  vaultSession.lock();
  // .30.11: suppress local-principal minting before the clear, so a
  // refresh in any context cannot recreate lt.localPrincipal.v1
  // mid-wipe and fail the verify as "delete incomplete".
  suppressLocalPrincipalMint();
  await attempt('forget journals', () => hooks.forgetJournals?.());

  // Lock order is data -> notifications everywhere (.27 P0): holding
  // the inbox lock across the clear + verify means a queued inbox
  // mutation from any context either commits before the clear (and is
  // wiped) or after it (epoch check inside its locked section rejects
  // pre-wipe work; mark-read/remove no-op on the empty inbox). Without
  // this, an add blocked behind the notifications lock committed after
  // a successful wipe and the deleted alert returned.
  await withDataLock(() =>
    withNotificationsLock(async () => {
      await attempt('clear IndexedDB', async () => {
        const database = await db();
        const stores = [...database.objectStoreNames];
        if (stores.length) {
          const tx = database.transaction(stores, 'readwrite');
          await Promise.all(stores.map(name => tx.objectStore(name).clear()));
          await tx.done;
        }
      });

      // Wholesale clear: vault ciphertext, sync/relay/connector configs and
      // tokens, fallback config, usage ledger, memory, watches, watch
      // notices, inbox, settings, keys, consent grants, outcome journal,
      // legacy keys — and anything a future build adds.
      await attempt('clear local storage', () => chrome.storage.local.clear());
      await attempt('clear session storage', async () => {
        if (chrome.storage.session) await chrome.storage.session.clear();
      });

      // In-memory state that persists on its next write must not resurrect
      // deleted records (outcome journal) or mappings (tab scope).
      await attempt('reset outcome journal', async () => {
        await outcomeStore().reset();
        await chrome.storage.local.remove('lt.outcomeJournal.v1');
      });
      await attempt('clear tab scope', async () => {
        await hooks.clearScope?.();
      });

      // Alarms (watches, watchdog) and visible notifications go too.
      await attempt('clear alarms', async () => {
        const alarms = (await chrome.alarms?.getAll()) ?? [];
        for (const alarm of [...alarms]) await chrome.alarms.clear(alarm.name);
      });
      await attempt('clear notifications', async () => {
        const notifications = (await chrome.notifications?.getAll()) ?? {};
        for (const id of Object.keys(notifications)) await chrome.notifications.clear(id);
      });

      // Verify the actual postconditions before claiming success. The six
      // .23 survivors (vault, sync, relay, usage ledger, model fallback,
      // connector client IDs) are a subset of "local storage is empty";
      // recipes/notices/inbox likewise. Analytics/settings choices are
      // re-written by the caller afterwards, outside this check.
      await attempt('verify local storage empty', async () => {
        const remaining = Object.keys(await chrome.storage.local.get(null));
        if (remaining.length) throw new Error(`keys remain: ${remaining.slice(0, 8).join(', ')}`);
      });
      await attempt('verify session storage empty', async () => {
        if (!chrome.storage.session) return;
        const remaining = Object.keys(await chrome.storage.session.get(null));
        if (remaining.length) throw new Error(`keys remain: ${remaining.slice(0, 8).join(', ')}`);
      });
      await attempt('verify IndexedDB empty', async () => {
        const database = await db();
        for (const name of [...database.objectStoreNames]) {
          const count = await database.count(name as never);
          if (count) throw new Error(`${name} still holds ${count} record(s)`);
        }
      });
      await attempt('verify alarms cleared', async () => {
        const alarms = (await chrome.alarms?.getAll()) ?? [];
        if (alarms.length) throw new Error(`alarms remain: ${alarms.map(a => a.name).join(', ')}`);
      });
      await attempt('verify notifications cleared', async () => {
        const notifications = (await chrome.notifications?.getAll()) ?? {};
        const ids = Object.keys(notifications);
        if (ids.length) throw new Error(`notifications remain: ${ids.join(', ')}`);
      });
      if (vaultSession.unlocked) failures.push('vault session still unlocked');
    }),
  );

  if (failures.length)
    throw new Error(
      `Delete everything incomplete (partial failure): ${failures.join('; ')}. ` +
        'Some data may remain on this device — try again, and do not rely on the deletion having completed.',
    );
}

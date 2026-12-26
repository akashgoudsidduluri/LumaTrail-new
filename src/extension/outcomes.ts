// Durable OutcomeJournal host: persists a minimal pending record in
// chrome.storage.local BEFORE a consequential dispatch, so a worker death
// after the effect cannot cause a replay. Records hold no target text,
// content, secrets or private data — category/action/origin/digest only.
import type { OutcomePort } from '@src/browser-control';
import { currentWipeEpoch, wipeEpochCurrent } from '@src/store/generation';
import { OutcomeJournal } from '@src/lumatrail/outcome';
import type { ReceiptStatus, WriteRecord } from '@src/lumatrail/outcome';

export const OUTCOME_JOURNAL_KEY = 'lt.outcomeJournal.v1';
const MAX_RECORDS = 200;
/** Random per worker module load: proves a real restart when it changes. */
export const WORKER_BOOT_ID = Math.random().toString(36).slice(2, 10);

export interface OutcomeStorage {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface OutcomeStore {
  port: OutcomePort;
  list(): Promise<WriteRecord[]>;
  reconcile(writeId: string, receipt: ReceiptStatus): Promise<'verified' | 'failed' | 'still-uncertain'>;
  markUncertain(writeId: string): Promise<void>;
  /** Delete-everything: forget in-memory records so a later persist cannot rewrite them. */
  reset(): Promise<void>;
}

export function createOutcomeStore(storage: OutcomeStorage): OutcomeStore {
  let journal: OutcomeJournal | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const load = async (): Promise<OutcomeJournal> => {
    if (journal) return journal;
    const stored = (await storage.get(OUTCOME_JOURNAL_KEY))[OUTCOME_JOURNAL_KEY];
    const records = Array.isArray(stored) ? (stored as WriteRecord[]) : [];
    // A record left pending/dispatched/reacted/expected by a previous worker
    // has a lost acknowledgement by definition: uncertain, never replayed.
    const restored = records.map(r =>
      r.status === 'verified' || r.status === 'failed' || r.status === 'uncertain'
        ? r
        : { ...r, status: 'uncertain' as const, uncertainAt: r.uncertainAt ?? Date.now() },
    );
    journal = OutcomeJournal.restore(restored);
    return journal;
  };

  const persist = async (j: OutcomeJournal): Promise<void> => {
    let records = j.snapshot();
    if (records.length > MAX_RECORDS) {
      const settled = records.filter(r => r.status === 'verified' || r.status === 'failed');
      const drop = new Set(settled.slice(0, records.length - MAX_RECORDS).map(r => r.writeId));
      records = records.filter(r => !drop.has(r.writeId));
    }
    await storage.set({ [OUTCOME_JOURNAL_KEY]: records });
  };

  const run = <T>(fn: (j: OutcomeJournal) => Promise<T> | T): Promise<T> => {
    const epoch = currentWipeEpoch();
    const next = queue.then(async () => {
      const j = await load();
      const result = await fn(j);
      // A journal write queued before delete-everything must not
      // resurrect the outcome journal after the wipe (.25 B).
      if (wipeEpochCurrent(epoch)) await persist(j);
      return result;
    });
    queue = next.catch(() => undefined);
    return next;
  };

  const port: OutcomePort = {
    begin(input) {
      return run(j => {
        const result = j.prepare({ ...input, consequential: true });
        return { writeId: result.record.writeId, duplicate: !result.ok };
      });
    },
    finish(writeId, outcome) {
      return run(j => {
        if (!j.get(writeId)) return;
        if (outcome === 'reacted') j.markReacted(writeId);
        else if (outcome === 'expected') j.markExpected(writeId);
        else if (outcome === 'failed') j.markFailed(writeId);
        else j.markUncertain(writeId);
      });
    },
  };

  return {
    port,
    list: async () => {
      const j = await load();
      return j.snapshot();
    },
    reconcile: (writeId, receipt) => run(j => j.reconcile(writeId, receipt)),
    markUncertain: writeId =>
      run(j => {
        if (j.get(writeId)) j.markUncertain(writeId);
      }),
    reset() {
      const next = queue.then(async () => {
        journal = OutcomeJournal.restore([]);
        await storage.set({ [OUTCOME_JOURNAL_KEY]: [] });
      });
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

let shared: OutcomeStore | null = null;
/** The extension-wide durable store (chrome.storage.local). */
export function outcomeStore(): OutcomeStore {
  shared ??= createOutcomeStore({
    get: key => chrome.storage.local.get(key),
    set: items => chrome.storage.local.set(items),
  });
  return shared;
}

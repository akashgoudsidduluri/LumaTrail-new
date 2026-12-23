/**
 * Outcome journal (Specification §3.7, Acceptance B7/P6).
 *
 * Input dispatched, page reacted and expected state reached are recorded
 * separately — a click or a changed page alone rarely proves completion.
 * When an acknowledgement is lost the write is marked uncertain and is never
 * replayed automatically; it is reconciled through an independent receipt or
 * status read. A duplicate dispatch under the same idempotency key is refused.
 */

export type WriteStatus = 'dispatched' | 'reacted' | 'expected' | 'verified' | 'failed' | 'uncertain';

export type ReceiptStatus = 'delivered' | 'not-delivered' | 'unknown';

export type ReconcileResult = 'verified' | 'failed' | 'still-uncertain';

export interface WriteRecord {
  writeId: string;
  idempotencyKey: string;
  /** Consequential writes (submit/send/delete/pay…) are never replayed. */
  consequential: boolean;
  status: WriteStatus;
  dispatchedAt: number;
  reactedAt?: number;
  expectedAt?: number;
  uncertainAt?: number;
  reconciledAt?: number;
  receiptStatus?: ReceiptStatus;
}

export interface DispatchOptions {
  idempotencyKey: string;
  consequential?: boolean;
  writeId?: string;
}

export type DispatchResult =
  | { ok: true; duplicate: false; record: WriteRecord }
  | { ok: false; duplicate: true; reason: 'duplicate-dispatch'; record: WriteRecord };

export class OutcomeJournal {
  private readonly now: () => number;
  private readonly byId = new Map<string, WriteRecord>();
  private readonly byIdempotencyKey = new Map<string, WriteRecord>();
  private sequence = 0;

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  /**
   * Record a dispatch before/with sending it. The same idempotency key can
   * only ever dispatch once — a second attempt returns the existing record
   * and must not produce another effect.
   */
  dispatch(options: DispatchOptions): DispatchResult {
    const existing = this.byIdempotencyKey.get(options.idempotencyKey);
    if (existing) return { ok: false, duplicate: true, reason: 'duplicate-dispatch', record: existing };
    this.sequence += 1;
    const record: WriteRecord = {
      writeId: options.writeId ?? `write-${this.sequence}`,
      idempotencyKey: options.idempotencyKey,
      consequential: options.consequential ?? true,
      status: 'dispatched',
      dispatchedAt: this.now(),
    };
    this.byId.set(record.writeId, record);
    this.byIdempotencyKey.set(record.idempotencyKey, record);
    return { ok: true, duplicate: false, record };
  }

  /** The page visibly reacted (weaker than the expected state being reached). */
  markReacted(writeId: string): WriteRecord {
    const record = this.mustGet(writeId);
    if (record.status === 'dispatched') {
      record.status = 'reacted';
      record.reactedAt = this.now();
    }
    return record;
  }

  /** The expected postcondition was observed; still short of a receipt. */
  markExpected(writeId: string): WriteRecord {
    const record = this.mustGet(writeId);
    if (record.status === 'dispatched' || record.status === 'reacted') {
      record.status = 'expected';
      record.expectedAt = this.now();
    }
    return record;
  }

  /**
   * The acknowledgement was lost (timeout, worker restart, dropped channel).
   * The write may or may not have landed: mark uncertain, never replay.
   * A write already verified/failed keeps its settled status.
   */
  markUncertain(writeId: string): WriteRecord {
    const record = this.mustGet(writeId);
    if (record.status !== 'verified' && record.status !== 'failed') {
      record.status = 'uncertain';
      record.uncertainAt = this.now();
    }
    return record;
  }

  /**
   * Replay is allowed only for a non-consequential write known to have
   * failed. Uncertain writes and consequential writes can never be replayed;
   * an unknown writeId fails closed.
   */
  canReplay(writeId: string): boolean {
    const record = this.byId.get(writeId);
    if (!record) return false;
    if (record.consequential) return false;
    return record.status === 'failed';
  }

  /**
   * Reconcile an uncertain write against an independent receipt/status read.
   * 'unknown' keeps it uncertain — stop and surface it, do not guess.
   */
  reconcile(writeId: string, receiptStatus: ReceiptStatus): ReconcileResult {
    const record = this.mustGet(writeId);
    if (record.status === 'verified') return 'verified';
    if (record.status === 'failed') return 'failed';
    record.receiptStatus = receiptStatus;
    record.reconciledAt = this.now();
    if (receiptStatus === 'delivered') {
      record.status = 'verified';
      return 'verified';
    }
    if (receiptStatus === 'not-delivered') {
      record.status = 'failed';
      return 'failed';
    }
    record.status = 'uncertain';
    return 'still-uncertain';
  }

  get(writeId: string): WriteRecord | undefined {
    return this.byId.get(writeId);
  }

  list(): readonly WriteRecord[] {
    return [...this.byId.values()];
  }

  /** Writes still needing reconciliation before any further consequential step. */
  uncertain(): readonly WriteRecord[] {
    return this.list().filter(r => r.status === 'uncertain');
  }

  private mustGet(writeId: string): WriteRecord {
    const record = this.byId.get(writeId);
    if (!record) throw new Error(`Unknown writeId: ${writeId}`);
    return record;
  }
}

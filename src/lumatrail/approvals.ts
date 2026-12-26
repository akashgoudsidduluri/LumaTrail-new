/**
 * One-use approval ledger (Specification §2–§3, Acceptance B6/P6).
 *
 * An approval is bound to the exact action, target reference, content digest,
 * recipient, expiry and nonce. It can be consumed exactly once; a changed
 * target/digest/recipient, expiry, denial, or a Stop/steer invalidation makes
 * consumption fail closed. A material change also burns the token, so it
 * cannot be retried against the original binding afterwards.
 *
 * Pure module: clock and nonce source are injectable for tests.
 */

/** SHA-256 hex digest of content, via Web Crypto. Async by design. */
export async function digestContent(content: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('crypto.subtle is unavailable; cannot digest approval content');
  const bytes = new TextEncoder().encode(content);
  const hash = await subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export interface ApprovalBinding {
  action: string;
  targetRef: string;
  contentDigest: string;
  recipient?: string;
}

export interface ApprovalToken extends ApprovalBinding {
  id: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
}

export interface IssueApprovalOptions extends ApprovalBinding {
  /** Absolute expiry, milliseconds since epoch (same clock as the ledger). */
  expiresAt: number;
}

export type ConsumeFailureReason =
  'unknown-token' | 'already-consumed' | 'denied' | 'invalidated' | 'expired' | 'binding-mismatch';

export type ConsumeResult =
  { ok: true; token: ApprovalToken } | { ok: false; reason: ConsumeFailureReason; field?: keyof ApprovalBinding };

export interface ApprovalDecision {
  tokenId: string;
  action: string;
  targetRef: string;
  recipient?: string;
  decision: 'approved-consumed' | 'denied' | 'invalidated' | 'expired' | 'binding-mismatch';
  /** A denial (and every non-consumption) has zero effect by construction. */
  effect: 'one-approved-action' | 'none';
  at: number;
  detail?: string;
}

type TokenState = 'issued' | 'consumed' | 'denied' | 'invalidated' | 'expired' | 'burned';

interface LedgerEntry {
  token: ApprovalToken;
  state: TokenState;
}

export interface ApprovalLedgerOptions {
  now?: () => number;
  nonce?: () => string;
}

let fallbackCounter = 0;

function defaultNonce(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  fallbackCounter += 1;
  return `nonce-${Date.now()}-${fallbackCounter}-${Math.floor(Math.random() * 1e9)}`;
}

const BINDING_FIELDS: (keyof ApprovalBinding)[] = ['action', 'targetRef', 'contentDigest', 'recipient'];

export class ApprovalLedger {
  private readonly now: () => number;
  private readonly nonce: () => string;
  private readonly entries = new Map<string, LedgerEntry>();
  private readonly journal: ApprovalDecision[] = [];
  private sequence = 0;

  constructor(options: ApprovalLedgerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.nonce = options.nonce ?? defaultNonce;
  }

  issue(options: IssueApprovalOptions): ApprovalToken {
    const issuedAt = this.now();
    if (!Number.isFinite(options.expiresAt) || options.expiresAt <= issuedAt) {
      throw new RangeError('expiresAt must be in the future');
    }
    this.sequence += 1;
    const nonce = this.nonce();
    const token: ApprovalToken = Object.freeze({
      // Globally unique (.25 D): the token id is the outcome journal's
      // idempotency key, persisted across sessions/worker restarts. A
      // per-ledger sequence (approval-1, approval-2…) collided with the
      // previous session's journal and refused legitimate new writes
      // as duplicates.
      id: `approval-${this.sequence}-${nonce}`,
      nonce,
      action: options.action,
      targetRef: options.targetRef,
      contentDigest: options.contentDigest,
      ...(options.recipient !== undefined ? { recipient: options.recipient } : {}),
      issuedAt,
      expiresAt: options.expiresAt,
    });
    this.entries.set(token.id, { token, state: 'issued' });
    return token;
  }

  /**
   * Consume a token for exactly the presented binding. Succeeds once; reuse,
   * expiry, denial, invalidation and any binding change all fail. A binding
   * mismatch burns the token (approval expires on material change, §1).
   */
  consume(token: ApprovalToken, presented: ApprovalBinding): ConsumeResult {
    const entry = this.entries.get(token.id);
    if (!entry || entry.token.nonce !== token.nonce) return { ok: false, reason: 'unknown-token' };
    if (entry.state === 'consumed') return { ok: false, reason: 'already-consumed' };
    if (entry.state === 'denied') return { ok: false, reason: 'denied' };
    if (entry.state === 'invalidated' || entry.state === 'burned') return { ok: false, reason: 'invalidated' };
    if (entry.state === 'expired' || this.now() >= entry.token.expiresAt) {
      entry.state = 'expired';
      this.record(entry.token, 'expired', 'none');
      return { ok: false, reason: 'expired' };
    }
    for (const field of BINDING_FIELDS) {
      if (entry.token[field] !== presented[field]) {
        entry.state = 'burned';
        this.record(entry.token, 'binding-mismatch', 'none', field);
        return { ok: false, reason: 'binding-mismatch', field };
      }
    }
    entry.state = 'consumed';
    this.record(entry.token, 'approved-consumed', 'one-approved-action');
    return { ok: true, token: entry.token };
  }

  /**
   * Record a denial. The decision carries effect 'none': nothing was, or may
   * be, dispatched on the back of this token.
   */
  deny(token: ApprovalToken): { ok: true; decision: ApprovalDecision } | { ok: false; reason: ConsumeFailureReason } {
    const entry = this.entries.get(token.id);
    if (!entry || entry.token.nonce !== token.nonce) return { ok: false, reason: 'unknown-token' };
    if (entry.state === 'consumed') return { ok: false, reason: 'already-consumed' };
    if (entry.state === 'denied') {
      const prior = [...this.journal].reverse().find(d => d.tokenId === token.id && d.decision === 'denied');
      if (prior) return { ok: true, decision: prior };
    }
    entry.state = 'denied';
    const decision = this.record(entry.token, 'denied', 'none');
    return { ok: true, decision };
  }

  /** Invalidate one unused token (timeout, cancellation): zero effects, never consumable. */
  invalidate(token: ApprovalToken, detail = 'cancelled'): boolean {
    const entry = this.entries.get(token.id);
    if (!entry || entry.token.nonce !== token.nonce || entry.state !== 'issued') return false;
    entry.state = 'invalidated';
    this.record(entry.token, 'invalidated', 'none', detail);
    return true;
  }

  /**
   * Stop / steer: invalidate every unused grant so no pending proposal can be
   * dispatched afterwards (§3.8). Returns how many tokens were invalidated.
   */
  invalidateAll(detail = 'stop-or-steer'): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.state === 'issued') {
        entry.state = 'invalidated';
        this.record(entry.token, 'invalidated', 'none', detail);
        count += 1;
      }
    }
    return count;
  }

  /** Minimal authorization journal: no content, only its digest binding. */
  decisions(): readonly ApprovalDecision[] {
    return [...this.journal];
  }

  private record(
    token: ApprovalToken,
    decision: ApprovalDecision['decision'],
    effect: ApprovalDecision['effect'],
    detail?: string,
  ): ApprovalDecision {
    const entry: ApprovalDecision = {
      tokenId: token.id,
      action: token.action,
      targetRef: token.targetRef,
      ...(token.recipient !== undefined ? { recipient: token.recipient } : {}),
      decision,
      effect,
      at: this.now(),
      ...(detail !== undefined ? { detail } : {}),
    };
    this.journal.push(entry);
    return entry;
  }
}

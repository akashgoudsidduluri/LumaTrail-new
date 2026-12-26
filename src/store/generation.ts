// Generation barrier (.25 Phase 1): every long-running worker operation
// (watch check, relay dispatch, connector refresh, sync push/pull, vault
// mutation, sign-in) captures the epoch(s) it started under and re-checks
// them before every persist/notify. Delete-everything bumps the wipe
// epoch before clearing anything, and an account switch / logout / server
// change bumps the identity epoch, so a late completion — even one whose
// cancellation arrived too late — is rejected instead of resurrecting
// wiped data or writing under the wrong account.
//
// The epochs live in worker memory only: pending work dies with the
// worker, and after a restart the vault is locked and recipes/cursors are
// whatever survived on disk, so there is no stale operation left to bind.

let wipeEpoch = 0;
let identityEpoch = 0;

export class StaleOperationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaleOperationError';
  }
}

export const currentWipeEpoch = (): number => wipeEpoch;
export const currentIdentityEpoch = (): number => identityEpoch;

/** Delete-everything: invalidate all pending work before clearing. */
export function bumpWipeEpoch(): number {
  wipeEpoch += 1;
  identityEpoch += 1;
  return wipeEpoch;
}

/** Account switch / logout / server change / revocation. */
export function bumpIdentityEpoch(): number {
  identityEpoch += 1;
  return identityEpoch;
}

export function assertWipeEpoch(epoch: number, what = 'operation'): void {
  if (epoch !== wipeEpoch)
    throw new StaleOperationError(`${what} was invalidated by delete-everything — aborted; nothing was written.`);
}

export function assertIdentityEpoch(epoch: number, what = 'Sync operation'): void {
  if (epoch !== identityEpoch)
    throw new StaleOperationError(
      `${what}: the sync account changed during the operation — aborted; nothing further was sent or applied. Retry under the current account.`,
    );
}

export const wipeEpochCurrent = (epoch: number): boolean => epoch === wipeEpoch;
export const identityEpochCurrent = (epoch: number): boolean => epoch === identityEpoch;

// One commit lock for the short final sections that must be atomic with
// respect to a wipe or an identity change: vault mutation persist, sync
// apply + cursor commit, identity persist, and the erase clear itself.
// Long work (fetch, encrypt, decrypt) happens outside the lock; the epoch
// is re-checked inside it, so a queued commit that started before a wipe
// or switch aborts instead of interleaving with the clear/switch.
// Not re-entrant: callers must not nest withDataLock.
let lockChain: Promise<unknown> = Promise.resolve();
export function withDataLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = lockChain.then(fn, fn);
  lockChain = run.catch(() => undefined);
  return run;
}

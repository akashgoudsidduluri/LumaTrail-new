/**
 * Protected storage / long-term memory — MOCK / later phase, DISABLED BY
 * DEFAULT (Specification §6, Acceptance P2). There is no device-protected
 * vault and no long-term memory in this build; chrome.storage / IndexedDB
 * are disclosed as not a vault. This gate exists so any future caller is
 * refused loudly instead of silently writing secrets or memories to plain
 * storage. Simulated evidence only: it stores nothing, ever.
 */

/** Experimental vault exists (vault.ts); still unaudited, opt-in only. */
export const PROTECTED_STORAGE_ENABLED = false; // legacy mock gate stays off
export const EXPERIMENTAL_VAULT_ENABLED = true;
export const LONG_TERM_MEMORY_ENABLED = false;

export class ProtectedStorageDisabledError extends Error {
  constructor() {
    super('Protected storage is disabled (mock/later phase); nothing was stored');
    this.name = 'ProtectedStorageDisabledError';
  }
}

export class MockProtectedStorage {
  readonly enabled: boolean;

  /** Disabled unless explicitly constructed enabled (tests/simulation only). */
  constructor(options: { enabled?: boolean } = {}) {
    this.enabled = options.enabled ?? PROTECTED_STORAGE_ENABLED;
  }

  put(_key: string, _value: string): void {
    if (!this.enabled) throw new ProtectedStorageDisabledError();
    // Even the simulated store keeps nothing: there is no vault to put it in.
    throw new ProtectedStorageDisabledError();
  }

  get(_key: string): string | null {
    if (!this.enabled) throw new ProtectedStorageDisabledError();
    return null;
  }

  /** Derived-index / workspace deletion has nothing to delete while disabled. */
  deleteWorkspace(_workspaceId: string): number {
    if (!this.enabled) throw new ProtectedStorageDisabledError();
    return 0;
  }
}

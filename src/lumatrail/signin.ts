/**
 * Sign-in takeover facts (Specification §5, Acceptance P3).
 *
 * The trusted origin card is built only from the tab's real URL as the
 * extension read it — never from page text or model text. Only an HTTPS
 * origin counts as verified; an HTTP origin (including a localhost fixture,
 * which is a simulation) is shown as not verified so a secret is never
 * solicited on the strength of it. Accounts are shown masked, and while a
 * takeover is open observation is suspended: the agent makes no model call
 * and takes no snapshot until the user gives the tab back or cancels.
 */

export interface TrustedOrigin {
  /** Scheme + host + non-default port, credentials/path/query stripped. */
  origin: string;
  scheme: string;
  host: string;
  /** True only for HTTPS. HTTP, even on localhost, is not verified. */
  verified: boolean;
  /** True for loopback hosts: a local fixture, i.e. a simulation. */
  loopback: boolean;
}

export function trustedOrigin(address: string): TrustedOrigin | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (!url.hostname || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  const host = url.hostname.toLowerCase();
  return {
    origin: url.origin,
    scheme: url.protocol.slice(0, -1),
    host: url.port ? `${host}:${url.port}` : host,
    verified: url.protocol === 'https:',
    loopback: host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]',
  };
}

/** `akash@example.com` -> `a***@example.com`; anything unrecognised is fully masked. */
export function maskAccount(account: string): string {
  const trimmed = account.trim();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return '***';
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1).toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return '***';
  return `${local[0]}***@${domain}`;
}

export type TakeoverState = 'idle' | 'suspended' | 'resumed' | 'cancelled';

export class ObservationSuspendedError extends Error {
  constructor() {
    super('Observation is suspended while the user holds the tab for sign-in');
    this.name = 'ObservationSuspendedError';
  }
}

/**
 * One sign-in takeover. It records no secret and no account value: only the
 * verified origin facts and, when a caller supplies one, the masked account.
 * `assertObservationAllowed` is the gate a loop checks before any snapshot
 * or model call; it refuses for the whole suspended window.
 */
export class SignInTakeover {
  readonly origin: TrustedOrigin;
  readonly maskedAccount: string | null;
  #state: TakeoverState = 'idle';

  constructor(address: string, options: { account?: string } = {}) {
    const origin = trustedOrigin(address);
    if (!origin) throw new Error(`No trusted origin can be shown for: ${address}`);
    this.origin = origin;
    this.maskedAccount = options.account ? maskAccount(options.account) : null;
  }

  get state(): TakeoverState {
    return this.#state;
  }

  get observationSuspended(): boolean {
    return this.#state === 'suspended';
  }

  /** The user takes the tab. Observation and model calls stop here. */
  begin(): void {
    if (this.#state !== 'idle') throw new Error(`Takeover cannot begin from state ${this.#state}`);
    this.#state = 'suspended';
  }

  /** The user pressed Done: observation may resume, with a fresh snapshot. */
  resume(): void {
    if (this.#state !== 'suspended') throw new Error(`Takeover cannot resume from state ${this.#state}`);
    this.#state = 'resumed';
  }

  /** The user cancelled: the step is not retried another way. */
  cancel(): void {
    if (this.#state !== 'suspended') throw new Error(`Takeover cannot cancel from state ${this.#state}`);
    this.#state = 'cancelled';
  }

  assertObservationAllowed(): void {
    if (this.observationSuspended) throw new ObservationSuspendedError();
  }

  /** What a card may show. Contains no secret and no unmasked account. */
  cardFacts(): { origin: string; verified: boolean; loopback: boolean; maskedAccount: string | null } {
    return {
      origin: this.origin.origin,
      verified: this.origin.verified,
      loopback: this.origin.loopback,
      maskedAccount: this.maskedAccount,
    };
  }
}

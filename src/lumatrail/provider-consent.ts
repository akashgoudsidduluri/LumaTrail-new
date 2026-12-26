/**
 * Explicit model consent, enforced on the actual request (Next-Step §C2;
 * Specification §4, Acceptance P1/B3/B11).
 *
 * No data is released to a model until the user has decided on a proposal
 * that names the provider, the model, the resolved destination, the data
 * categories, the screenshot choice, the run duration and the revoke
 * control. The grant that decision creates is bound to provider, model,
 * endpoint configuration, categories and expiry; every actual request —
 * first call, retry, compaction summary, final synthesis, restored run —
 * is checked against it before dispatch, and anything outside it is
 * blocked and offered as a fresh choice. Nothing is ever sent "to test"
 * whether it is allowed, and a chosen provider is never silently
 * substituted.
 *
 * Least privilege by default: goal/messages/observations/tool-errors are
 * the minimum a run needs. Earlier conversation history (including the
 * plain text of earlier messages in this conversation), attachments,
 * screenshots and the user's profile name are explicit opt-ins, unchecked
 * until the user checks them — history alone is enough for the agent to
 * remember earlier messages; screenshots/attachments are never needed
 * for memory and are never bundled with it. Screenshots are off by
 * default for every provider, local ones included.
 *
 * A provider label does not establish locality. The destination is
 * resolved from the actual configured address (custom Ollama / LM Studio
 * addresses included): a loopback address is described as the first hop
 * only, because a local server may itself forward the request onward.
 */

export type DataClass =
  | 'goal'
  | 'messages'
  | 'prior-history'
  | 'observations'
  | 'tool-errors'
  | 'attachments'
  | 'screenshots'
  | 'profile'
  | 'memory'
  | 'calendar'
  | 'gmail'
  | 'drive'
  | 'github';

/** The minimum categories a run cannot work without; shown locked on the card. */
export const REQUIRED_CATEGORIES: readonly DataClass[] = ['goal', 'messages', 'observations', 'tool-errors'];

/** Categories that need an explicit opt-in on the consent card, off by default. */
/** Connector categories: run-only consent, never remembered (.28 A2). */
export const CONNECTOR_CATEGORIES: readonly DataClass[] = ['calendar', 'gmail', 'drive', 'github'];
export const isConnectorCategory = (c: string): boolean => CONNECTOR_CATEGORIES.includes(c as DataClass);

export const OPTIONAL_CATEGORIES: readonly DataClass[] = [
  'prior-history',
  'attachments',
  'screenshots',
  'profile',
  'memory',
  'calendar',
  'gmail',
  'drive',
  'github',
];

/** Default grant lifetime: one run, at most thirty minutes. */
export const CONSENT_DURATION_MS = 30 * 60_000;

/**
 * Compromise (Akash, 2026-12-25): a remembered grant ("Allow" on the
 * card) remains — the card appears only on first use of a
 * destination/model, on scope widening, on a binding change, after
 * revocation, or at expiry — BUT it now has a finite 30-day expiry,
 * labelled with its expiry date and a revoke control. Expiry re-asks
 * once. A per-run grant ("Allow once") keeps its thirty-minute expiry.
 * Legacy no-expiry records (`expiresAt: 0`) are migrated to 30 days
 * from their decision time, never kept indefinite.
 */
export const NO_EXPIRY = 0;
export const REMEMBERED_CONSENT_MS = 30 * 24 * 60 * 60_000;

export interface Destination {
  /** Origin only, e.g. "https://api.example.com" — never credentials/path/query. */
  origin: string;
  host: string;
  /** The address is on this machine (localhost, 127.0.0.0/8, ::1). First hop only. */
  loopback: boolean;
  locality: 'loopback' | 'remote';
}

export interface ProviderGrant {
  providerId: string;
  model: string;
  /** Origin only — never credentials, path or query. */
  origin: string;
  /** Endpoint configuration fingerprint: kind + origin + normalized path. */
  endpoint: string;
  dataClasses: readonly DataClass[];
  /** Remote screenshots are disabled by default (§4); explicit opt-in only. */
  screenshotsAllowed: boolean;
  decidedAt: number;
  expiresAt: number;
  /** True only for an explicit remembered "Allow" decision (30-day expiry). */
  remembered?: boolean;
}

export interface CreateProviderGrantOptions {
  providerId: string;
  model?: string;
  kind?: string;
  baseUrl: string;
  dataClasses: readonly DataClass[];
  screenshotsAllowed?: boolean;
  decidedAt?: number;
  expiresAt: number;
  remembered?: boolean;
}

export interface ProviderRequest {
  providerId: string;
  model?: string;
  kind?: string;
  baseUrl: string;
  dataClasses: readonly DataClass[];
  screenshots?: boolean;
}

export type ConsentChangeReason =
  | 'no-grant'
  | 'denied'
  | 'revoked'
  | 'provider-changed'
  | 'model-changed'
  | 'origin-changed'
  | 'endpoint-changed'
  | 'data-scope-widened'
  | 'screenshots-not-granted'
  | 'grant-expired';

export class SilentFallbackError extends Error {
  constructor(chosenProviderId: string, actualProviderId: string) {
    super(`Silent provider substitution refused: chose "${chosenProviderId}", would send to "${actualProviderId}"`);
    this.name = 'SilentFallbackError';
  }
}

export class ConsentRequiredError extends Error {
  readonly reasons: ConsentChangeReason[];
  constructor(reasons: ConsentChangeReason[]) {
    super(`New provider consent required: ${reasons.join(', ')}`);
    this.name = 'ConsentRequiredError';
    this.reasons = reasons;
  }
}

/**
 * The recipient origin to show the user and bind consent to. Strips any
 * embedded credentials, path, query and fragment. Throws on an invalid URL
 * or a non-http(s) scheme — fail closed rather than guess a recipient.
 */
export function recipientOrigin(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new TypeError(`Invalid provider base URL: ${JSON.stringify(baseUrl)}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError(`Unsupported provider URL scheme: ${url.protocol}`);
  }
  if (!url.hostname) throw new TypeError('Provider base URL has no host');
  return url.origin;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  // 127.0.0.0/8 is loopback. 0.0.0.0 is unspecified, not loopback: a request
  // to it is not described as staying on this machine.
  return !!v4 && Number(v4[1]) === 127 && v4.slice(1).every(o => Number(o) <= 255);
}

/**
 * The actual destination of a configured endpoint, resolved from its
 * address — never from the provider's label or kind. A custom Ollama or
 * LM Studio address on another machine is remote; a loopback address is
 * the first hop only, since that server may forward onward.
 */
export function resolveDestination(baseUrl: string): Destination {
  const origin = recipientOrigin(baseUrl);
  const host = new URL(baseUrl).hostname;
  const loopback = isLoopbackHost(host);
  return { origin, host, loopback, locality: loopback ? 'loopback' : 'remote' };
}

/**
 * The endpoint configuration consent binds to: provider kind, origin and
 * normalized path (no credentials, query or fragment). Changing the path
 * of a custom endpoint is a different endpoint configuration and needs a
 * fresh decision, even on the same origin.
 */
export function endpointFingerprint(kind: string, baseUrl: string): string {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  return `${kind} ${url.origin}${path}`;
}

export function createProviderGrant(options: CreateProviderGrantOptions): ProviderGrant {
  return Object.freeze({
    providerId: options.providerId,
    model: options.model ?? '',
    origin: recipientOrigin(options.baseUrl),
    endpoint: endpointFingerprint(options.kind ?? '', options.baseUrl),
    dataClasses: Object.freeze([...options.dataClasses]),
    screenshotsAllowed: options.screenshotsAllowed ?? false,
    decidedAt: options.decidedAt ?? 0,
    expiresAt: options.expiresAt,
    remembered: options.remembered ?? false,
  });
}

/** Every reason a request falls outside an existing grant (empty = covered). */
export function consentChangeReasons(
  grant: ProviderGrant | null | undefined,
  request: ProviderRequest,
  now: number = Date.now(),
): ConsentChangeReason[] {
  if (!grant) return ['no-grant'];
  const reasons: ConsentChangeReason[] = [];
  if (grant.providerId !== request.providerId) reasons.push('provider-changed');
  if (request.model !== undefined && grant.model && grant.model !== request.model) reasons.push('model-changed');
  // A malformed request URL throws here rather than silently matching.
  if (recipientOrigin(request.baseUrl) !== grant.origin) reasons.push('origin-changed');
  else if (request.kind !== undefined && endpointFingerprint(request.kind, request.baseUrl) !== grant.endpoint) {
    reasons.push('endpoint-changed');
  }
  const granted = new Set(grant.dataClasses);
  if (request.dataClasses.some(c => c !== 'screenshots' && !granted.has(c))) {
    reasons.push('data-scope-widened');
  }
  const wantsScreenshots = request.screenshots === true || request.dataClasses.includes('screenshots');
  if (wantsScreenshots && !grant.screenshotsAllowed) reasons.push('screenshots-not-granted');
  if (grant.expiresAt === NO_EXPIRY || now >= grant.expiresAt) reasons.push('grant-expired');
  return reasons;
}

/** True when the request needs fresh user consent before anything is sent. */
export function needsNewConsent(
  grant: ProviderGrant | null | undefined,
  request: ProviderRequest,
  now: number = Date.now(),
): boolean {
  return consentChangeReasons(grant, request, now).length > 0;
}

/** Throwing form of needsNewConsent, for the dispatch boundary. */
export function assertConsentCovers(
  grant: ProviderGrant | null | undefined,
  request: ProviderRequest,
  now: number = Date.now(),
): void {
  const reasons = consentChangeReasons(grant, request, now);
  if (reasons.length > 0) throw new ConsentRequiredError(reasons);
}

/**
 * No silent fallback: if the provider that would actually receive the turn is
 * not the one the user chose, refuse. Removing a provider must never redirect
 * a conversation to another endpoint (B3).
 */
export function assertNoSilentFallback(chosenProviderId: string, actualProviderId: string): void {
  if (chosenProviderId !== actualProviderId) throw new SilentFallbackError(chosenProviderId, actualProviderId);
}

// --- The user decision -------------------------------------------------------

/** What the consent card shows, before any data is released. */
export interface ConsentProposal {
  providerId: string;
  /** The provider's display name as configured; a label, not a locality claim. */
  providerName: string;
  kind: string;
  model: string;
  /** The configured base URL the destination was resolved from. */
  baseUrl: string;
  destination: Destination;
  /** Categories the run needs and cannot work without. */
  required: readonly DataClass[];
  /** Opt-in categories present or possible in this run, off unless checked. */
  optional: readonly DataClass[];
  /** Optional categories actually present in the conversation right now. */
  present: readonly DataClass[];
  durationMs: number;
  /** Why a fresh decision is being asked (empty for a run's first decision). */
  reasons: readonly ConsentChangeReason[];
}

export interface BuildProposalOptions {
  providerId: string;
  providerName: string;
  kind: string;
  model: string;
  baseUrl: string;
  /** Optional categories present in the payload/conversation (prior history, attachments). */
  present?: readonly DataClass[];
  /** Screenshots can be offered (vision model); still off unless checked. */
  screenshotsOffered?: boolean;
  durationMs?: number;
  reasons?: readonly ConsentChangeReason[];
}

export function buildConsentProposal(options: BuildProposalOptions): ConsentProposal {
  const present = OPTIONAL_CATEGORIES.filter(c => (options.present ?? []).includes(c));
  const optional = OPTIONAL_CATEGORIES.filter(
    c =>
      (c !== 'screenshots' || options.screenshotsOffered === true || present.includes('screenshots')) &&
      // The profile name / approved memory facts are only offered when present.
      (c !== 'profile' || present.includes('profile')) &&
      (c !== 'memory' || present.includes('memory')) &&
      // Connectors are offered only when actually connected/present:
      // a disconnected or unknown connector can never be granted.
      (!isConnectorCategory(c) || present.includes(c)),
  );
  return Object.freeze({
    providerId: options.providerId,
    providerName: options.providerName,
    kind: options.kind,
    model: options.model,
    baseUrl: options.baseUrl,
    destination: resolveDestination(options.baseUrl),
    required: REQUIRED_CATEGORIES,
    optional: Object.freeze(optional),
    present: Object.freeze(present),
    durationMs: options.durationMs ?? CONSENT_DURATION_MS,
    reasons: Object.freeze([...(options.reasons ?? [])]),
  });
}

/** The user's answer to a proposal. Denial is a decision too, and is recorded. */
export type ConsentDecision =
  | {
      outcome: 'allow';
      categories: readonly DataClass[];
      screenshots: boolean;
      /** Remember this exact scope for 30 days (labelled expiry + revoke), not this run only. */
      remember?: boolean;
    }
  | { outcome: 'deny' };

export type ConsentState = 'undecided' | 'approved' | 'denied' | 'revoked';

/**
 * One run's consent gate. Starts undecided — nothing may be sent. The
 * user's decision on a proposal creates the bound grant (or records the
 * denial); revocation and expiry close the gate again. A per-run grant is
 * never restored from storage into an approved state: after a worker
 * restart a restored run asks again, unless the user explicitly chose a
 * remembered grant whose exact binding still matches (`adopt`).
 * `serialize` is an audit record, not a key.
 */
export class ConsentGate {
  #state: ConsentState = 'undecided';
  #grant: ProviderGrant | null = null;
  #decidedAt: number | null = null;

  get state(): ConsentState {
    return this.#state;
  }
  get grant(): ProviderGrant | null {
    return this.#grant;
  }
  get decidedAt(): number | null {
    return this.#decidedAt;
  }

  /**
   * Records the user's decision on exactly this proposal. Approved
   * categories are intersected with what was proposed (required + the
   * optional boxes offered); screenshots only when offered and checked.
   * Returns the grant, or null on denial.
   */
  decide(proposal: ConsentProposal, decision: ConsentDecision, now: number = Date.now()): ProviderGrant | null {
    this.#decidedAt = now;
    if (decision.outcome === 'deny') {
      this.#state = 'denied';
      this.#grant = null;
      return null;
    }
    const offered = new Set<DataClass>([...proposal.required, ...proposal.optional]);
    const categories = [...new Set(decision.categories)].filter(c => offered.has(c) && c !== 'screenshots');
    for (const c of proposal.required) if (!categories.includes(c)) categories.push(c);
    const screenshotsAllowed = decision.screenshots === true && proposal.optional.includes('screenshots');
    // Connector access is run-only in the worker, whatever the view asked.
    const remember = decision.remember === true && !categories.some(isConnectorCategory);
    this.#grant = createProviderGrant({
      providerId: proposal.providerId,
      model: proposal.model,
      kind: proposal.kind,
      baseUrl: proposal.baseUrl,
      dataClasses: categories,
      screenshotsAllowed,
      decidedAt: now,
      expiresAt: remember ? now + REMEMBERED_CONSENT_MS : now + Math.min(proposal.durationMs, CONSENT_DURATION_MS),
      remembered: remember,
    });
    this.#state = 'approved';
    return this.#grant;
  }

  /**
   * Seeds the gate from a remembered grant the user approved earlier for
   * exactly this binding. An expired or malformed grant is refused and
   * the gate stays undecided, so the card is shown before any release.
   */
  adopt(grant: ProviderGrant, now: number = Date.now()): boolean {
    if (!grant.remembered || grant.dataClasses.some(isConnectorCategory)) return false;
    if (grant.expiresAt === NO_EXPIRY || now >= grant.expiresAt) return false;
    this.#grant = grant;
    this.#decidedAt = grant.decidedAt;
    this.#state = 'approved';
    return true;
  }

  /**
   * Seeds the gate from a grant the user explicitly decided for this one
   * conversation (the "Enable history for this conversation" card), held
   * in worker memory only. It must still be unexpired; binding and scope
   * are checked by the caller against the proposal, exactly as for a
   * remembered grant. Never restored from storage.
   */
  adoptScoped(grant: ProviderGrant, now: number = Date.now()): boolean {
    if (grant.expiresAt === NO_EXPIRY || now >= grant.expiresAt) return false;
    this.#grant = grant;
    this.#decidedAt = grant.decidedAt;
    this.#state = 'approved';
    return true;
  }

  /** The user takes the grant back; every later request is blocked. */
  revoke(): void {
    if (this.#state === 'approved') this.#state = 'revoked';
    this.#grant = null;
  }

  /** Reasons this exact request may not be sent (empty = covered by the grant). */
  check(request: ProviderRequest, now: number = Date.now()): ConsentChangeReason[] {
    if (this.#state === 'denied') return ['denied'];
    if (this.#state === 'revoked') return ['revoked'];
    if (this.#state !== 'approved' || !this.#grant) return ['no-grant'];
    return consentChangeReasons(this.#grant, request, now);
  }

  /** Throwing form, for the dispatch boundary. Nothing is sent when this throws. */
  assert(request: ProviderRequest, now: number = Date.now()): void {
    const reasons = this.check(request, now);
    if (reasons.length > 0) throw new ConsentRequiredError(reasons);
  }

  /** Audit record of the decision (no content, no credentials). */
  serialize(): Record<string, unknown> {
    return {
      state: this.#state,
      decidedAt: this.#decidedAt,
      ...(this.#grant
        ? {
            providerId: this.#grant.providerId,
            model: this.#grant.model,
            origin: this.#grant.origin,
            endpoint: this.#grant.endpoint,
            dataClasses: [...this.#grant.dataClasses],
            screenshotsAllowed: this.#grant.screenshotsAllowed,
            expiresAt: this.#grant.expiresAt,
            remembered: this.#grant.remembered ?? false,
          }
        : {}),
    };
  }
}

// Categories a grant may ever name: required + the card's opt-ins
// (Stage 4 adds 'memory': user-approved long-term facts, only when the
// card's memory box was checked). 'screenshots' is never a grant category
// (it is the separate screenshotsAllowed flag).
const GRANTABLE_DATA_CLASSES: readonly DataClass[] = [
  ...REQUIRED_CATEGORIES,
  'prior-history',
  'attachments',
  'profile',
  'memory',
];

/**
 * Strictly validates a remembered grant read back from durable storage.
 * Anything malformed or inconsistent is dropped
 * (null) — storage is never trusted into an approval it cannot prove.
 */
export function validateRememberedGrant(raw: unknown, now: number = Date.now()): ProviderGrant | null {
  if (!raw || typeof raw !== 'object') return null;
  const g = raw as Record<string, unknown>;
  if (g.remembered !== true) return null;
  if (typeof g.providerId !== 'string' || !g.providerId) return null;
  if (typeof g.model !== 'string' || !g.model) return null;
  if (typeof g.origin !== 'string' || typeof g.endpoint !== 'string') return null;
  if (typeof g.screenshotsAllowed !== 'boolean') return null;
  if (typeof g.decidedAt !== 'number' || typeof g.expiresAt !== 'number') return null;
  if (!Number.isFinite(g.decidedAt) || !Number.isFinite(g.expiresAt)) return null;
  if (g.decidedAt > now) return null;
  // Finite expiry: a legacy no-expiry record (0) migrates to 30 days from
  // its decision time; if that is already past, it is dropped and the
  // card re-asks once. An already-expired record is dropped.
  const expiresAt = g.expiresAt === NO_EXPIRY ? g.decidedAt + REMEMBERED_CONSENT_MS : g.expiresAt;
  if (expiresAt <= now) return null;
  // A remembered grant may never outlive the 30-day cap from its decision.
  if (expiresAt > g.decidedAt + REMEMBERED_CONSENT_MS) return null;
  if (!Array.isArray(g.dataClasses) || !g.dataClasses.length) return null;
  const categories = g.dataClasses.filter(
    (c): c is DataClass => typeof c === 'string' && GRANTABLE_DATA_CLASSES.includes(c as DataClass),
  );
  if (categories.length !== g.dataClasses.length) return null;
  if (!REQUIRED_CATEGORIES.every(c => categories.includes(c))) return null;
  try {
    if (recipientOrigin(g.origin) !== g.origin) return null;
  } catch {
    return null;
  }
  // Endpoint fingerprint is "<kind> <origin><path>": the origin it names
  // must be the grant origin, or the record was tampered with.
  const space = g.endpoint.indexOf(' ');
  if (space <= 0) return null;
  const endpointUrl = g.endpoint.slice(space + 1);
  try {
    if (recipientOrigin(endpointUrl) !== g.origin) return null;
  } catch {
    return null;
  }
  return Object.freeze({
    providerId: g.providerId,
    model: g.model,
    origin: g.origin,
    endpoint: g.endpoint,
    dataClasses: Object.freeze([...new Set(categories)]),
    screenshotsAllowed: g.screenshotsAllowed,
    decidedAt: g.decidedAt,
    expiresAt,
    remembered: true,
  });
}

/**
 * Whether a remembered grant may cover a new run's proposal without a
 * fresh card. Provider, model, destination and endpoint must match
 * exactly. Optional categories the grant
 * does not name stay excluded from the payload (never widened), except
 * attachments present in this run — those were explicitly attached, so
 * silently dropping them would mislead; they ask again. A profile name
 * newly present (set after the grant was remembered) is likewise a scope
 * change: silently sending it would widen the grant, and silently
 * dropping it would mislead, so it asks again too. Callers that
 * must send a present category (compaction needs prior history) pass
 * `requirePresent` so any uncovered present category asks again.
 */
export function rememberedGrantCovers(
  grant: ProviderGrant,
  proposal: ConsentProposal,
  options: { requirePresent?: boolean; now?: number } = {},
): boolean {
  const now = options.now ?? Date.now();
  const reasons = consentChangeReasons(
    grant,
    {
      providerId: proposal.providerId,
      model: proposal.model,
      kind: proposal.kind,
      baseUrl: proposal.baseUrl,
      dataClasses: [...proposal.required],
      screenshots: false,
    },
    now,
  );
  if (reasons.length > 0) return false;
  const uncovered = proposal.present.filter(c =>
    c === 'screenshots' ? !grant.screenshotsAllowed : !grant.dataClasses.includes(c),
  );
  if (options.requirePresent) return uncovered.length === 0;
  return !uncovered.includes('attachments') && !uncovered.includes('profile') && !uncovered.includes('memory');
}

/**
 * The dispatch boundary: check the final request against the gate, and only
 * then send. A blocked request never reaches `send` — data is not sent to
 * test whether it would have been allowed.
 */
export async function dispatchWithConsent<T>(
  gate: ConsentGate,
  request: ProviderRequest,
  send: () => Promise<T>,
  now: number = Date.now(),
): Promise<T> {
  gate.assert(request, now);
  return send();
}

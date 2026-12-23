/**
 * Provider consent (Specification §4, Acceptance P1/B3/B11).
 *
 * Remote processing is off until approved for the exact processor, origin and
 * content classes. The recipient shown to the user is the origin only — no
 * credentials, path or query. A changed endpoint/origin, widened data scope,
 * newly requested screenshots, or an expired grant all need new consent, and
 * a chosen provider can never be silently substituted.
 */

export type DataClass = 'goal' | 'messages' | 'observations' | 'attachments' | 'screenshots' | 'memory' | 'tool-errors';

export interface ProviderGrant {
  providerId: string;
  /** Origin only, e.g. "https://api.example.com" — never credentials/path/query. */
  origin: string;
  dataClasses: readonly DataClass[];
  /** Remote screenshots are disabled by default (§4). */
  screenshotsAllowed: boolean;
  expiresAt: number;
}

export interface CreateProviderGrantOptions {
  providerId: string;
  baseUrl: string;
  dataClasses: readonly DataClass[];
  screenshotsAllowed?: boolean;
  expiresAt: number;
}

export interface ProviderRequest {
  providerId: string;
  baseUrl: string;
  dataClasses: readonly DataClass[];
  screenshots?: boolean;
}

export type ConsentChangeReason =
  | 'no-grant'
  | 'provider-changed'
  | 'origin-changed'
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

export function createProviderGrant(options: CreateProviderGrantOptions): ProviderGrant {
  return Object.freeze({
    providerId: options.providerId,
    origin: recipientOrigin(options.baseUrl),
    dataClasses: Object.freeze([...options.dataClasses]),
    screenshotsAllowed: options.screenshotsAllowed ?? false,
    expiresAt: options.expiresAt,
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
  // A malformed request URL throws here rather than silently matching.
  if (recipientOrigin(request.baseUrl) !== grant.origin) reasons.push('origin-changed');
  const granted = new Set(grant.dataClasses);
  if (request.dataClasses.some(c => c !== 'screenshots' && !granted.has(c))) {
    reasons.push('data-scope-widened');
  }
  const wantsScreenshots = request.screenshots === true || request.dataClasses.includes('screenshots');
  if (wantsScreenshots && !grant.screenshotsAllowed) reasons.push('screenshots-not-granted');
  if (now >= grant.expiresAt) reasons.push('grant-expired');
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

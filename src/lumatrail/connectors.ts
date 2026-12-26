/**
 * Connector framework (Stage 4): registry + per-connector consent scope.
 *
 * Honest states only. A connector is `disabled-roadmap` until a real OAuth
 * client is configured AND its implementation ships; there is no fake
 * "connected" state, no token storage, and no fallback channel. Calendar
 * is availability-only by design (calendar.ts): its scope can never widen
 * into create/update/delete or send. Gmail/Drive are roadmap entries with
 * least-privilege scopes documented, not implemented.
 *
 * Consent is per connector: a grant names exactly one connector, its exact
 * scopes and an expiry. A model-consent grant never covers a connector,
 * and a connector grant never covers another connector or wider scopes.
 */
import { CALENDAR_SCOPES } from './calendar';

export type ConnectorId = 'calendar' | 'gmail' | 'drive' | 'github';
export type ConnectorState = 'disabled-roadmap' | 'disabled-no-oauth-client' | 'available';

export interface ConnectorDescriptor {
  id: ConnectorId;
  name: string;
  /** What it would do, in plain words. */
  purpose: string;
  /** Least-privilege scopes it may ever request. Exact match required. */
  scopes: readonly string[];
  /** Capabilities it deliberately does not have. */
  never: readonly string[];
  state: ConnectorState;
  /** Why it cannot be used right now (shown in Settings). */
  disabledReason: string;
}

export const CONNECTOR_REGISTRY: readonly ConnectorDescriptor[] = [
  {
    id: 'calendar',
    name: 'Calendar (availability only)',
    purpose: 'Check whether you are free in a time window. Busy/free only — no event titles, attendees or notes.',
    scopes: CALENDAR_SCOPES,
    never: ['create/update/delete events', 'read event details', 'send invitations or email'],
    state: 'available',
    disabledReason:
      'Bring your own Google OAuth client ID (free, no secret, PKCE). Unconfigured until you add one in Settings; tokens stay vault-encrypted.',
  },
  {
    id: 'gmail',
    name: 'Gmail',
    purpose:
      "Mail search returning subject/from/date/snippet only (format=metadata; bodies are never fetched). Google requires the gmail.readonly scope for search, which at Google's layer can read mail — that is the permission you grant; LumaTrail only requests metadata. Under its own consent.",
    scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    never: ['send mail', 'delete or modify mail', 'fetch message bodies', 'read mail in the background'],
    state: 'available',
    disabledReason: 'Bring your own Google OAuth client ID (free, PKCE); tokens vault-encrypted.',
  },
  {
    id: 'drive',
    name: 'Google Drive',
    purpose: 'Search file metadata and read a selected file, under its own consent.',
    scopes: [
      'https://www.googleapis.com/auth/drive.metadata.readonly',
      'https://www.googleapis.com/auth/drive.readonly',
    ],
    never: ['modify or delete files', 'share files', 'read files without drive consent box'],
    state: 'available',
    disabledReason: 'Bring your own Google OAuth client ID (free, PKCE); tokens vault-encrypted.',
  },
  {
    id: 'github',
    name: 'GitHub (read-only)',
    purpose: 'Repository metadata and README, via device-flow sign-in.',
    scopes: ['read:user'],
    never: ['push, merge or modify repositories', 'read private repos beyond token access'],
    state: 'available',
    disabledReason:
      'Bring your own GitHub OAuth client ID with Device Flow enabled (free, no secret); token vault-encrypted.',
  },
];

export function connectorById(id: string): ConnectorDescriptor | null {
  return CONNECTOR_REGISTRY.find(c => c.id === id) ?? null;
}

/**
 * Calendar becomes connectable only when an OAuth client id is configured
 * in the build. Even then this framework only *describes* consent; the
 * OAuth flow itself is a later phase, so state stays disabled here.
 */
export function connectorState(descriptor: ConnectorDescriptor, oauthClientConfigured: boolean): ConnectorState {
  return oauthClientConfigured ? 'available' : 'disabled-no-oauth-client';
}

export interface ConnectorGrant {
  connectorId: ConnectorId;
  scopes: readonly string[];
  /**
   * The exact OAuth client and account the user consented to. Required
   * for gmail/drive/github: a grant made under one client/account never
   * covers tokens minted under another. (Calendar keeps its own
   * availability-only flow and legacy grant shape.)
   */
  clientId?: string;
  accountId?: string;
  decidedAt: number;
  expiresAt: number;
}

/** The client/account a connector request would actually use. */
export interface ConnectorBinding {
  clientId: string;
  accountId: string;
}

export const CONNECTOR_GRANT_MAX_MS = 30 * 24 * 60 * 60_000;

/**
 * Whether a grant covers a connector request: exact connector, exact scope
 * set (no widening, no subset substitution), unexpired, connector not in a
 * roadmap state — and for gmail/drive/github, the grant's client/account
 * binding must be present and exactly the binding the request would use.
 * An unbound grant, or one bound to another client/account, is refused.
 * Anything else is refused — never rerouted.
 */
export function connectorGrantCovers(
  grant: ConnectorGrant | null,
  connectorId: ConnectorId,
  scopes: readonly string[],
  now: number = Date.now(),
  binding?: ConnectorBinding,
): boolean {
  if (!grant) return false;
  const descriptor = connectorById(connectorId);
  if (!descriptor || descriptor.state === 'disabled-roadmap') return false;
  if (grant.connectorId !== connectorId) return false;
  if (grant.expiresAt <= now || grant.expiresAt > grant.decidedAt + CONNECTOR_GRANT_MAX_MS) return false;
  const exact = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && [...new Set(a)].length === a.length && a.every(s => b.includes(s));
  if (!exact(grant.scopes, descriptor.scopes) || !exact(scopes, descriptor.scopes)) return false;
  if (connectorId !== 'calendar') {
    if (!grant.clientId || !grant.accountId || !binding?.clientId || !binding?.accountId) return false;
    if (grant.clientId !== binding.clientId || grant.accountId !== binding.accountId) return false;
  }
  return true;
}

/**
 * Consent-card account identity (.30 P1): the display label for a bound
 * connector account (`gmail:a@b` -> `a@b`, `github:123` -> `GitHub
 * account #123`), or '' when unknown. A grant captured against one
 * account must never dispatch under another: unknown-at-consent or
 * changed-since-consent both refuse.
 */
export function connectorAccountDisplay(accountId: string | undefined | null): string {
  if (!accountId) return '';
  const [kind, ...rest] = accountId.split(':');
  const id = rest.join(':');
  if (!id) return '';
  return kind === 'github' ? `GitHub account #${id}` : id;
}

export function connectorAccountMatches(
  captured: string | undefined | null,
  current: string | undefined | null,
): boolean {
  return !!captured && !!current && captured === current;
}

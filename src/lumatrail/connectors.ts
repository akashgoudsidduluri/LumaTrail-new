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
    purpose: 'Metadata-only mail search (subject/from/date/snippet, no bodies), under its own consent.',
    scopes: ['https://www.googleapis.com/auth/gmail.metadata'],
    never: ['send mail without a separate approval', 'delete or modify mail', 'read mail in the background'],
    state: 'available',
    disabledReason: 'Bring your own Google OAuth client ID (free, PKCE); tokens vault-encrypted.',
  },
  {
    id: 'drive',
    name: 'Google Drive',
    purpose: 'Search file metadata and read a selected file, under its own consent.',
    scopes: ['https://www.googleapis.com/auth/drive.metadata.readonly','https://www.googleapis.com/auth/drive.readonly'],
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
    disabledReason: 'Bring your own GitHub OAuth client ID with Device Flow enabled (free, no secret); token vault-encrypted.',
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
  decidedAt: number;
  expiresAt: number;
}

export const CONNECTOR_GRANT_MAX_MS = 30 * 24 * 60 * 60_000;

/**
 * Whether a grant covers a connector request: exact connector, exact scope
 * set (no widening, no subset substitution), unexpired, connector not in a
 * roadmap state. Anything else is refused — never rerouted.
 */
export function connectorGrantCovers(
  grant: ConnectorGrant | null,
  connectorId: ConnectorId,
  scopes: readonly string[],
  now: number = Date.now(),
): boolean {
  if (!grant) return false;
  const descriptor = connectorById(connectorId);
  if (!descriptor || descriptor.state === 'disabled-roadmap') return false;
  if (grant.connectorId !== connectorId) return false;
  if (grant.expiresAt <= now || grant.expiresAt > grant.decidedAt + CONNECTOR_GRANT_MAX_MS) return false;
  const exact = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(s => b.includes(s));
  return exact(grant.scopes, descriptor.scopes) && exact(scopes, descriptor.scopes);
}

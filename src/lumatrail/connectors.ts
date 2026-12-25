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

export type ConnectorId = 'calendar' | 'gmail' | 'drive';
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
    state: 'disabled-no-oauth-client',
    disabledReason:
      'Disabled: no OAuth client is configured for this build, so there is nothing to connect. ' +
      'The availability-only design and its revocation rules are implemented and tested with synthetic data.',
  },
  {
    id: 'gmail',
    name: 'Gmail',
    purpose: 'Roadmap: read-only search of your mail when you ask, under its own consent.',
    scopes: ['gmail.readonly'],
    never: ['send mail without a separate approval', 'delete or modify mail', 'read mail in the background'],
    state: 'disabled-roadmap',
    disabledReason: 'Roadmap — not implemented. No Gmail access exists in this build.',
  },
  {
    id: 'drive',
    name: 'Google Drive',
    purpose: 'Roadmap: read files you pick, under its own consent.',
    scopes: ['drive.file.readonly'],
    never: ['browse all files', 'modify or delete files', 'share files'],
    state: 'disabled-roadmap',
    disabledReason: 'Roadmap — not implemented. No Drive access exists in this build.',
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
  if (descriptor.id === 'calendar' && oauthClientConfigured) return 'disabled-roadmap';
  return descriptor.state;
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

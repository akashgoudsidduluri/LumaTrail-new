/**
 * Google Calendar availability-only connector (free Muse-level connectors).
 * Minimal scope: calendar.freebusy — Google's free/busy query only. It
 * cannot read event titles/attendees/notes and cannot write anything.
 * User supplies their own OAuth client ID (public identifier, no secret);
 * PKCE replaces the client secret. Tokens live vault-encrypted (store).
 */
export const GOOGLE_CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar.freebusy';
export const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
export const GOOGLE_FREEBUSY_ENDPOINT = 'https://www.googleapis.com/calendar/v3/freeBusy';

export function validClientId(id: string): boolean {
  return /^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(id.trim());
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

export function randomToken(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

export function buildAuthUrl(o: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const u = new URL(GOOGLE_AUTH_ENDPOINT);
  u.searchParams.set('client_id', o.clientId.trim());
  u.searchParams.set('redirect_uri', o.redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', GOOGLE_CALENDAR_SCOPE);
  u.searchParams.set('state', o.state);
  u.searchParams.set('code_challenge', o.codeChallenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  return u.toString();
}

/** Parse the redirect; state must match exactly or nothing proceeds. */
export function parseAuthRedirect(redirectUrl: string, expectedState: string): { code: string } {
  const u = new URL(redirectUrl);
  const err = u.searchParams.get('error');
  if (err) throw new Error(`Google sign-in was not completed (${err})`);
  if (u.searchParams.get('state') !== expectedState) throw new Error('OAuth state mismatch; nothing was connected');
  const code = u.searchParams.get('code');
  if (!code) throw new Error('Google returned no authorization code');
  return { code };
}

export interface CalendarTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope: string;
}

export function parseTokenResponse(json: unknown, now = Date.now(), priorRefresh?: string): CalendarTokens {
  const j = json as Record<string, unknown>;
  if (typeof j.access_token !== 'string' || !j.access_token)
    throw new Error('Google token response had no access token');
  const scope = typeof j.scope === 'string' ? j.scope : GOOGLE_CALENDAR_SCOPE;
  if (!scope.split(' ').includes(GOOGLE_CALENDAR_SCOPE))
    throw new Error('Google granted a different scope than calendar.freebusy; refusing');
  return {
    accessToken: j.access_token,
    refreshToken: typeof j.refresh_token === 'string' ? j.refresh_token : priorRefresh,
    expiresAt: now + (typeof j.expires_in === 'number' ? j.expires_in : 3600) * 1000,
    scope,
  };
}

export interface BusyBlock {
  start: string;
  end: string;
}

/** Strip a freeBusy response to busy blocks only — nothing else survives. */
export function parseFreeBusy(json: unknown): BusyBlock[] {
  const calendars = (json as { calendars?: Record<string, { busy?: unknown; errors?: unknown }> })?.calendars ?? {};
  const blocks: BusyBlock[] = [];
  for (const cal of Object.values(calendars)) {
    if (Array.isArray(cal.errors) && cal.errors.length)
      throw new Error('Google could not read that calendar availability');
    if (!Array.isArray(cal.busy)) continue;
    for (const b of cal.busy as Array<Record<string, unknown>>) {
      if (typeof b.start === 'string' && typeof b.end === 'string') blocks.push({ start: b.start, end: b.end });
    }
  }
  return blocks.sort((a, b) => a.start.localeCompare(b.start));
}

export function freeBusyBody(startIso: string, endIso: string): Record<string, unknown> {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
    throw new RangeError('end must be after start (ISO 8601 with timezone)');
  if (end - start > 31 * 24 * 3600_000) throw new RangeError('window is capped at 31 days');
  return { timeMin: new Date(start).toISOString(), timeMax: new Date(end).toISOString(), items: [{ id: 'primary' }] };
}

export function formatBusy(blocks: BusyBlock[], startIso: string, endIso: string): string {
  if (!blocks.length) return `calendar_freebusy · free between ${startIso} and ${endIso} (no busy blocks).`;
  const lines = blocks.map(b => `- busy ${b.start} → ${b.end}`).join('\n');
  return `calendar_freebusy · ${blocks.length} busy block(s) between ${startIso} and ${endIso}:\n${lines}\n(Busy/free only — no titles, attendees or notes exist in this result.)`;
}

import { describe, expect, it } from 'vitest';
import {
  buildAuthUrl,
  formatBusy,
  freeBusyBody,
  GOOGLE_CALENDAR_SCOPE,
  parseAuthRedirect,
  parseFreeBusy,
  parseTokenResponse,
  pkceChallenge,
  validClientId,
} from '../google-calendar';
import { connectorGrantCovers, connectorState, connectorById } from '../connectors';

describe('google calendar connector (synthetic)', () => {
  it('validates client ids, no secret involved', () => {
    expect(validClientId('123-abc.apps.googleusercontent.com')).toBe(true);
    expect(validClientId('secret')).toBe(false);
  });
  it('auth url: PKCE S256, freebusy scope only, offline', async () => {
    const url = new URL(
      buildAuthUrl({
        clientId: '1-a.apps.googleusercontent.com',
        redirectUri: 'https://x.chromiumapp.org/',
        state: 'st',
        codeChallenge: await pkceChallenge('verifier'),
      }),
    );
    expect(url.searchParams.get('scope')).toBe(GOOGLE_CALENDAR_SCOPE);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('access_type')).toBe('offline');
    expect(url.toString()).not.toContain('client_secret');
  });
  it('redirect state mismatch refused', () => {
    expect(parseAuthRedirect('https://x.chromiumapp.org/?code=c&state=st', 'st')).toEqual({ code: 'c' });
    expect(() => parseAuthRedirect('https://x.chromiumapp.org/?code=c&state=bad', 'st')).toThrow(/state/);
    expect(() => parseAuthRedirect('https://x.chromiumapp.org/?error=access_denied&state=st', 'st')).toThrow(
      /not completed/,
    );
  });
  it('token parse refuses wider scope', () => {
    expect(
      parseTokenResponse({ access_token: 'a', refresh_token: 'r', expires_in: 60, scope: GOOGLE_CALENDAR_SCOPE })
        .refreshToken,
    ).toBe('r');
    expect(() => parseTokenResponse({ access_token: 'a', scope: 'https://www.googleapis.com/auth/calendar' })).toThrow(
      /different scope/,
    );
  });
  it('freebusy strips everything except busy blocks', () => {
    const blocks = parseFreeBusy({
      calendars: {
        primary: { busy: [{ start: '2026-12-26T10:00:00Z', end: '2026-12-26T11:00:00Z', summary: 'SECRET TITLE' }] },
      },
    });
    expect(blocks).toEqual([{ start: '2026-12-26T10:00:00Z', end: '2026-12-26T11:00:00Z' }]);
    expect(formatBusy(blocks, 'a', 'b')).not.toContain('SECRET');
    expect(() => parseFreeBusy({ calendars: { primary: { errors: [{ reason: 'notFound' }] } } })).toThrow();
  });
  it('window bounds', () => {
    expect(() => freeBusyBody('2026-12-26T11:00:00Z', '2026-12-26T10:00:00Z')).toThrow(RangeError);
    expect(() => freeBusyBody('2026-01-01T00:00:00Z', '2026-03-01T00:00:00Z')).toThrow(/31 days/);
  });
  it('registry: unconfigured honest, configured available, grant exact', () => {
    const cal = connectorById('calendar')!;
    expect(connectorState(cal, false)).toBe('disabled-no-oauth-client');
    expect(connectorState(cal, true)).toBe('available');
    const grant = { connectorId: 'calendar' as const, scopes: [GOOGLE_CALENDAR_SCOPE], decidedAt: 0, expiresAt: 1000 };
    expect(connectorGrantCovers(grant, 'calendar', [GOOGLE_CALENDAR_SCOPE], 500)).toBe(true);
    expect(connectorGrantCovers(grant, 'gmail', ['gmail.readonly'], 500)).toBe(false);
  });
});

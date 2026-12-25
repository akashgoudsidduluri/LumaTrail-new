// Google Calendar connect/query in the worker. PKCE + chrome.identity;
// tokens vault-encrypted; model receives busy blocks only. Fetch/identity
// are injectable so tests use synthetic Google endpoints, never a real
// account.
import {
  buildAuthUrl,
  formatBusy,
  freeBusyBody,
  GOOGLE_FREEBUSY_ENDPOINT,
  GOOGLE_REVOKE_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  parseAuthRedirect,
  parseFreeBusy,
  parseTokenResponse,
  pkceChallenge,
  randomToken,
  validClientId,
} from '@src/lumatrail/google-calendar';
import type { CalendarTokens } from '@src/lumatrail/google-calendar';
import {
  calendarConnected,
  clearCalendarTokens,
  getCalendarClientId,
  readCalendarTokens,
  setCalendarClientId,
  writeCalendarTokens,
} from '@src/store/google-calendar';
import { vaultSession } from '@src/store/vault';

export interface CalendarDeps {
  fetchFn: typeof fetch;
  launchAuth: (url: string) => Promise<string>;
  redirectUri: () => string;
}
const realDeps: CalendarDeps = {
  fetchFn: (...a) => fetch(...a),
  launchAuth: url =>
    new Promise((resolve, reject) =>
      chrome.identity.launchWebAuthFlow({ url, interactive: true }, redirect =>
        chrome.runtime.lastError || !redirect
          ? reject(new Error(chrome.runtime.lastError?.message ?? 'Google sign-in was cancelled'))
          : resolve(redirect),
      ),
    ),
  redirectUri: () => chrome.identity.getRedirectURL(),
};

async function tokenRequest(deps: CalendarDeps, body: URLSearchParams): Promise<unknown> {
  const res = await deps.fetchFn(GOOGLE_TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google token request failed (${res.status})`);
  return json;
}

export async function connectGoogleCalendar(clientId: string, deps: CalendarDeps = realDeps): Promise<void> {
  if (!validClientId(clientId))
    throw new Error('That does not look like a Google OAuth client ID (…apps.googleusercontent.com)');
  if (!vaultSession.unlocked) throw new Error('Unlock the vault first (Settings → Memory → Vault); tokens are stored only there');
  const verifier = randomToken(48);
  const state = randomToken(24);
  const redirectUri = deps.redirectUri();
  const url = buildAuthUrl({ clientId, redirectUri, state, codeChallenge: await pkceChallenge(verifier) });
  const { code } = parseAuthRedirect(await deps.launchAuth(url), state);
  const json = await tokenRequest(
    deps,
    new URLSearchParams({
      client_id: clientId.trim(),
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    }),
  );
  await writeCalendarTokens(parseTokenResponse(json));
  await setCalendarClientId(clientId);
}

export async function disconnectGoogleCalendar(deps: CalendarDeps = realDeps): Promise<void> {
  // Revoke at Google when possible; local tokens are removed regardless.
  try {
    if (vaultSession.unlocked) {
      const tokens = readCalendarTokens();
      const token = tokens?.refreshToken ?? tokens?.accessToken;
      if (token)
        await deps.fetchFn(GOOGLE_REVOKE_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token }),
        });
    }
  } catch {
    /* local disconnect still proceeds */
  }
  await clearCalendarTokens();
}

async function freshTokens(deps: CalendarDeps): Promise<CalendarTokens> {
  const tokens = readCalendarTokens();
  if (!tokens) throw new Error('Google Calendar is not connected (Settings → Data → Connectors)');
  if (tokens.expiresAt > Date.now() + 60_000) return tokens;
  if (!tokens.refreshToken) throw new Error('Google Calendar session expired; reconnect in Settings → Data → Connectors');
  const clientId = await getCalendarClientId();
  const json = await tokenRequest(
    deps,
    new URLSearchParams({ client_id: clientId, refresh_token: tokens.refreshToken, grant_type: 'refresh_token' }),
  );
  const refreshed = parseTokenResponse(json, Date.now(), tokens.refreshToken);
  await writeCalendarTokens(refreshed);
  return refreshed;
}

/** Busy blocks only, formatted for the model. No titles exist to leak. */
export async function queryFreeBusy(
  startIso: string,
  endIso: string,
  deps: CalendarDeps = realDeps,
): Promise<string> {
  if (!(await getCalendarClientId()))
    throw new Error('Google Calendar is not configured: add your own OAuth client ID in Settings → Data → Connectors (docs/CONNECTORS-GOOGLE.md)');
  if (!(await calendarConnected())) throw new Error('Google Calendar is not connected (Settings → Data → Connectors)');
  if (!vaultSession.unlocked) throw new Error('Vault is locked; unlock it in Settings → Memory → Vault, then retry');
  const tokens = await freshTokens(deps);
  const res = await deps.fetchFn(GOOGLE_FREEBUSY_ENDPOINT, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(freeBusyBody(startIso, endIso)),
  });
  if (!res.ok) throw new Error(`Google free/busy query failed (${res.status})`);
  return formatBusy(parseFreeBusy(await res.json()), startIso, endIso);
}

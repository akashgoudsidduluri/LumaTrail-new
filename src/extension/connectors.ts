// Gmail/Drive (Google PKCE) + GitHub (device flow, no secret) connectors.
// Tokens vault-only and bound to the exact OAuth client + account that
// granted them; tools return redacted metadata/selected text only, read
// through streamed byte caps.
import {
  parseAuthRedirect,
  pkceChallenge,
  randomToken,
  validClientId,
  GOOGLE_AUTH_ENDPOINT,
  GOOGLE_TOKEN_ENDPOINT,
  GOOGLE_REVOKE_ENDPOINT,
} from '@src/lumatrail/google-calendar';
import {
  DRIVE_READ_MAX_BYTES,
  DRIVE_SCOPES,
  GITHUB_ACCESS_TOKEN,
  GITHUB_API,
  GITHUB_DEVICE_CODE,
  GITHUB_README_MAX_BYTES,
  GITHUB_SCOPES,
  GMAIL_SCOPE,
  driveListUrl,
  fetchWithTimeout,
  driveReadUrl,
  formatDrive,
  formatDriveRead,
  formatGithubRepo,
  formatGmail,
  githubRepoPath,
  gmailListUrl,
  gmailMetaUrl,
  parseOAuthTokens,
  readJsonCapped,
  readTextCapped,
  tokenBindingOk,
  validGithubClientId,
} from '@src/lumatrail/connector-apis';
import type { OAuthTokens, StoredConnectorTokens } from '@src/lumatrail/connector-apis';
import {
  clearConnectorTokens,
  connectorConnected,
  getConnectorClientId,
  readConnectorTokens,
  setConnectorClientId,
  writeConnectorTokens,
} from '@src/store/connectors';
import type { ConnectorKey } from '@src/store/connectors';
import { vaultSession } from '@src/store/vault';
import { assertWipeEpoch, currentWipeEpoch } from '@src/store/generation';

export interface ConnectorDeps {
  fetchFn: typeof fetch;
  launchAuth: (u: string) => Promise<string>;
  redirectUri: () => string;
}
const real: ConnectorDeps = {
  fetchFn: (input, init) => fetchWithTimeout(input, init),
  launchAuth: url =>
    new Promise((res, rej) =>
      chrome.identity.launchWebAuthFlow({ url, interactive: true }, x =>
        chrome.runtime.lastError || !x
          ? rej(new Error(chrome.runtime.lastError?.message ?? 'Sign-in cancelled'))
          : res(x),
      ),
    ),
  redirectUri: () => chrome.identity.getRedirectURL(),
};
const SCOPES: Record<ConnectorKey, readonly string[]> = {
  gmail: [GMAIL_SCOPE],
  drive: DRIVE_SCOPES,
  github: GITHUB_SCOPES,
};

async function post(deps: ConnectorDeps, url: string, body: URLSearchParams, headers: Record<string, string> = {}) {
  const res = await deps.fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', ...headers },
    body,
  });
  const j = await readJsonCapped(res).catch(() => ({}));
  if (!res.ok) throw new Error(`OAuth request failed (${res.status})`);
  return j;
}

async function getJson(deps: ConnectorDeps, url: string, token: string) {
  const res = await deps.fetchFn(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  if (!res.ok) throw new Error(`Connector request failed (${res.status})`);
  return readJsonCapped(res);
}

/**
 * The account a fresh token belongs to, read with the just-granted scopes.
 * Consent is bound to this account; if it cannot be established, nothing
 * is stored (fail closed) rather than keeping an unbound token.
 */
async function fetchAccountId(kind: ConnectorKey, deps: ConnectorDeps, accessToken: string): Promise<string> {
  if (kind === 'github') {
    const j = (await getJson(deps, `${GITHUB_API}/user`, accessToken)) as Record<string, unknown>;
    if (typeof j.id !== 'number' && typeof j.id !== 'string') throw new Error('GitHub account id unavailable');
    return `github:${j.id}`;
  }
  if (kind === 'gmail') {
    const j = (await getJson(deps, 'https://gmail.googleapis.com/gmail/v1/users/me/profile', accessToken)) as Record<
      string,
      unknown
    >;
    if (typeof j.emailAddress !== 'string' || !j.emailAddress) throw new Error('Gmail account unavailable');
    return `gmail:${j.emailAddress.toLowerCase()}`;
  }
  const j = (await getJson(
    deps,
    'https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)',
    accessToken,
  )) as { user?: Record<string, unknown> };
  const id = j.user?.permissionId ?? j.user?.emailAddress;
  if (typeof id !== 'string' || !id) throw new Error('Drive account unavailable');
  return `drive:${id}`;
}

/** Binds fresh tokens to client+account and stores them; revokes on failure. */
async function storeBoundTokens(
  kind: ConnectorKey,
  deps: ConnectorDeps,
  tokens: OAuthTokens,
  clientId: string,
  epoch: number = currentWipeEpoch(),
): Promise<void> {
  let accountId: string;
  try {
    accountId = await fetchAccountId(kind, deps, tokens.accessToken);
  } catch (e) {
    // Do not leave a live, unbound grant behind.
    if (kind !== 'github')
      await deps
        .fetchFn(GOOGLE_REVOKE_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: tokens.refreshToken ?? tokens.accessToken }),
        })
        .catch(() => undefined);
    throw new Error(
      `Could not verify which ${kind} account granted access (${e instanceof Error ? e.message : String(e)}); nothing stored. Reconnect.`,
    );
  }
  // Wipe barrier (.25 B): a connect/refresh completing after
  // delete-everything must not rewrite tokens or the client ID.
  assertWipeEpoch(epoch, 'Connector connect');
  await writeConnectorTokens(kind, { ...tokens, clientId: clientId.trim(), accountId });
  assertWipeEpoch(epoch, 'Connector connect');
  await setConnectorClientId(kind, clientId);
}

export async function connectGoogleConnector(kind: 'gmail' | 'drive', clientId: string, deps: ConnectorDeps = real) {
  const epoch = currentWipeEpoch();
  if (!validClientId(clientId)) throw new Error('That does not look like a Google OAuth client ID');
  if (!vaultSession.unlocked) throw new Error('Unlock the vault first; tokens are stored only there');
  const verifier = randomToken(48),
    state = randomToken(24),
    redirectUri = deps.redirectUri();
  const u = new URL(GOOGLE_AUTH_ENDPOINT);
  u.searchParams.set('client_id', clientId.trim());
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', SCOPES[kind].join(' '));
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', await pkceChallenge(verifier));
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  const { code } = parseAuthRedirect(await deps.launchAuth(u.toString()), state);
  const j = await post(
    deps,
    GOOGLE_TOKEN_ENDPOINT,
    new URLSearchParams({
      client_id: clientId.trim(),
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    }),
  );
  await storeBoundTokens(kind, deps, parseOAuthTokens(j, SCOPES[kind]), clientId, epoch);
}

export interface DisconnectResult {
  disconnected: boolean;
  /** True only when the provider confirmed revocation. */
  revokedRemote: boolean;
  note: string;
}

/**
 * Disconnect, honestly: with a locked vault the encrypted tokens cannot
 * be read for revocation or removed, so this throws and changes nothing
 * instead of reporting a disconnect that did not happen.
 */
export async function disconnectConnector(kind: ConnectorKey, deps: ConnectorDeps = real): Promise<DisconnectResult> {
  const connected = await connectorConnected(kind);
  if (!connected) return { disconnected: true, revokedRemote: false, note: `${kind} was not connected.` };
  if (!vaultSession.unlocked)
    throw new Error(
      `Vault is locked, so ${kind} was NOT disconnected: its tokens are still stored. Unlock the vault, then disconnect.`,
    );
  const t = readConnectorTokens(kind);
  const tok = t?.refreshToken ?? t?.accessToken;
  let revokedRemote = false;
  if (tok && kind !== 'github') {
    try {
      const res = await deps.fetchFn(GOOGLE_REVOKE_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: tok }),
      });
      revokedRemote = res.ok;
    } catch {
      revokedRemote = false;
    }
  }
  // GitHub token revocation needs the app secret; local removal only.
  if (kind === 'drive') clearDriveGrants();
  if (!(await clearConnectorTokens(kind)) || (await connectorConnected(kind)))
    throw new Error(`${kind} tokens could not be removed; still connected.`);
  return {
    disconnected: true,
    revokedRemote,
    note:
      kind === 'github'
        ? 'GitHub token removed locally. Also revoke it at github.com/settings/applications.'
        : revokedRemote
          ? `${kind} revoked at Google and local tokens removed.`
          : `${kind} local tokens removed; Google revocation was not confirmed — revoke at myaccount.google.com/permissions.`,
  };
}

/**
 * Stored tokens verified against the configured client, the bound account
 * and the exact scope set. Anything unbound or mismatched is refused with
 * a reconnect instruction — never silently used under another identity.
 */
async function boundTokens(kind: ConnectorKey): Promise<StoredConnectorTokens> {
  const clientId = await getConnectorClientId(kind);
  if (!clientId) throw new Error(`${kind} is not configured: add your OAuth client ID in Settings → Data → Connectors`);
  if (!(await connectorConnected(kind))) throw new Error(`${kind} is not connected (Settings → Data → Connectors)`);
  if (!vaultSession.unlocked) throw new Error('Vault is locked; unlock it, then retry');
  const t = readConnectorTokens(kind);
  if (!t) throw new Error(`${kind} is not connected`);
  if (!tokenBindingOk(t, clientId, SCOPES[kind]))
    throw new Error(
      `${kind} tokens are not bound to the configured client/account (or their scope differs); reconnect ${kind} in Settings → Data → Connectors.`,
    );
  return t as StoredConnectorTokens;
}

async function fresh(kind: 'gmail' | 'drive', deps: ConnectorDeps): Promise<StoredConnectorTokens> {
  const epoch = currentWipeEpoch();
  const t = await boundTokens(kind);
  if ((t.expiresAt ?? 0) > Date.now() + 60_000) return t;
  if (!t.refreshToken) throw new Error(`${kind} session expired; reconnect`);
  const j = await post(
    deps,
    GOOGLE_TOKEN_ENDPOINT,
    new URLSearchParams({ client_id: t.clientId, refresh_token: t.refreshToken, grant_type: 'refresh_token' }),
  );
  const n: StoredConnectorTokens = {
    ...parseOAuthTokens(j, SCOPES[kind], Date.now(), t.refreshToken),
    clientId: t.clientId,
    accountId: t.accountId,
  };
  assertWipeEpoch(epoch, 'Connector refresh');
  await writeConnectorTokens(kind, n);
  return n;
}

export async function gmailSearch(query: string, deps: ConnectorDeps = real) {
  const t = await fresh('gmail', deps);
  const list = (await getJson(deps, gmailListUrl(query), t.accessToken)) as Record<string, unknown>;
  const ids = ((list.messages as Record<string, unknown>[] | undefined) ?? []).slice(0, 10).map(m => String(m.id));
  const msgs = [];
  for (const id of ids) msgs.push(await getJson(deps, gmailMetaUrl(id), t.accessToken));
  return formatGmail(msgs);
}

// Drive resource grants (.25 J): drive_read may only open a file that a
// consented drive_search in this worker session returned for the same
// account, within 30 minutes. A model-supplied arbitrary file id is
// refused at dispatch.
const driveGrants = new Map<string, number>();
export const DRIVE_GRANT_MS = 30 * 60_000;
export function grantDriveFiles(accountId: string, fileIds: readonly string[], now = Date.now()): void {
  for (const [k, exp] of driveGrants) if (exp <= now) driveGrants.delete(k);
  for (const id of fileIds.slice(0, 20))
    if (/^[A-Za-z0-9_-]+$/.test(id)) driveGrants.set(`${accountId}:${id}`, now + DRIVE_GRANT_MS);
}
export function driveFileGranted(accountId: string, fileId: string, now = Date.now()): boolean {
  const exp = driveGrants.get(`${accountId}:${fileId}`);
  return !!exp && exp > now;
}
export function clearDriveGrants(): void {
  driveGrants.clear();
}

export async function driveSearch(query: string, deps: ConnectorDeps = real) {
  const t = await fresh('drive', deps);
  const json = (await getJson(deps, driveListUrl(query), t.accessToken)) as Record<string, unknown>;
  const files = Array.isArray(json.files) ? (json.files as Array<Record<string, unknown>>) : [];
  grantDriveFiles(
    t.accountId ?? '',
    files.map(f => String(f.id ?? '')),
  );
  return formatDrive(json);
}

export async function driveRead(fileId: string, deps: ConnectorDeps = real) {
  const t = await fresh('drive', deps);
  if (!driveFileGranted(t.accountId ?? '', fileId))
    throw new Error(
      'Drive file was not returned by a consented drive_search for this account in the last 30 minutes; search first, then read a listed file.',
    );
  const res = await deps.fetchFn(driveReadUrl(fileId), { headers: { authorization: `Bearer ${t.accessToken}` } });
  if (!res.ok) throw new Error(`Drive read failed (${res.status})`);
  const { text, truncated } = await readTextCapped(res, DRIVE_READ_MAX_BYTES);
  return formatDriveRead(text, truncated);
}

export async function githubDeviceStart(clientId: string, deps: ConnectorDeps = real) {
  const epoch = currentWipeEpoch();
  if (!validGithubClientId(clientId)) throw new Error('That does not look like a GitHub OAuth client ID');
  if (!vaultSession.unlocked) throw new Error('Unlock the vault first; tokens are stored only there');
  const j = (await post(
    deps,
    GITHUB_DEVICE_CODE,
    new URLSearchParams({ client_id: clientId.trim(), scope: GITHUB_SCOPES.join(' ') }),
  )) as Record<string, unknown>;
  if (!j.device_code || !j.user_code)
    throw new Error('GitHub device flow unavailable; enable Device Flow on your OAuth app');
  assertWipeEpoch(epoch, 'Connector connect');
  await setConnectorClientId('github', clientId);
  return {
    deviceCode: String(j.device_code),
    userCode: String(j.user_code),
    verificationUri: String(j.verification_uri ?? 'https://github.com/login/device'),
    interval: Number(j.interval) || 5,
  };
}

export async function githubDevicePoll(deviceCode: string, deps: ConnectorDeps = real) {
  const epoch = currentWipeEpoch();
  const clientId = await getConnectorClientId('github');
  if (!clientId) throw new Error('GitHub is not configured');
  const j = (await post(
    deps,
    GITHUB_ACCESS_TOKEN,
    new URLSearchParams({
      client_id: clientId,
      device_code: deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    }),
  )) as Record<string, unknown>;
  if (j.error === 'authorization_pending' || j.error === 'slow_down') return { pending: true };
  if (j.error) throw new Error(`GitHub sign-in failed (${j.error})`);
  await storeBoundTokens('github', deps, parseOAuthTokens(j, GITHUB_SCOPES), clientId, epoch);
  return { pending: false };
}

export async function githubRepo(owner: string, repo: string, deps: ConnectorDeps = real) {
  const t = await boundTokens('github');
  const path = githubRepoPath(owner, repo);
  const j = await getJson(deps, `${GITHUB_API}/repos/${path}`, t.accessToken);
  let readme = '';
  let readmeTruncated = false;
  try {
    const res = await deps.fetchFn(`${GITHUB_API}/repos/${path}/readme`, {
      headers: { authorization: `Bearer ${t.accessToken}`, accept: 'application/vnd.github.raw+json' },
    });
    if (res.ok) ({ text: readme, truncated: readmeTruncated } = await readTextCapped(res, GITHUB_README_MAX_BYTES));
  } catch {
    /* best effort */
  }
  return formatGithubRepo(j, readme, readmeTruncated);
}

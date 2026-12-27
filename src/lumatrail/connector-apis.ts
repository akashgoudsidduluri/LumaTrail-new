// Pure connector API shaping: Gmail search (metadata format only), Drive metadata/selected-read,
// GitHub repo read. Redaction here is the model boundary: bodies, tokens,
// download links and owner emails never survive parsing. Response bodies
// are read through a byte cap (streamed, reader cancelled at the cap) so a
// huge Drive file / README / JSON payload is never loaded whole into memory
// just to keep a small excerpt.
import { redactText } from './redaction';

// gmail.metadata cannot run q= searches (Google forbids search terms under
// that scope), so search needs gmail.readonly. That scope CAN read bodies
// at Google's permission layer — disclosed in Settings/docs — but this
// client only ever requests format=metadata and never fetches a body.
// Exact-scope binding means old metadata-scope tokens stop working and the
// user reconnects under the honest scope.
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.metadata.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
] as const;
export const GITHUB_SCOPES = ['read:user'] as const;
export const GITHUB_DEVICE_CODE = 'https://github.com/login/device/code';
export const GITHUB_ACCESS_TOKEN = 'https://github.com/login/oauth/access_token';
export const GITHUB_API = 'https://api.github.com';

/** Every connector request is deadline-bound (.30.2 eval): a hung
 *  Google/GitHub endpoint must not hang the run/tool forever. */
export const CONNECTOR_TIMEOUT_MS = 20_000;
export function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number = CONNECTOR_TIMEOUT_MS,
  fetchFn: typeof fetch = fetch,
): Promise<Response> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
  return fetchFn(input, { ...init, signal, redirect: init.redirect ?? 'error' });
}

/** Byte caps for streamed connector response bodies. */
export const CONNECTOR_JSON_MAX_BYTES = 256 * 1024;
export const DRIVE_READ_MAX_BYTES = 64 * 1024;
export const DRIVE_READ_MAX_CHARS = 20_000;
export const GITHUB_README_MAX_BYTES = 32 * 1024;

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope: string;
}

/**
 * Tokens as stored in the vault: bound to the exact OAuth client and the
 * exact account that granted them. A token record without this binding
 * (legacy, or minted under another client/account) must not be used —
 * the user reconnects so consent names the account it actually covers.
 */
export interface StoredConnectorTokens extends OAuthTokens {
  clientId: string;
  accountId: string;
}

/** Exact scope-set equality: no widening, no narrowing, no duplicates. */
export function scopeSetExact(granted: readonly string[], required: readonly string[]): boolean {
  const g = [...new Set(granted)];
  const r = [...new Set(required)];
  return g.length === r.length && r.every(s => g.includes(s));
}

export function parseOAuthTokens(
  json: unknown,
  required: readonly string[],
  now = Date.now(),
  priorRefresh?: string,
): OAuthTokens {
  const j = json as Record<string, unknown>;
  if (!j || typeof j.access_token !== 'string' || !j.access_token)
    throw new Error('OAuth token response had no access token');
  // Scope must be stated and exactly the requested set. A wider grant
  // (e.g. gmail.send alongside gmail.readonly) is refused, not trimmed;
  // a missing scope is refused rather than assumed to be what we asked.
  if (typeof j.scope !== 'string' || !j.scope.trim())
    throw new Error('OAuth token response stated no scope; refusing an unbound grant');
  const granted = j.scope.split(/[ ,]+/).filter(Boolean);
  if (!scopeSetExact(granted, required))
    throw new Error(`Granted scope differs from requested (${required.join(', ')}); refusing`);
  return {
    accessToken: j.access_token,
    refreshToken: typeof j.refresh_token === 'string' && j.refresh_token ? j.refresh_token : priorRefresh,
    expiresAt: now + (typeof j.expires_in === 'number' ? j.expires_in : 3600) * 1000,
    scope: required.join(' '),
  };
}

/**
 * Whether a stored token record may be used for `kind` under the currently
 * configured client: binding present, client exact, account present, and
 * the stored scope exactly the connector's scope set.
 */
export function tokenBindingOk(
  tokens: Partial<StoredConnectorTokens> | null | undefined,
  clientId: string,
  required: readonly string[],
): boolean {
  if (!tokens?.accessToken || !tokens.clientId || !tokens.accountId) return false;
  if (!clientId || tokens.clientId !== clientId.trim()) return false;
  return scopeSetExact(
    String(tokens.scope ?? '')
      .split(/[ ,]+/)
      .filter(Boolean),
    required,
  );
}

/**
 * Reads a response body as text, stopping at `maxBytes`. The reader is
 * cancelled as soon as the cap is exceeded, so the rest of a huge body is
 * never downloaded into memory. `truncated` says the cap cut the body.
 */
export async function readTextCapped(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const body = res.body as ReadableStream<Uint8Array> | null;
  if (!body?.getReader) {
    // No stream (some test doubles): still cap what we keep.
    const text = await res.text();
    const bytes = new TextEncoder().encode(text);
    if (bytes.length <= maxBytes) return { text, truncated: false };
    return { text: new TextDecoder().decode(bytes.slice(0, maxBytes)), truncated: true };
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let seen = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      seen += value.length;
      if (seen > maxBytes) {
        const keep = value.slice(0, value.length - (seen - maxBytes));
        text += decoder.decode(keep, { stream: true });
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock?.();
  }
  text += decoder.decode();
  return { text, truncated };
}

/** JSON body under the byte cap; an over-cap body is an error, not a guess. */
export async function readJsonCapped(res: Response, maxBytes = CONNECTOR_JSON_MAX_BYTES): Promise<unknown> {
  const { text, truncated } = await readTextCapped(res, maxBytes);
  if (truncated) throw new Error(`Connector response over ${maxBytes} bytes; refusing`);
  return JSON.parse(text || '{}') as unknown;
}

const clean = (v: unknown, max = 300) =>
  redactText(String(v ?? ''))
    .text.replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** Redacted excerpt that keeps line breaks (file text / README). */
export function redactedExcerpt(text: string, maxChars: number): string {
  return redactText(text).text.slice(0, maxChars);
}

export function gmailListUrl(q: string, max = 10) {
  const u = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
  u.searchParams.set('q', q.slice(0, 500));
  u.searchParams.set('maxResults', String(Math.min(20, Math.max(1, max))));
  return u.toString();
}
export function gmailMetaUrl(id: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('invalid message id');
  return `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`;
}
export function formatGmail(messages: unknown[]): string {
  if (!messages.length) return 'gmail_search · no messages matched.';
  const lines = messages.slice(0, 20).map((m, i) => {
    const j = m as Record<string, unknown>;
    const payload = j.payload as Record<string, unknown> | undefined;
    const h = Object.fromEntries(
      ((payload?.headers as Record<string, unknown>[] | undefined) ?? []).map(x => [
        String(x.name).toLowerCase(),
        x.value,
      ]),
    );
    return `${i + 1}. ${clean(h.date, 60)} · ${clean(h.from, 120)} · ${clean(h.subject, 200) || '(no subject)'} · ${clean(j.snippet, 240)}`;
  });
  return `gmail_search · ${lines.length} metadata result(s) (no bodies):\n${lines.join('\n')}`;
}
export function driveListUrl(q: string) {
  const u = new URL('https://www.googleapis.com/drive/v3/files');
  const safe = q.replace(/['\\]/g, ' ').slice(0, 200);
  u.searchParams.set('q', `name contains '${safe}' and trashed=false`);
  u.searchParams.set('fields', 'files(id,name,mimeType,modifiedTime,size)');
  u.searchParams.set('pageSize', '20');
  return u.toString();
}
export function formatDrive(json: unknown): string {
  const files = ((json as Record<string, unknown>)?.files as Record<string, unknown>[] | undefined) ?? [];
  if (!files.length) return 'drive_search · no files matched.';
  return (
    `drive_search · ${files.length} file(s):\n` +
    files
      .slice(0, 20)
      .map(
        (f, i) =>
          `${i + 1}. ${clean(f.name, 200)} · ${clean(f.mimeType, 100)} · modified ${clean(f.modifiedTime, 40)} · id ${clean(f.id, 100)}`,
      )
      .join('\n')
  );
}
export function driveReadUrl(id: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('invalid file id');
  return `https://www.googleapis.com/drive/v3/files/${id}?alt=media`;
}
/** Selected-file text for the model: full redaction, capped, truncation said. */
export function formatDriveRead(text: string, truncated: boolean): string {
  const excerpt = redactedExcerpt(text, DRIVE_READ_MAX_CHARS);
  const cut = truncated || text.length > DRIVE_READ_MAX_CHARS;
  return `drive_read · selected file text (redacted, capped${cut ? ', truncated' : ''}):\n${excerpt}`;
}
export function githubRepoPath(owner: string, repo: string) {
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo))
    throw new Error('owner/repo must be plain GitHub names');
  return `${owner}/${repo}`;
}
export function formatGithubRepo(json: unknown, readme = '', readmeTruncated = false): string {
  const j = json as Record<string, unknown>;
  const excerpt = readme ? redactedExcerpt(readme, 4000) : '';
  return `github_repo · ${clean(j.full_name, 160)} · ${j.private ? 'private' : 'public'} · stars ${Number(j.stargazers_count) || 0} · default ${clean(j.default_branch, 80)}\n${clean(j.description, 400)}\nUpdated ${clean(j.updated_at, 40)}${excerpt ? `\nREADME excerpt (redacted${readmeTruncated ? ', truncated' : ''}):\n${excerpt}` : ''}`;
}
export function validGithubClientId(id: string) {
  return /^[A-Za-z0-9_-]{8,64}$/.test(id.trim());
}

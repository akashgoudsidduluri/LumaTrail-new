import { describe, expect, it } from 'vitest';
import {
  DRIVE_SCOPES,
  GMAIL_SCOPE,
  formatDrive,
  formatDriveRead,
  formatGithubRepo,
  formatGmail,
  githubRepoPath,
  parseOAuthTokens,
  readTextCapped,
  tokenBindingOk,
} from '../connector-apis';
import { connectorById, connectorGrantCovers } from '../connectors';

const bound = { clientId: 'client-1', accountId: 'gmail:a@example.com' };

describe('connectors gmail/drive/github', () => {
  it('registry available least scopes', () => {
    expect(connectorById('gmail')?.scopes).toEqual([GMAIL_SCOPE]);
    // .24: search needs gmail.readonly; metadata scope cannot run q= searches.
    expect(GMAIL_SCOPE).toBe('https://www.googleapis.com/auth/gmail.readonly');
    expect(connectorById('gmail')?.purpose).toContain('can read mail');
    expect(connectorById('drive')?.scopes).toEqual([...DRIVE_SCOPES]);
    expect(connectorById('github')?.scopes).toEqual(['read:user']);
  });
  it('scope must be exact: wider, narrower, missing all refused', () => {
    expect(() =>
      parseOAuthTokens({ access_token: 'x', scope: 'https://www.googleapis.com/auth/gmail.send' }, [GMAIL_SCOPE]),
    ).toThrow();
    // Wider alongside the requested scope is still refused, not trimmed.
    expect(() =>
      parseOAuthTokens({ access_token: 'x', scope: `${GMAIL_SCOPE} https://www.googleapis.com/auth/gmail.send` }, [
        GMAIL_SCOPE,
      ]),
    ).toThrow(/differs/);
    expect(() => parseOAuthTokens({ access_token: 'x', scope: DRIVE_SCOPES[0] }, [...DRIVE_SCOPES])).toThrow();
    expect(() => parseOAuthTokens({ access_token: 'x' }, [GMAIL_SCOPE])).toThrow(/no scope/);
    expect(parseOAuthTokens({ access_token: 'x', scope: GMAIL_SCOPE }, [GMAIL_SCOPE]).scope).toBe(GMAIL_SCOPE);
  });
  it('gmail metadata only redacted', () => {
    const out = formatGmail([
      {
        snippet: 'call 9876543210',
        payload: {
          headers: [
            { name: 'Subject', value: 'Hi' },
            { name: 'From', value: 'a@b.com' },
            { name: 'Date', value: 'today' },
          ],
          body: { data: 'SECRET_BODY' },
        },
      },
    ]);
    expect(out).toContain('Hi');
    expect(out).not.toContain('SECRET_BODY');
    expect(out).not.toContain('9876543210');
  });
  it('drive/github shaping redacts', () => {
    expect(
      formatDrive({
        files: [
          { id: 'f1', name: 'Doc', mimeType: 'text/plain', modifiedTime: 'now', webContentLink: 'https://secret' },
        ],
      }),
    ).not.toContain('secret');
    const gh = formatGithubRepo(
      {
        full_name: 'a/b',
        private: false,
        stargazers_count: 3,
        default_branch: 'main',
        description: 'mail a@b.com',
        updated_at: 'now',
        owner: { email: 'a@b.com' },
      },
      'README\ncontact a@b.com Bearer abcdefgh12345678',
    );
    expect(gh).not.toContain('a@b.com');
    expect(gh).not.toContain('abcdefgh12345678');
    expect(gh).toContain('README');
    expect(() => githubRepoPath('../x', 'y')).toThrow();
  });
  it('drive read text is fully redacted, not just Bearer', () => {
    const out = formatDriveRead('mail a@b.com, call 9876543210, Bearer abcdefgh12345678, password=hunter2', false);
    expect(out).not.toContain('a@b.com');
    expect(out).not.toContain('9876543210');
    expect(out).not.toContain('abcdefgh12345678');
    expect(out).not.toContain('hunter2');
    expect(formatDriveRead('x', true)).toContain('truncated');
  });
  it('stream cap stops reading and cancels the reader', async () => {
    let cancelled = false;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const { text, truncated } = await readTextCapped(new Response(body), 4096);
    expect(truncated).toBe(true);
    expect(text.length).toBe(4096);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(20);
    const small = await readTextCapped(new Response('hello'), 4096);
    expect(small).toEqual({ text: 'hello', truncated: false });
  });
  it('grant exact connector/scopes and bound to client+account', () => {
    const now = Date.now();
    const g = { connectorId: 'gmail' as const, scopes: [GMAIL_SCOPE], ...bound, decidedAt: now, expiresAt: now + 1000 };
    expect(connectorGrantCovers(g, 'gmail', [GMAIL_SCOPE], now, bound)).toBe(true);
    expect(connectorGrantCovers(g, 'drive', [...DRIVE_SCOPES], now, bound)).toBe(false);
    // Same connector/scopes under another client or account: refused.
    expect(connectorGrantCovers(g, 'gmail', [GMAIL_SCOPE], now, { ...bound, clientId: 'client-2' })).toBe(false);
    expect(connectorGrantCovers(g, 'gmail', [GMAIL_SCOPE], now, { ...bound, accountId: 'gmail:b@example.com' })).toBe(
      false,
    );
    // Unbound grant or unbound request: refused.
    const unbound = { connectorId: 'gmail' as const, scopes: [GMAIL_SCOPE], decidedAt: now, expiresAt: now + 1000 };
    expect(connectorGrantCovers(unbound, 'gmail', [GMAIL_SCOPE], now, bound)).toBe(false);
    expect(connectorGrantCovers(g, 'gmail', [GMAIL_SCOPE], now)).toBe(false);
  });
  it('stored tokens must match configured client, account and exact scope', () => {
    const t = { accessToken: 'x', expiresAt: 1, scope: GMAIL_SCOPE, ...bound };
    expect(tokenBindingOk(t, 'client-1', [GMAIL_SCOPE])).toBe(true);
    expect(tokenBindingOk(t, 'client-2', [GMAIL_SCOPE])).toBe(false);
    expect(tokenBindingOk({ ...t, accountId: '' }, 'client-1', [GMAIL_SCOPE])).toBe(false);
    expect(tokenBindingOk({ ...t, clientId: undefined }, 'client-1', [GMAIL_SCOPE])).toBe(false);
    expect(tokenBindingOk({ ...t, scope: `${GMAIL_SCOPE} extra` }, 'client-1', [GMAIL_SCOPE])).toBe(false);
    expect(tokenBindingOk(null, 'client-1', [GMAIL_SCOPE])).toBe(false);
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory stand-ins for the vault-backed connector store.
const store = vi.hoisted(() => ({
  clientIds: {} as Record<string, string>,
  tokens: {} as Record<string, unknown>,
  unlocked: true,
}));
vi.mock('@src/store/connectors', () => ({
  getConnectorClientId: async (k: string) => store.clientIds[k] ?? '',
  setConnectorClientId: async (k: string, id: string) => {
    store.clientIds[k] = id.trim();
  },
  connectorConnected: async (k: string) => k in store.tokens,
  readConnectorTokens: (k: string) => (store.unlocked ? ((store.tokens[k] as object) ?? null) : null),
  writeConnectorTokens: async (k: string, t: unknown) => {
    store.tokens[k] = t;
  },
  clearConnectorTokens: async (k: string) => {
    if (!store.unlocked) return false;
    delete store.tokens[k];
    return true;
  },
}));
vi.mock('@src/store/vault', () => ({
  vaultSession: {
    get unlocked() {
      return store.unlocked;
    },
  },
}));

import { clearDriveGrants, disconnectConnector, driveRead, githubRepo, grantDriveFiles } from '../connectors';
import type { ConnectorDeps } from '../connectors';
import { DRIVE_SCOPES } from '@src/lumatrail/connector-apis';
import { bumpWipeEpoch } from '@src/store/generation';

const deps = (fetchFn: typeof fetch): ConnectorDeps => ({
  fetchFn,
  launchAuth: async () => '',
  redirectUri: () => 'https://example.chromiumapp.org/',
});
const jsonRes = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  store.clientIds = { drive: 'client-1', github: 'gh-client-1', gmail: 'client-1' };
  store.tokens = {};
  store.unlocked = true;
});

describe('connector disconnect honesty', () => {
  it('locked vault: throws, tokens remain, nothing claimed disconnected', async () => {
    store.tokens.drive = { accessToken: 'x', refreshToken: 'r' };
    store.unlocked = false;
    const fetchFn = vi.fn(async () => jsonRes({}));
    await expect(disconnectConnector('drive', deps(fetchFn as never))).rejects.toThrow(/NOT disconnected/);
    expect(store.tokens.drive).toBeDefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('unlocked: revokes, removes, reports remote revocation honestly', async () => {
    store.tokens.drive = { accessToken: 'x', refreshToken: 'r' };
    const ok = await disconnectConnector('drive', deps((async () => jsonRes({})) as never));
    expect(ok).toMatchObject({ disconnected: true, revokedRemote: true });
    expect(store.tokens.drive).toBeUndefined();
    store.tokens.gmail = { accessToken: 'x' };
    const unconfirmed = await disconnectConnector('gmail', deps((async () => jsonRes({}, 500)) as never));
    expect(unconfirmed.revokedRemote).toBe(false);
    expect(unconfirmed.note).toContain('not confirmed');
  });
  it('github disconnect is local-only and says so', async () => {
    store.tokens.github = { accessToken: 'x' };
    const res = await disconnectConnector('github', deps((async () => jsonRes({})) as never));
    expect(res.revokedRemote).toBe(false);
    expect(res.note).toContain('github.com/settings/applications');
  });
});

describe('wipe barrier (.25 B)', () => {
  it('connector refresh completing after wipe does not rewrite tokens', async () => {
    store.tokens.drive = {
      accessToken: 'old-token',
      refreshToken: 'r',
      expiresAt: Date.now() - 1000,
      scope: DRIVE_SCOPES.join(' '),
      clientId: 'client-1',
      accountId: 'drive:perm-1',
    };
    let release!: () => void;
    let arrived!: () => void;
    const wait = new Promise<void>(r => (release = r));
    const started = new Promise<void>(r => (arrived = r));
    const fetchFn = async () => {
      arrived();
      await wait;
      return jsonRes({ access_token: 'new-token', expires_in: 3600, scope: DRIVE_SCOPES.join(' ') });
    };
    const read = driveRead('file1', deps(fetchFn as never));
    await started;
    bumpWipeEpoch(); // delete-everything lands while refresh is in flight
    release();
    await expect(read).rejects.toThrow(/invalidated|delete-everything/i);
    expect((store.tokens.drive as { accessToken: string }).accessToken).toBe('old-token');
  });
});

describe('drive/github read redaction + stream cap + binding', () => {
  const driveTokens = {
    accessToken: 'tok',
    refreshToken: 'r',
    expiresAt: Date.now() + 3600_000,
    scope: DRIVE_SCOPES.join(' '),
    clientId: 'client-1',
    accountId: 'drive:perm-1',
  };
  it('driveRead redacts and caps a huge streamed body', async () => {
    store.tokens.drive = driveTokens;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('secret mail a@b.com Bearer abcdefgh12345678\n'));
      },
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('y'.repeat(8192)));
      },
      cancel() {
        cancelled = true;
      },
    });
    grantDriveFiles('drive:perm-1', ['file1']);
    const out = await driveRead('file1', deps((async () => new Response(body)) as never));
    expect(out).not.toContain('a@b.com');
    expect(out).not.toContain('abcdefgh12345678');
    expect(out).toContain('truncated');
    expect(out.length).toBeLessThan(21_000);
    expect(cancelled).toBe(true);
  });
  it('ungranted file id is refused at dispatch (.25 J)', async () => {
    store.tokens.drive = driveTokens;
    clearDriveGrants();
    const fetchFn = vi.fn(async () => new Response('text'));
    await expect(driveRead('arbitrary-id', deps(fetchFn as never))).rejects.toThrow(/drive_search/);
    expect(fetchFn).not.toHaveBeenCalled();
    grantDriveFiles('other-account', ['arbitrary-id']);
    await expect(driveRead('arbitrary-id', deps(fetchFn as never))).rejects.toThrow(/drive_search/);
  });
  it('unbound or other-client tokens are refused before any request', async () => {
    const fetchFn = vi.fn(async () => new Response('text'));
    store.tokens.drive = { ...driveTokens, clientId: 'other-client' };
    await expect(driveRead('file1', deps(fetchFn as never))).rejects.toThrow(/not bound/);
    store.tokens.drive = { accessToken: 'tok', expiresAt: Date.now() + 3600_000, scope: DRIVE_SCOPES.join(' ') };
    await expect(driveRead('file1', deps(fetchFn as never))).rejects.toThrow(/not bound/);
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('githubRepo caps README stream and redacts it', async () => {
    store.tokens.github = {
      accessToken: 'tok',
      expiresAt: Date.now() + 3600_000,
      scope: 'read:user',
      clientId: 'gh-client-1',
      accountId: 'github:42',
    };
    let cancelled = false;
    const readme = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('# Hi\nmail a@b.com\n'));
      },
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('z'.repeat(8192)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchFn = async (url: string) =>
      String(url).endsWith('/readme')
        ? new Response(readme)
        : jsonRes({
            full_name: 'a/b',
            private: false,
            stargazers_count: 1,
            default_branch: 'main',
            description: '',
            updated_at: 'now',
          });
    const out = await githubRepo('a', 'b', deps(fetchFn as never));
    expect(out).not.toContain('a@b.com');
    expect(out).toContain('truncated');
    expect(cancelled).toBe(true);
  });
});

import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it, vi } from 'vitest';

// Token binding + apply allowlists against a fake chrome.storage.
const data: Record<string, unknown> = {};
const listeners: Array<(changes: Record<string, { newValue?: unknown }>) => void> = [];
const area = {
  get: vi.fn(async (keys: string | string[] | null) => {
    if (keys === null) return { ...data };
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter(k => k in data).map(k => [k, data[k]]));
  }),
  set: vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(data, items);
    const changes = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, { newValue: v }]));
    listeners.forEach(l => l(changes));
  }),
  remove: vi.fn(async (key: string) => void delete data[key]),
  onChanged: { addListener: (l: (typeof listeners)[number]) => listeners.push(l) },
};

const loadStore = () => import('../sync');
type SyncStore = Awaited<ReturnType<typeof loadStore>>;
let store: SyncStore;

beforeAll(async () => {
  vi.stubGlobal('chrome', { storage: { local: area } });
  store = await loadStore();
});

const signedIn = () =>
  store.setSyncConfig({
    serverUrl: 'https://sync.example.com',
    email: 'a@example.com',
    token: 'token-0123456789abcdef',
    tokenServerUrl: 'https://sync.example.com',
    tokenEmail: 'a@example.com',
    versions: { memory: 7 },
  });

describe('sync token binding (store)', () => {
  it('server change clears token + versions', async () => {
    await signedIn();
    const next = await store.setSyncConfig({ serverUrl: 'https://other.example.com' });
    expect(next.token).toBe('');
    expect(next.tokenServerUrl).toBe('');
    expect(next.versions).toEqual({});
  });

  it('account change clears token + versions', async () => {
    await signedIn();
    const next = await store.setSyncConfig({ email: 'b@example.com' });
    expect(next.token).toBe('');
    expect(next.versions).toEqual({});
  });

  it('fresh token for a new account resets versions; same account keeps them', async () => {
    await signedIn();
    const switched = await store.setSyncConfig({
      email: 'b@example.com',
      token: 'token-fedcba9876543210',
      tokenServerUrl: 'https://sync.example.com',
      tokenEmail: 'b@example.com',
    });
    expect(switched.token).toBe('token-fedcba9876543210');
    expect(switched.versions).toEqual({});
    await store.setSyncConfig({ versions: { memory: 3 } });
    const relogin = await store.setSyncConfig({
      token: 'token-aaaaaaaaaaaaaaaa',
      tokenServerUrl: 'https://sync.example.com',
      tokenEmail: 'b@example.com',
    });
    expect(relogin.versions).toEqual({ memory: 3 });
  });

  it('legacy unbound token and private server URL are dropped on read', async () => {
    data[store.SYNC_CONFIG_KEY] = {
      serverUrl: 'https://sync.example.com',
      email: 'a@example.com',
      token: 'legacy-token-0123456789',
      deviceId: 'dev-1',
      categories: { vault: true, memory: true, settings: true, history: false },
      versions: {},
    };
    expect((await store.getSyncConfig()).token).toBe('');
    const next = await store.setSyncConfig({ serverUrl: 'https://192.168.1.10' });
    expect(next.serverUrl).toBe('');
    expect(next.token).toBe('');
  });

  it('categories/versions patches are sanitized', async () => {
    const next = await store.setSyncConfig({
      categories: { history: true, evil: true } as never,
      versions: { memory: 2, settings: -1, vault: 1.5 } as never,
    });
    expect(next.categories.history).toBe(true);
    expect(next.categories).not.toHaveProperty('evil');
    expect(next.versions).toEqual({ memory: 2 });
  });
});

describe('applyCategory allowlists (store)', () => {
  it('history cannot overwrite sync config / vault keys', async () => {
    // Local-only workspace: sign out first (.30.1 stale-workspace guard).
    await store.setSyncConfig({ token: '', tokenServerUrl: '', tokenEmail: '' });
    await expect(store.applyCategory('history', JSON.stringify({ 'lt.sync.v1': { token: 'pwned' } }))).rejects.toThrow(
      /history/,
    );
    // Pre-.24 legacy backup: reported honestly as 0 restored, never
    // written into storage as if it were real history.
    const summary = await store.applyCategory('history', JSON.stringify({ 'nb.conversations': [{ id: 'c1' }] }));
    expect(summary).toMatch(/0 conversation\(s\) restored/);
    expect(data['nb.conversations']).toBeUndefined();
  });

  it('history round-trips real IndexedDB conversations, entries and attachments (.24 P0)', async () => {
    await store.setSyncConfig({ token: '', tokenServerUrl: '', tokenEmail: '' });
    const { db, closeDb } = await import('../db');
    const database = await db();
    const at = new Date().toISOString();
    await database.put('conversations', {
      id: 'c-history-1',
      title: 'Synthetic chat',
      createdAt: at,
      updatedAt: at,
      leafId: 'e1',
      owner: 'local-only',
      mode: 'ask',
      tabs: [42],
      status: 'done',
    });
    await database.put('entries', {
      id: 'e1',
      parentId: null,
      conversationId: 'c-history-1',
      at,
      type: 'message',
      message: { role: 'user', parts: [{ type: 'text', text: 'hello history' }] },
    } as never);
    await database.put('blobs', {
      id: 'b1',
      conversationId: 'c-history-1',
      name: 'note.txt',
      mimeType: 'text/plain',
      size: 5,
      data: new Blob(['hello'], { type: 'text/plain' }),
      createdAt: at,
    });

    const collected = (await store.collectCategory('history'))!;
    expect(collected.summary).toMatch(/1 conversation\(s\), 1 entries, 1 attachment/);
    expect(collected.plaintext).toContain('hello history');

    // Delete everything locally, then import: the chat must come back.
    for (const name of ['conversations', 'entries', 'blobs'] as const) await database.clear(name);
    expect(await database.getAll('conversations')).toEqual([]);
    const summary = await store.applyCategory('history', collected.plaintext);
    expect(summary).toMatch(/history: 3 added, 0 unchanged, 0 updated, 0 conflict/);
    const restored = await database.get('conversations', 'c-history-1');
    expect(restored?.title).toBe('Synthetic chat');
    expect(restored?.tabs).toEqual([]); // tab ids are device-local
    const entries = await database.getAllFromIndex('entries', 'conversationId', 'c-history-1');
    expect(JSON.stringify(entries)).toContain('hello history');
    const blob = await database.get('blobs', 'b1');
    expect(await blob!.data.text()).toBe('hello');
    await closeDb();
  });

  it('settings apply drops safety switches', async () => {
    await store.applyCategory(
      'settings',
      JSON.stringify({ profileName: 'Synthetic', allowRemoteScreenshots: true, defaultMode: 'auto' }),
    );
    const settings = data['nb.settings'] as Record<string, unknown>;
    expect(settings.profileName).toBe('Synthetic');
    expect(settings.allowRemoteScreenshots).toBe(false);
    expect(settings.defaultMode).not.toBe('auto');
  });
});

import 'fake-indexeddb/auto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Regression (.25 Phase 1C): a delayed sync response for account A must
// never apply to, or advance the cursor of, account B after a switch.
// Push/pull/decrypt/apply/cursor are bound to the immutable owner +
// generation captured at start; cursors are partitioned by server+account.
// The fetch stub is a synthetic local server: it records which account
// (by bearer token) received every write.
const data: Record<string, unknown> = {};
const sessionData: Record<string, unknown> = {};
const area = (bag: Record<string, unknown>) => ({
  get: vi.fn(async (keys: string | string[] | null) => {
    if (keys === null) return { ...bag };
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter(k => k in bag).map(k => [k, structuredClone(bag[k])]));
  }),
  set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(bag, structuredClone(items))),
  remove: vi.fn(async (keys: string | string[]) => {
    for (const k of Array.isArray(keys) ? keys : [keys]) delete bag[k];
  }),
  clear: vi.fn(async () => {
    for (const k of Object.keys(bag)) delete bag[k];
  }),
  onChanged: { addListener: vi.fn() },
});

const SERVER = 'https://sync.example.com';
const PASS = 'synthetic-sync-passphrase';
const PW = 'synthetic-account-password';

interface Write {
  email: string;
  category: string;
  version: number;
}
let writes: Write[] = [];
let requests: string[] = [];
let blobs = new Map<string, Record<string, unknown>>(); // `${email}|${category}` -> envelope
let gate: { match: (url: string, method: string) => boolean; started: () => void; wait: Promise<void> } | null = null;

function holdNext(match: (url: string, method: string) => boolean) {
  let release!: () => void;
  let started!: () => void;
  const wait = new Promise<void>(r => (release = r));
  const arrived = new Promise<void>(r => (started = r));
  gate = { match, started, wait };
  return { arrived, release };
}

const tokenFor = (email: string) => `token-${email}-0123456789abcdef`;
const emailForToken = (auth: string) => auth.replace('Bearer token-', '').replace('-0123456789abcdef', '');

async function fakeFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const method = init.method ?? 'GET';
  requests.push(`${method} ${url}`);
  const headers = (init.headers ?? {}) as Record<string, string>;
  const email = headers.authorization ? emailForToken(headers.authorization) : '';
  const respond = (): Response => {
    if (url.endsWith('/v1/register') || url.endsWith('/v1/login')) {
      const body = JSON.parse(String(init.body)) as { email: string };
      return Response.json({
        token: tokenFor(body.email),
        email: body.email,
        principalId: `acct-${body.email.split('@')[0]}-12345678`,
      });
    }
    if (url.endsWith('/v1/logout')) return Response.json({});
    const m = url.match(/\/v1\/blobs\/(\w+)$/);
    if (m && method === 'PUT') {
      const env = JSON.parse(String(init.body)) as Record<string, unknown>;
      blobs.set(`${email}|${m[1]}`, env);
      writes.push({ email, category: m[1], version: env.version as number });
      return Response.json({ ok: true });
    }
    if (m && method === 'GET') {
      const env = blobs.get(`${email}|${m[1]}`);
      return env ? Response.json(env) : new Response('{}', { status: 404 });
    }
    return new Response('{}', { status: 404 });
  };
  if (gate && gate.match(url, method)) {
    const g = gate;
    gate = null;
    const response = respond(); // server already answered; delivery is delayed
    g.started();
    await g.wait;
    return response;
  }
  return respond();
}

import type * as SyncClientModule from '../sync-client';
import type * as SyncStoreModule from '@src/store/sync';
import type * as SettingsModule from '@src/store/settings';
type SyncClient = typeof SyncClientModule;
type SyncStore = typeof SyncStoreModule;
type Settings = typeof SettingsModule;
let client: SyncClient;
let store: SyncStore;
let settings: Settings;

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    storage: { local: area(data), session: area(sessionData) },
    alarms: { getAll: vi.fn(async () => []), clear: vi.fn(async () => true) },
    notifications: { getAll: vi.fn(async () => ({})), clear: vi.fn(async () => true) },
    runtime: { getURL: (p: string) => p, id: 'test-extension' },
  });
  vi.stubGlobal('fetch', fakeFetch);
  client = await import('../sync-client');
  store = await import('@src/store/sync');
  settings = await import('@src/store/settings');
});

beforeEach(async () => {
  writes = [];
  requests = [];
  blobs = new Map();
  gate = null;
  for (const k of Object.keys(data)) delete data[k];
  for (const k of Object.keys(sessionData)) delete sessionData[k];
  await settings.settingsStorage.set({ ...settings.DEFAULT_SETTINGS });
  for (const k of Object.keys(data)) if (k !== 'nb.settings') delete data[k];
});

async function signIn(email: string, categories: Record<string, boolean> = { settings: true }) {
  await client.syncAuth('register', SERVER, email, PW);
  await store.setSyncConfig({
    categories: { vault: false, memory: false, settings: false, history: false, ...categories },
  });
}
const instructions = async () => (await settings.settingsStorage.get()).customInstructions;
const setInstructions = (v: string) => settings.settingsStorage.set(s => ({ ...s, customInstructions: v }));

describe('account switch mid-sync (.25 C)', () => {
  it('delayed pull for A is rejected after direct switch to B; B settings + cursor untouched', async () => {
    await signIn('a@example.com');
    await setInstructions('synthetic A');
    await client.syncPush(PASS);
    await store.setSyncConfig({ versions: {} }); // fresh pull for A
    const hold = holdNext((url, method) => method === 'GET' && url.endsWith('/v1/blobs/settings'));
    const pull = client.syncPull(PASS);
    await hold.arrived;
    await signIn('b@example.com'); // direct sign-in switch, no logout first
    await setInstructions('synthetic B');
    expect((await store.getSyncConfig()).versions).toEqual({});
    hold.release();
    await expect(pull).rejects.toThrow(/account changed|stale/i);
    expect(await instructions()).toBe('synthetic B');
    const cfg = await store.getSyncConfig();
    expect(cfg.email).toBe('b@example.com');
    expect(cfg.versions).toEqual({});
  });

  it('cursors are partitioned by account: switching back restores each owner cursor', async () => {
    await signIn('a@example.com');
    await setInstructions('A one');
    await client.syncPush(PASS); // A settings v1
    await signIn('b@example.com');
    expect((await store.getSyncConfig()).versions).toEqual({});
    await setInstructions('B one');
    await client.syncPush(PASS); // B settings v1 (its own partition)
    await client.syncAuth('login', SERVER, 'a@example.com', PW);
    expect((await store.getSyncConfig()).versions).toEqual({ settings: 1 });
    await setInstructions('A two');
    await client.syncPush(PASS); // A settings v2, no collision with B
    expect(writes).toEqual([
      { email: 'a@example.com', category: 'settings', version: 1 },
      { email: 'b@example.com', category: 'settings', version: 1 },
      { email: 'a@example.com', category: 'settings', version: 2 },
    ]);
    await client.syncAuth('login', SERVER, 'b@example.com', PW);
    expect((await store.getSyncConfig()).versions).toEqual({ settings: 1 });
  });

  it('push dispatched to A lands only on A after switch; next category never dispatched', async () => {
    await signIn('a@example.com', { settings: true, memory: true });
    await setInstructions('synthetic A');
    const hold = holdNext((url, method) => method === 'PUT' && url.endsWith('/v1/blobs/memory'));
    const push = client.syncPush(PASS);
    await hold.arrived;
    await signIn('b@example.com', { settings: true, memory: true });
    hold.release();
    await expect(push).rejects.toThrow(/account changed|stale/i);
    // Server-side: the only write went to A under A's token; memory never sent.
    expect(writes).toEqual([{ email: 'a@example.com', category: 'memory', version: 1 }]);
    expect((await store.getSyncConfig()).versions).toEqual({}); // B untouched
    await client.syncAuth('login', SERVER, 'a@example.com', PW);
    // A's own cursor recorded the dispatched write (its partition only).
    expect((await store.getSyncConfig()).versions).toEqual({ memory: 1 });
  });

  it('multi-category pull: switch during second category rejects it, B unchanged', async () => {
    await signIn('a@example.com', { settings: true, memory: true });
    await setInstructions('synthetic A');
    await client.syncPush(PASS); // settings + memory v1 for A
    await store.setSyncConfig({ versions: {} });
    await setInstructions('local before pull');
    const hold = holdNext((url, method) => method === 'GET' && url.endsWith('/v1/blobs/memory'));
    const pull = client.syncPull(PASS);
    await hold.arrived; // settings already applied under A, memory in flight
    await signIn('b@example.com', { settings: true, memory: true });
    await setInstructions('synthetic B');
    hold.release();
    await expect(pull).rejects.toThrow(/account changed|stale/i);
    expect(await instructions()).toBe('synthetic B');
    expect((await store.getSyncConfig()).versions).toEqual({});
  });

  it('logout during pull rejects the late response', async () => {
    await signIn('a@example.com');
    await setInstructions('synthetic A');
    await client.syncPush(PASS);
    await store.setSyncConfig({ versions: {} });
    await setInstructions('local B-less value');
    const hold = holdNext((url, method) => method === 'GET');
    const pull = client.syncPull(PASS);
    await hold.arrived;
    await client.syncLogout();
    hold.release();
    await expect(pull).rejects.toThrow(/account changed|stale/i);
    // .30.9 profile scope: instructions set under A are A's — after
    // logout the local principal reads them blank, never inherited.
    expect(await instructions()).toBe('');
    expect((await store.getSyncConfig()).token).toBe('');
  });

  it('server change during pull rejects the late response', async () => {
    await signIn('a@example.com');
    await setInstructions('synthetic A');
    await client.syncPush(PASS);
    await store.setSyncConfig({ versions: {} });
    await setInstructions('local value');
    const hold = holdNext((url, method) => method === 'GET');
    const pull = client.syncPull(PASS);
    await hold.arrived;
    await store.setSyncConfig({ serverUrl: 'https://other.example.com' });
    hold.release();
    await expect(pull).rejects.toThrow(/account changed|stale/i);
    // .30.9 profile scope: A's instructions stay A's after the
    // server change signs the device out.
    expect(await instructions()).toBe('');
  });

  it('wipe during pull blocks apply and does not resurrect sync config', async () => {
    const { eraseAllLocalData } = await import('../erase-all');
    await signIn('a@example.com');
    await setInstructions('synthetic A');
    await settings.settingsStorage.set(s => ({ ...s, profileName: 'Synthetic Person' }));
    await client.syncPush(PASS);
    await store.setSyncConfig({ versions: {} });
    const hold = holdNext((url, method) => method === 'GET');
    const pull = client.syncPull(PASS);
    await hold.arrived;
    await eraseAllLocalData();
    expect(data).toEqual({});
    hold.release();
    await expect(pull).rejects.toThrow(/account changed|stale|erased|invalidated/i);
    expect(data).toEqual({}); // no settings/sync/inbox resurrection
    // A fresh post-wipe settings write must not resurrect the wiped profile.
    await settings.settingsStorage.set(s => ({ ...s, customInstructions: 'fresh' }));
    const saved = data['nb.settings'] as Record<string, unknown>;
    expect(saved.customInstructions).toBe('fresh');
    expect(saved.profileName).toBe('');
  });

  it('sign-in completing after wipe does not persist a session', async () => {
    const { eraseAllLocalData } = await import('../erase-all');
    const hold = holdNext(url => url.endsWith('/v1/register'));
    const auth = client.syncAuth('register', SERVER, 'a@example.com', PW);
    await hold.arrived;
    await eraseAllLocalData();
    hold.release();
    await expect(auth).rejects.toThrow(/stale|erased|changed|invalidated/i);
    expect(data).toEqual({});
  });
});

describe('stale view revision (.27 P0: displayed A, session B)', () => {
  it('stale revision rejected with zero requests/writes; matching revision accepted', async () => {
    await signIn('a@example.com');
    const viewA = await client.syncIdentityStatus();
    expect(viewA).toMatchObject({ connected: true, authenticatedEmail: 'a@example.com' });
    await signIn('b@example.com'); // second tab signs in as B
    await setInstructions('synthetic local');
    requests = [];
    // The stale A view clicks Push/Pull/etc: every bound op refuses
    // before collecting data or sending a request to B.
    await expect(client.syncPush(PASS, viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncPull(PASS, viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncDeleteAccount(viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncChangePassword('synthetic-new-password', viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncRevokeOthers(viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncSessions(viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncCreateRecovery(PASS, viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncRecoverPassphrase('LT-XXXX', viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncQuarantineRestore(PW, viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncLogout(viewA.revision)).rejects.toThrow(/stale view/);
    await expect(
      client.syncSetCategories({ vault: true, memory: true, settings: true, history: true }, viewA.revision),
    ).rejects.toThrow(/stale view/);
    expect(requests).toEqual([]); // zero requests reached any account
    expect(writes).toEqual([]);
    // B is still signed in, categories untouched by the stale view.
    const cfg = await store.getSyncConfig();
    expect(cfg.email).toBe('b@example.com');
    expect(cfg.token).not.toBe('');
    expect(cfg.categories).toEqual({ vault: false, memory: false, settings: true, history: false });
    // The current view's revision is accepted and writes under B only.
    const viewB = await client.syncIdentityStatus();
    expect(viewB.revision).not.toBe(viewA.revision);
    await client.syncPush(PASS, viewB.revision);
    expect(writes).toEqual([{ email: 'b@example.com', category: 'settings', version: 1 }]);
  });

  it('same email on a different server is a different revision', async () => {
    await signIn('a@example.com');
    const viewA = await client.syncIdentityStatus();
    await client.syncAuth('login', 'https://other.example.com', 'a@example.com', PW);
    await store.setSyncConfig({ categories: { vault: false, memory: false, settings: true, history: false } });
    requests = [];
    await expect(client.syncPush(PASS, viewA.revision)).rejects.toThrow(/stale view/);
    expect(requests).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('logout elsewhere invalidates the old view; missing revision never matches', async () => {
    await signIn('a@example.com');
    const viewA = await client.syncIdentityStatus();
    await client.syncLogout();
    requests = [];
    await expect(client.syncPush(PASS, viewA.revision)).rejects.toThrow(/stale view/);
    await expect(client.syncPush(PASS, '')).rejects.toThrow(/stale view/);
    expect(requests).toEqual([]);
    expect(writes).toEqual([]);
  });
});

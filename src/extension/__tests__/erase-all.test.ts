import 'fake-indexeddb/auto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

// Regression (.24 P0): Delete everything used a storage-key allowlist, so
// the vault, sync/relay/connector configs, fallback config and usage
// ledger survived (GitHub still read as connected). Erase is now a
// wholesale clear; this seeds every sensitive key class — including a
// hypothetical future key — and asserts none survive.
const localData: Record<string, unknown> = {};
const sessionData: Record<string, unknown> = {};
const area = (data: Record<string, unknown>) => ({
  get: vi.fn(async (keys: string | string[] | null) => {
    if (keys === null) return { ...data };
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter(k => k in data).map(k => [k, data[k]]));
  }),
  set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(data, items)),
  remove: vi.fn(async (keys: string | string[]) => {
    for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
  }),
  clear: vi.fn(async () => {
    for (const k of Object.keys(data)) delete data[k];
  }),
  onChanged: { addListener: vi.fn() },
});
const alarms = [{ name: 'lt-watch-w1' }, { name: 'nb-watchdog' }];
const notifications: Record<string, unknown> = { 'notice-1': {}, 'done-c1': {} };

import type { eraseAllLocalData as EraseAllLocalData } from '../erase-all';
import type { closeDb as CloseDb, db as DbFn } from '@src/store/db';
let eraseAllLocalData: typeof EraseAllLocalData;
let closeDb: typeof CloseDb;
let db: typeof DbFn;

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    storage: { local: area(localData), session: area(sessionData) },
    alarms: {
      getAll: vi.fn(async () => alarms),
      clear: vi.fn(async (name: string) => {
        const i = alarms.findIndex(a => a.name === name);
        if (i >= 0) alarms.splice(i, 1);
        return true;
      }),
    },
    notifications: {
      getAll: vi.fn(async () => ({ ...notifications })),
      create: vi.fn(async (id: string) => void (notifications[id] = {})),
      clear: vi.fn(async (id: string) => void delete notifications[id]),
      onClicked: { hasListener: () => true, addListener: vi.fn() },
    },
    permissions: { onAdded: { addListener: vi.fn() } },
    runtime: { getURL: (p: string) => p, id: 'test-extension' },
    sidePanel: { setPanelBehavior: vi.fn(async () => undefined), open: vi.fn(async () => undefined) },
    action: { onClicked: { addListener: vi.fn() }, setBadgeText: vi.fn(async () => undefined) },
    tabs: {
      onRemoved: { addListener: vi.fn() },
      onActivated: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
      get: vi.fn(async () => null),
      update: vi.fn(async () => null),
    },
    windows: { update: vi.fn(async () => null) },
  });
  ({ eraseAllLocalData } = await import('../erase-all'));
  ({ closeDb, db } = await import('@src/store/db'));
});

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

describe('eraseAllLocalData', () => {
  it('removes vault/sync/relay/connector/fallback/ledger and unknown future keys, IDB, alarms, notifications', async () => {
    Object.assign(localData, {
      'lt.vault.v1': { entryNames: ['connector:github:tokens'] },
      'lt.sync.v1': { token: 'secret-token', email: 'a@example.com' },
      'lt.relay.v1': { token: 'relay-secret', url: 'https://relay.example.com' },
      'lt.connector.github.clientId': 'gh-client',
      'lt.connector.gmail.clientId': 'gmail-client',
      'lt.connector.drive.clientId': 'drive-client',
      'lt.connector.googleCalendar.clientId': 'cal-client',
      'lt.model-fallback.v1': { chain: [] },
      'lt.usage-ledger.v1': [{ model: 'm', cost: 1 }],
      'lt.longTermMemory.v1': [{ text: 'fact' }],
      'lt.rememberedConsent.v1': [{ providerId: 'p' }],
      'lt.outcomeJournal.v1': [{ writeId: 'w1' }],
      'lt.watches.v1': [{ id: 'w1' }],
      'lt.watchNotices.v1': [{ id: 'n1' }],
      'lt.notifications.v1': [{ id: 'n2' }],
      'nb.settings': { profileName: 'Synthetic' },
      'nb.keys': { p: 'api-key' },
      'lumatrail-account-card-dismissed': true,
      'lt.future-feature.v9': { anything: 'must also go' },
    });
    Object.assign(sessionData, { 'nb.scope': { tabs: { 1: {} } }, 'nb.live.c1': {}, 'nb.journal.c1': {} });
    const database = await db();
    await database.put('conversations', {
      id: 'c1',
      title: 'secret chat',
      createdAt: '',
      updatedAt: '',
      leafId: null,
      mode: 'ask',
      tabs: [],
      status: 'idle',
    });
    await database.put('shortcuts', { id: 's1', text: 'prompt', pinned: false, updatedAt: '' });

    await eraseAllLocalData();

    expect(localData).toEqual({});
    expect(sessionData).toEqual({});
    expect(await database.getAll('conversations')).toEqual([]);
    expect(await database.getAll('shortcuts')).toEqual([]);
    expect(alarms).toEqual([]);
    expect(notifications).toEqual({});
  });

  it('pending watch completing after wipe creates zero recipes/notices/inbox/alarms (.25 B)', async () => {
    const { newWatch } = await import('@src/lumatrail/watch');
    const { upsertWatch } = await import('@src/store/watches');
    const { runWatchCheck } = await import('../watch-runner');
    const watch = newWatch({
      name: 'Synthetic event',
      url: 'https://example.test/qa',
      condition: { kind: 'text-contains', text: 'arrived' },
      intervalMinutes: 60,
      lifetimeDays: 1,
      maxRuns: 3,
    });
    await upsertWatch(watch);
    alarms.push({ name: `lt-watch-${watch.id}` });
    Object.assign(localData, {
      'lt.vault.v1': { entryNames: ['before-wipe'] },
      'lt.sync.v1': { token: 'secret-token' },
      'lt.relay.v1': { token: 'relay-secret' },
      'lt.usage-ledger.v1': [{ model: 'm' }],
      'lt.model-fallback.v1': { chain: [] },
      'lt.connector.github.clientId': 'gh-client',
    });
    Object.assign(sessionData, { 'nb.scope': { tabs: {} } });
    const database = await db();
    await database.put('conversations', {
      id: 'c-wipe',
      title: 'secret',
      createdAt: '',
      updatedAt: '',
      leafId: null,
      mode: 'ask',
      tabs: [],
      status: 'idle',
    });
    let release!: () => void;
    let arrived!: () => void;
    const wait = new Promise<void>(r => (release = r));
    const started = new Promise<void>(r => (arrived = r));
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async () => {
      arrived();
      await wait;
      return new Response('arrived', { headers: { 'content-type': 'text/plain' } });
    });
    try {
      const run = runWatchCheck(watch.id);
      await started;
      await eraseAllLocalData();
      expect(localData).toEqual({});
      release();
      await run;
    } finally {
      vi.stubGlobal('fetch', originalFetch);
    }
    // Late completion must not repopulate anything.
    expect(localData).toEqual({});
    expect(sessionData).toEqual({});
    expect(alarms).toEqual([]);
    expect(notifications).toEqual({});
    expect(await database.getAll('conversations')).toEqual([]);
  });

  it('partial failure is reported honestly and other stores still clear (.25 B)', async () => {
    Object.assign(localData, { 'lt.vault.v1': { entryNames: ['x'] }, 'nb.settings': { profileName: 'S' } });
    Object.assign(sessionData, { 'nb.scope': {} });
    alarms.push({ name: 'lt-watch-w9' });
    notifications['notice-9'] = {};
    const session = (globalThis as { chrome: { storage: { session: { clear: unknown } } } }).chrome.storage.session;
    const original = session.clear;
    session.clear = vi.fn(async () => {
      throw new Error('session clear exploded');
    });
    try {
      await expect(eraseAllLocalData()).rejects.toThrow(/incomplete|partial/i);
    } finally {
      session.clear = original;
    }
    expect(localData).toEqual({});
    expect(alarms).toEqual([]);
    expect(notifications).toEqual({});
  });
});

describe('queued inbox alert vs real erase (.27 P0)', () => {
  it('alert blocked behind the notifications lock does not return after a successful wipe', async () => {
    const { withNotificationsLock, listNotifications } = await import('@src/store/notifications');
    const { currentWipeEpoch } = await import('@src/store/generation');
    const { notifyUnified } = await import('../notify');
    for (let round = 0; round < 3; round++) {
      localData['lt.notifications.v1'] = [];
      let release!: () => void;
      let entered!: () => void;
      const enteredP = new Promise<void>(r => (entered = r));
      const held = withNotificationsLock(async () => {
        entered();
        await new Promise<void>(r => (release = r));
      });
      await enteredP;
      const epoch = currentWipeEpoch();
      const alert = notifyUnified({
        epoch,
        id: `notice-queued-${round}`,
        kind: 'watch',
        title: 'LumaTrail watch: Aster',
        message: 'INR 499',
      });
      const wipe = eraseAllLocalData(); // bumps epoch, queues on data -> notifications
      release();
      await held;
      await expect(alert).rejects.toThrow(/invalidated by delete-everything/);
      await wipe; // wipe reports success...
      expect(await listNotifications()).toEqual([]); // ...and stays empty
      expect(localData).toEqual({});
      expect(notifications).toEqual({});
    }
  });
});

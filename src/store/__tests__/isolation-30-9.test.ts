import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ownerVisibleTo, principalSwitch, forgetLocalPrincipalCache } from '../principal';
import { sanitizeNotifications, NOTIFICATION_CAP } from '../notifications';
import type { AppNotification } from '../notifications';
import { listMemoryFacts, eraseAllMemoryFacts, memoryKeyForWorkspace } from '../long-term-memory';
import {
  listWatches,
  eraseWatchWorkspace,
  writeWatchNotices,
  listWatchNotices,
  WATCHES_KEY,
  WATCH_NOTICES_KEY,
} from '../watches';
import { collectCategory, setSyncConfig } from '../sync';
import { db } from '../db';
import { putEntry, putRun, patchRun, putBlob, getBlob, deletePrincipalMemory } from '../conversations';
import { createRememberedConsentStore } from '@src/extension/consent-store';
import { scrubVaultValues } from '@src/lumatrail/vault';
import { scrubForModel } from '../vault';
import { settingsStorage } from '../settings';
import { bumpWipeEpoch } from '../generation';

// .30.9 adversarial isolation/secrets regression corpus.

const store = new Map<string, unknown>();
const LOCAL_ID = '11111111-2222-4333-8444-555555555555';
const LOCAL = `local:${LOCAL_ID}`;
const OTHER_LOCAL = 'local:99999999-8888-4777-8666-555555555555';

beforeEach(async () => {
  store.clear();
  forgetLocalPrincipalCache();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string | string[] | null) => {
          if (key === null) return Object.fromEntries([...store].map(([k, v]) => [k, structuredClone(v)]));
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.filter(k => store.has(k)).map(k => [k, structuredClone(store.get(k))]));
        },
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
        },
        clear: async () => store.clear(),
        onChanged: { addListener: vi.fn() },
      },
      session: {
        get: async () => ({}),
        set: async () => undefined,
        remove: async () => undefined,
        onChanged: { addListener: vi.fn() },
      },
    },
    runtime: { getURL: (p: string) => p, id: 'test' },
    notifications: {
      create: vi.fn(async () => 'id'),
      clear: vi.fn(async () => true),
      onClicked: { addListener: vi.fn() },
    },
  });
  store.set('lt.localPrincipal.v1', LOCAL_ID);
  const database = await db();
  for (const name of ['conversations', 'entries', 'blobs', 'runs'] as const) await database.clear(name);
});

const conversation = (id: string, owner: string) => ({
  id,
  title: `chat ${id}`,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  leafId: null,
  owner,
  mode: 'ask' as const,
  tabs: [],
  status: 'done' as const,
});

describe('principal visibility + switch (.30.9)', () => {
  it('local-only is not a wildcard over exact locals', () => {
    expect(ownerVisibleTo(OTHER_LOCAL, 'local-only')).toBe(false);
    expect(ownerVisibleTo(OTHER_LOCAL, LOCAL)).toBe(false);
    expect(ownerVisibleTo(LOCAL, LOCAL)).toBe(true);
    expect(ownerVisibleTo('local-only', LOCAL)).toBe(true); // legacy claim semantics
    expect(ownerVisibleTo('local-only', 'sync:https://s|acct:x-12345678')).toBe(false);
  });
  it('account -> pending is a switch; pending -> account backfill is not', () => {
    const account = {
      token: 't',
      serverUrl: 'https://s',
      email: 'a@x',
      tokenServerUrl: 'https://s',
      tokenEmail: 'a@x',
      principalId: 'acct-a-12345678',
      tokenPrincipalId: 'acct-a-12345678',
    };
    const pending = {
      token: 't',
      serverUrl: 'https://s',
      email: 'a@x',
      tokenServerUrl: 'https://s',
      tokenEmail: 'a@x',
      principalId: '',
      tokenPrincipalId: '',
    };
    expect(principalSwitch(account, pending)).toBe(true);
    expect(principalSwitch(pending, account)).toBe(false);
  });
});

describe('notifications dedupe/cap per owner (.30.9)', () => {
  const note = (id: string, owner: string): AppNotification => ({
    id,
    owner,
    kind: 'watch',
    title: 't',
    message: 'm',
    at: 1,
    read: false,
  });
  it('same id under two owners is two records', () => {
    const out = sanitizeNotifications([note('same', 'a'), note('same', 'b'), note('same', 'a')]);
    expect(out).toHaveLength(2);
  });
  it('cap is per owner, flood does not evict another principal', () => {
    const many = Array.from({ length: NOTIFICATION_CAP + 20 }, (_, i) => note(`a-${i}`, 'a'));
    const out = sanitizeNotifications([note('b-1', 'b'), ...many]);
    expect(out.filter(n => n.owner === 'b')).toHaveLength(1);
    expect(out.filter(n => n.owner === 'a')).toHaveLength(NOTIFICATION_CAP);
  });
});

describe('claim-once race + erase legacy (.30.9)', () => {
  it('concurrent local principals: only one inherits legacy memory', async () => {
    store.set(memoryKeyForWorkspace('local-only'), [
      {
        id: 'f1',
        text: 'legacy fact',
        source: 'user-entered',
        scope: 'global',
        createdAt: 1,
        approvedAt: 1,
        expiresAt: Date.now() + 100000000,
        version: 1,
      },
    ]);
    const [a, b] = await Promise.all([
      listMemoryFacts('local:aaaaaaaa-1111-4111-8111-111111111111'),
      listMemoryFacts('local:bbbbbbbb-2222-4222-8222-222222222222'),
    ]);
    expect(a.length + b.length).toBe(1);
  });
  it('erase exact local removes legacy memory/watch/notices; nothing resurrects', async () => {
    store.set(memoryKeyForWorkspace('local-only'), [
      {
        id: 'f1',
        text: 'legacy fact',
        source: 'user-entered',
        scope: 'global',
        createdAt: 1,
        approvedAt: 1,
        expiresAt: Date.now() + 100000000,
        version: 1,
      },
    ]);
    await eraseAllMemoryFacts(LOCAL);
    expect(await listMemoryFacts(LOCAL)).toEqual([]);
    store.set(WATCHES_KEY, [{ id: 'w1', name: 'legacy watch' }]);
    store.set(WATCH_NOTICES_KEY, [{ id: 'n1', watchId: 'w1', kind: 'triggered', detail: 'x', at: 1, read: false }]);
    await eraseWatchWorkspace(LOCAL);
    expect(await listWatches(LOCAL)).toEqual([]);
    expect(await listWatchNotices(LOCAL)).toEqual([]);
  });
  it('watch notices for foreign/unknown watches are dropped', async () => {
    await writeWatchNotices(
      [{ id: 'n1', watchId: 'unknown-watch', kind: 'triggered', detail: 'x', at: 1, read: false } as never],
      LOCAL,
    );
    expect(await listWatchNotices(LOCAL)).toEqual([]);
  });
});

describe('signed-out backup exact partition (.30.9)', () => {
  it('history collects exact local + legacy claim, never another local; foreign blob excluded', async () => {
    await setSyncConfig({ token: '', tokenServerUrl: '', tokenEmail: '' });
    const database = await db();
    await database.put('conversations', conversation('c-own', LOCAL) as never);
    await database.put('conversations', conversation('c-other', OTHER_LOCAL) as never);
    await database.put('conversations', conversation('c-legacy', 'local-only') as never);
    await database.put('blobs', {
      id: 'b-foreign',
      conversationId: 'c-own',
      owner: OTHER_LOCAL,
      name: 'secret.txt',
      mimeType: 'text/plain',
      size: 6,
      data: new Blob(['secret']),
      createdAt: '',
    } as never);
    const collected = await collectCategory('history');
    expect(collected?.plaintext).toContain('c-own');
    expect(collected?.plaintext).toContain('c-legacy');
    expect(collected?.plaintext).not.toContain('c-other');
    expect(collected?.plaintext).not.toContain('b-foreign');
  });
  it('memory backup reads the exact local partition', async () => {
    await setSyncConfig({ token: '', tokenServerUrl: '', tokenEmail: '' });
    store.set(memoryKeyForWorkspace(LOCAL), [
      {
        id: 'f1',
        text: 'exact local fact',
        source: 'user-entered',
        scope: 'global',
        createdAt: 1,
        approvedAt: 1,
        expiresAt: Date.now() + 100000000,
        version: 1,
      },
    ]);
    const collected = await collectCategory('memory');
    expect(collected?.plaintext).toContain('exact local fact');
  });
});

describe('entry/run/blob owner-bound writes (.30.9)', () => {
  it('putEntry cannot move another conversation entry', async () => {
    const database = await db();
    await database.put('conversations', conversation('c1', LOCAL) as never);
    await database.put('conversations', conversation('c2', LOCAL) as never);
    await database.put('entries', {
      id: 'e1',
      parentId: null,
      conversationId: 'c1',
      at: '',
      type: 'message',
      message: { role: 'user', parts: [] },
    } as never);
    await expect(
      putEntry({
        id: 'e1',
        parentId: null,
        conversationId: 'c2',
        at: '',
        type: 'message',
        message: { role: 'user', parts: [] },
      } as never),
    ).rejects.toThrow(/different conversation/);
  });
  it('putRun spoof/foreign refused; patchRun owner immutable', async () => {
    const database = await db();
    await database.put('conversations', conversation('c1', LOCAL) as never);
    await database.put('conversations', conversation('c-foreign', OTHER_LOCAL) as never);
    const run = { conversationId: 'c1', runId: 'r1', status: 'running', startedAt: '', steering: [] } as never;
    expect(await putRun({ ...(run as object), owner: OTHER_LOCAL } as never)).toBe(false);
    expect(await putRun({ ...(run as object), conversationId: 'c-foreign' } as never)).toBe(false);
    expect(await putRun(run)).toBe(true);
    const patched = await patchRun('c1', () => ({ owner: OTHER_LOCAL, status: 'done' }) as never);
    expect(patched?.owner).toBe(LOCAL);
    expect(await patchRun('c-foreign', () => ({ status: 'done' }) as never)).toBeUndefined();
  });
  it('blob owner immutable and getBlob foreign-blind; deletePrincipalMemory orphans', async () => {
    const database = await db();
    await database.put('conversations', conversation('c1', LOCAL) as never);
    await putBlob({
      id: 'b1',
      conversationId: 'c1',
      name: 'a.txt',
      mimeType: 'text/plain',
      size: 1,
      data: new Blob(['x']),
      createdAt: '',
    });
    expect((await getBlob('b1'))?.owner).toBe(LOCAL);
    await database.put('blobs', {
      id: 'b-foreign',
      conversationId: '',
      owner: OTHER_LOCAL,
      name: 's.txt',
      mimeType: 'text/plain',
      size: 1,
      data: new Blob(['s']),
      createdAt: '',
    } as never);
    expect(await getBlob('b-foreign')).toBeUndefined();
    await database.put('blobs', {
      id: 'b-orphan',
      conversationId: 'gone',
      owner: LOCAL,
      name: 'o.txt',
      mimeType: 'text/plain',
      size: 1,
      data: new Blob(['o']),
      createdAt: '',
    } as never);
    await deletePrincipalMemory(LOCAL);
    expect(await database.get('blobs', 'b-orphan')).toBeUndefined();
    expect(await database.get('blobs', 'b-foreign')).toBeDefined();
  });
});

describe('consent + vault + profile (.30.9)', () => {
  it('save crossing a wipe does not resurrect the grant', async () => {
    const backing = new Map<string, unknown>();
    let releaseSet!: () => void;
    const gate = new Promise<void>(r => (releaseSet = r));
    let firstSet = true;
    const consent = createRememberedConsentStore({
      get: async key => ({ [key]: backing.get(key) }),
      set: async items => {
        if (firstSet) {
          firstSet = false;
          await gate;
        }
        for (const [k, v] of Object.entries(items)) backing.set(k, v);
      },
      remove: async key => void backing.delete(key),
    });
    const grant = {
      providerId: 'p',
      model: 'm',
      endpoint: 'https://x',
      dataClasses: ['page-text'],
      remembered: true,
      grantedAt: Date.now(),
      expiresAt: Date.now() + 100000,
    } as never;
    const saving = consent.save(grant);
    await new Promise(r => setTimeout(r, 10));
    bumpWipeEpoch();
    releaseSet();
    await saving;
    expect(await consent.list()).toEqual([]);
  });
  it('vault scrub covers base64/hex/spaced; locked scrub fails closed', () => {
    const value = 'hunter2-secret';
    const b64 = btoa(value);
    const hex = [...new TextEncoder().encode(value)].map(b => b.toString(16).padStart(2, '0')).join('');
    const out = scrubVaultValues(`a ${value} b ${b64} c ${hex} d ${[...value].join(' ')}`, { k: value });
    expect(out.text).not.toContain(value);
    expect(out.text).not.toContain(b64);
    expect(out.text).not.toContain(hex);
    expect(() => scrubForModel('anything')).toThrow(/locked/);
  });
  it('profile/customInstructions are principal-scoped and preserved per principal', async () => {
    await setSyncConfig({ token: '', tokenServerUrl: '', tokenEmail: '' });
    await settingsStorage.set(s => ({ ...s, profileName: 'Local Name', customInstructions: 'local instructions' }));
    expect((await settingsStorage.get()).profileName).toBe('Local Name');
    await setSyncConfig({
      token: 't',
      serverUrl: 'https://sync.example',
      email: 'a@example.test',
      tokenServerUrl: 'https://sync.example',
      tokenEmail: 'a@example.test',
      principalId: 'acct-a-12345678',
      tokenPrincipalId: 'acct-a-12345678',
    } as never);
    const asA = await settingsStorage.get();
    expect(asA.profileName).toBe('');
    expect(asA.customInstructions).toBe('');
    await settingsStorage.set(s => ({ ...s, profileName: 'A Name' }));
    await setSyncConfig({ token: '', tokenServerUrl: '', tokenEmail: '' });
    const backLocal = await settingsStorage.get();
    expect(backLocal.profileName).toBe('Local Name');
    expect(backLocal.customInstructions).toBe('local instructions');
  });
  it('desktop notification for a foreign owner stays in-app only', async () => {
    const { notifyUnified } = await import('@src/extension/notify');
    const create = globalThis.chrome.notifications.create as ReturnType<typeof vi.fn>;
    create.mockClear();
    const result = await notifyUnified({
      id: 'foreign-note-1',
      kind: 'watch',
      title: 'Foreign title',
      message: 'Foreign message',
      owner: OTHER_LOCAL,
    });
    expect(result.desktop).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });
});

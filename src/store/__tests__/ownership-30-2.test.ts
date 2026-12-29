import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendEntry,
  claimQuarantinedConversations,
  createConversation,
  getConversation,
  getEntries,
  listConversations,
  purgePrincipalConversations,
  discardQuarantinedConversations,
  sealedConversationCount,
  updateConversation,
} from '../conversations';
import { db } from '../db';
import { addNotification, listNotifications } from '../notifications';
import { memoryWorkspaceForOwner, setSyncConfig } from '../sync';
import { eraseWatchWorkspace, listWatches, upsertWatch } from '../watches';
import { newWatch, validateWatchInput } from '@src/lumatrail/watch';

// .30.2 immutable principal ownership (Codex .30.1 owner/card/recreate
// probes): owner at creation, every read filtered, legacy quarantined,
// same-email recreation inherits nothing, delete purges one principal.

const store = new Map<string, unknown>();
beforeEach(async () => {
  store.clear();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string | string[] | null) => {
          if (key === null) return Object.fromEntries([...store].map(([k, v]) => [k, structuredClone(v)]));
          const keys = Array.isArray(key) ? key : [key];
          return Object.fromEntries(keys.map(k => [k, structuredClone(store.get(k))]));
        },
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
        },
        clear: async () => store.clear(),
      },
    },
    notifications: { create: async () => 'n', clear: async () => true },
  });
  const database = await db();
  for (const name of ['conversations', 'entries', 'runs', 'blobs'] as const) await database.clear(name);
});

const SERVER = 'https://sync.example';
const wsA = memoryWorkspaceForOwner(SERVER, 'a@example.test', 'acct-a-12345678');
const wsB = memoryWorkspaceForOwner(SERVER, 'b@example.test', 'acct-b-12345678');
const wsA2 = memoryWorkspaceForOwner(SERVER, 'a@example.test', 'acct-a2-12345678');
const signIn = (email: string, principalId: string) =>
  setSyncConfig({
    serverUrl: SERVER,
    email,
    token: 'token-0123456789abcdef',
    tokenServerUrl: SERVER,
    tokenEmail: email,
    principalId,
    tokenPrincipalId: principalId,
  });
const signOut = () =>
  setSyncConfig({ token: '', tokenServerUrl: '', tokenEmail: '', principalId: '', tokenPrincipalId: '' });

describe('conversation ownership (.30.2)', () => {
  it('A creates, B cannot list/search/open/read/append; A-B-A intact; local separate', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    const a = await createConversation({ mode: 'ask', title: 'A marker chat' });
    expect(a.owner).toBe(wsA);
    await appendEntry(a.id, {
      type: 'message',
      message: { role: 'user', parts: [{ type: 'text', text: 'A secret marker' }] },
    });
    // Owner is immutable through patches.
    await updateConversation(a.id, { owner: wsB } as never);
    expect((await getConversation(a.id))?.owner).toBe(wsA);

    await signIn('b@example.test', 'acct-b-12345678');
    expect(await listConversations()).toEqual([]);
    expect(await listConversations('marker')).toEqual([]);
    expect(await getConversation(a.id)).toBeUndefined();
    expect(await getEntries(a.id)).toEqual([]);
    await expect(
      appendEntry(a.id, { type: 'message', message: { role: 'user', parts: [{ type: 'text', text: 'x' }] } }),
    ).rejects.toThrow();
    // Positive control: B's own data is visible to B.
    const b = await createConversation({ mode: 'ask', title: 'B chat' });
    expect((await listConversations()).map(c => c.id)).toEqual([b.id]);

    await signIn('a@example.test', 'acct-a-12345678');
    expect((await listConversations()).map(c => c.id)).toEqual([a.id]);
    expect(JSON.stringify(await getEntries(a.id))).toContain('A secret marker');

    await signOut();
    expect(await listConversations()).toEqual([]);
    const local = await createConversation({ mode: 'ask', title: 'Local chat' });
    expect(local.owner).toMatch(/^local:/);
    await signIn('a@example.test', 'acct-a-12345678');
    expect((await listConversations()).map(c => c.id)).toEqual([a.id]);
  });

  it('unowned legacy is sealed for every principal: claim/discard disabled (.30.3 P0-01)', async () => {
    const database = await db();
    const at = new Date().toISOString();
    await database.put('conversations', {
      id: 'legacy-1',
      title: 'Legacy chat',
      createdAt: at,
      updatedAt: at,
      leafId: null,
      mode: 'ask',
      tabs: [],
      status: 'idle',
    } as never);
    await signIn('a@example.test', 'acct-a-12345678');
    expect(await listConversations()).toEqual([]);
    expect(await getConversation('legacy-1')).toBeUndefined();
    expect(await sealedConversationCount()).toBe(1);
    await expect(claimQuarantinedConversations()).rejects.toThrow(/sealed/);
    await signIn('b@example.test', 'acct-b-12345678');
    expect(await listConversations()).toEqual([]);
    expect(await listConversations('Legacy')).toEqual([]);
    expect(await getConversation('legacy-1')).toBeUndefined();
    expect(await getEntries('legacy-1')).toEqual([]);
    await expect(claimQuarantinedConversations()).rejects.toThrow(/sealed/);
    await expect(discardQuarantinedConversations()).rejects.toThrow(/sealed/);
    await signIn('a@example.test', 'acct-a-12345678');
    expect(await listConversations()).toEqual([]);
    await expect(claimQuarantinedConversations()).rejects.toThrow(/sealed/);
    expect(await sealedConversationCount()).toBe(1);
  });

  it('same-email recreation inherits no conversation, watch or notification', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    const a = await createConversation({ mode: 'ask', title: 'A chat' });
    const valid = validateWatchInput({
      name: 'Widget',
      url: 'https://example.test/widget',
      condition: { kind: 'price-below', threshold: 700, currency: 'INR' },
      intervalMinutes: 15,
      lifetimeDays: 2,
      maxRuns: 20,
    });
    if (!valid.ok) throw new Error(valid.error);
    await upsertWatch(newWatch(valid.input, Date.now(), 'watch-a'));
    await addNotification({ id: 'notice-a', kind: 'watch', title: 'A alert', message: 'x' });
    expect(await listWatches()).toHaveLength(1);
    expect(await listNotifications()).toHaveLength(1);

    // Deleted + re-registered with the same email: new principal.
    await signIn('a@example.test', 'acct-a2-12345678');
    expect(wsA2).not.toBe(wsA);
    expect(await listConversations()).toEqual([]);
    expect(await getConversation(a.id)).toBeUndefined();
    expect(await listWatches()).toEqual([]);
    expect(await listNotifications()).toEqual([]);
  });

  it('delete principal purges only that principal', async () => {
    await signIn('a@example.test', 'acct-a-12345678');
    await createConversation({ mode: 'ask', title: 'A chat' });
    await signIn('b@example.test', 'acct-b-12345678');
    const b = await createConversation({ mode: 'ask', title: 'B chat' });
    expect(await purgePrincipalConversations(wsA)).toBe(1);
    expect((await listConversations()).map(c => c.id)).toEqual([b.id]);
    await eraseWatchWorkspace(wsA);
  });
});

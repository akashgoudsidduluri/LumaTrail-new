import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newWatch, validateWatchInput, WATCH_MAX_BYTES, WATCH_MAX_COUNT } from '@src/lumatrail/watch';
import type { WatchRecipe } from '@src/lumatrail/watch';
import { listWatchNotices, listWatches, upsertWatch, WATCHES_KEY } from '@src/store/watches';
import {
  checkWatchManually,
  deleteWatchAndNotices,
  clearAllWatchData,
  handleWatchRequest,
  readWatchBody,
  runWatchCheck,
  serializedWatchMutation,
  syncWatchAlarms,
  watchAlarmName,
  WATCH_MANUAL_CHECK_MIN_MS,
} from '../watch-runner';
import { pickActivePageTab } from '../watch-tabs';

const store = new Map<string, unknown>();
const alarms = new Map<string, { when?: number; delayInMinutes?: number; periodInMinutes?: number }>();
const notifications: string[] = [];

function installChrome(withNotifications = true) {
  (globalThis as Record<string, unknown>).chrome = {
    storage: {
      local: {
        get: async (key: string | string[] | null) =>
          key === null
            ? Object.fromEntries(store)
            : Array.isArray(key)
              ? Object.fromEntries(key.map(k => [k, store.get(k)]))
              : { [key]: store.get(key) },
        set: async (obj: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
        },
        remove: async (key: string) => void store.delete(key),
      },
    },
    alarms: {
      create: async (name: string, info: object) => void alarms.set(name, info),
      clear: async (name: string) => void alarms.delete(name),
      getAll: async () => [...alarms.keys()].map(name => ({ name })),
      onAlarm: { addListener: () => undefined },
    },
    runtime: { getURL: (p: string) => `chrome-extension://x${p}` },
    ...(withNotifications
      ? {
          notifications: {
            create: async (id: string) => void notifications.push(id),
            onClicked: { addListener: () => undefined },
          },
        }
      : {}),
  };
}

const make = (id: string, over: Partial<WatchRecipe> = {}): WatchRecipe => {
  const valid = validateWatchInput({
    name: id,
    url: 'https://example.com/product',
    condition: { kind: 'price-below', threshold: 700, currency: 'INR' },
    intervalMinutes: 15,
    lifetimeDays: 2,
    maxRuns: 20,
  });
  if (!valid.ok) throw new Error(valid.error);
  return { ...newWatch(valid.input, Date.now(), id), ...over };
};

const respond = (
  body: string,
  status = 200,
  url = 'https://example.com/product',
  headers: Record<string, string> = {},
) =>
  vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? (name === 'content-type' ? 'text/html' : null) },
    text: async () => body,
  }));

beforeEach(() => {
  store.clear();
  alarms.clear();
  notifications.length = 0;
  installChrome();
});
afterEach(() => vi.unstubAllGlobals());

describe('scheduler', () => {
  it('one-shot alarm at nextRunAt; repeated sync never postpones; overdue at now; orphans cleared', async () => {
    const now = Date.now();
    const future = make('future', { nextRunAt: now + 3_600_000 });
    const overdue = make('overdue', { nextRunAt: now - 1000 });
    await upsertWatch(future);
    await upsertWatch(overdue);
    alarms.set('lt-watch-ghost', { when: now });
    alarms.set('other-alarm', { when: now });
    await syncWatchAlarms(now);
    expect(alarms.get(watchAlarmName('future'))).toEqual({ when: now + 3_600_000 });
    expect(alarms.get(watchAlarmName('overdue'))).toEqual({ when: now });
    expect(alarms.has('lt-watch-ghost')).toBe(false);
    expect(alarms.has('other-alarm')).toBe(true);
    await syncWatchAlarms(now + 60_000);
    expect(alarms.get(watchAlarmName('future'))).toEqual({ when: now + 3_600_000 });
  });
  it('non-active clears alarm; terminal transition alerts once', async () => {
    const expired = make('old', { expiresAt: Date.now() - 1 });
    await upsertWatch(expired);
    alarms.set(watchAlarmName('old'), { when: Date.now() });
    await syncWatchAlarms();
    expect(alarms.has(watchAlarmName('old'))).toBe(false);
    expect((await listWatches())[0].state).toBe('expired');
    expect((await listWatchNotices()).map(n => n.kind)).toEqual(['expired']);
    await syncWatchAlarms();
    expect(await listWatchNotices()).toHaveLength(1);
  });
});

describe('checks, alerts, serialization', () => {
  it('trigger alerts + notice + notification, stays active, next run scheduled', async () => {
    vi.stubGlobal('fetch', respond('<body>Price ₹649</body>'));
    await upsertWatch(make('w1'));
    const checked = await runWatchCheck('w1');
    expect(checked).toMatchObject({ state: 'active', lastStatus: 'triggered', runs: 1 });
    expect(checked!.nextRunAt).toBeGreaterThan(Date.now());
    expect((await listWatchNotices()).map(n => n.kind)).toEqual(['triggered']);
    expect(notifications).toHaveLength(1);
    expect(alarms.has(watchAlarmName('w1'))).toBe(true);
  });

  it('.24 deleting a watch removes its notices and unified alerts', async () => {
    vi.stubGlobal('fetch', respond('<body>Price ₹649</body>'));
    await upsertWatch(make('wdel'));
    await runWatchCheck('wdel');
    expect(await listWatchNotices()).toHaveLength(1);
    const inbox = store.get('lt.notifications.v1') as Array<{ id: string }>;
    expect(inbox).toHaveLength(1);
    const result = await deleteWatchAndNotices('wdel');
    expect(result).toEqual({ deleted: true, noticesRemoved: 1 });
    expect(await listWatches()).toHaveLength(0);
    expect(await listWatchNotices()).toHaveLength(0);
    expect(store.get('lt.notifications.v1')).toEqual([]);
    expect(alarms.has(watchAlarmName('wdel'))).toBe(false);
  });
  it('notice saved even without notifications permission', async () => {
    installChrome(false);
    vi.stubGlobal('fetch', respond('<body>Price ₹649</body>'));
    await upsertWatch(make('w1'));
    await runWatchCheck('w1');
    expect((await listWatchNotices()).map(n => n.kind)).toEqual(['triggered']);
  });
  it('blocked twice: alert, auto-pause, alarm cleared', async () => {
    vi.stubGlobal('fetch', respond('denied', 403));
    await upsertWatch(make('w1'));
    await runWatchCheck('w1');
    expect((await listWatchNotices()).map(n => n.kind)).toEqual(['blocked']);
    const second = await runWatchCheck('w1');
    expect(second).toMatchObject({ state: 'paused', pauseReason: 'blocked' });
    expect(alarms.has(watchAlarmName('w1'))).toBe(false);
    expect((await listWatchNotices()).map(n => n.kind)).toEqual(['blocked', 'blocked']);
  });
  it('error alerts only at second consecutive failure', async () => {
    vi.stubGlobal('fetch', respond('boom', 500));
    await upsertWatch(make('w1'));
    await runWatchCheck('w1');
    expect(await listWatchNotices()).toHaveLength(0);
    await runWatchCheck('w1');
    expect((await listWatchNotices()).map(n => n.kind)).toEqual(['error']);
    await runWatchCheck('w1');
    expect(await listWatchNotices()).toHaveLength(1);
  });
  it('concurrent checks for one watch run once; concurrent mutations lose nothing', async () => {
    const fetchMock = respond('<body>Price ₹949</body>');
    vi.stubGlobal('fetch', fetchMock);
    await upsertWatch(make('w1'));
    const [a, b] = await Promise.all([runWatchCheck('w1'), runWatchCheck('w1')]);
    expect(a?.runs).toBe(1);
    expect(b?.runs).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await Promise.all([
      serializedWatchMutation(watches => ({ watches: [...watches, make('w2')], result: undefined })),
      serializedWatchMutation(watches => ({ watches: [...watches, make('w3')], result: undefined })),
    ]);
    expect((await listWatches()).map(w => w.id).sort()).toEqual(['w1', 'w2', 'w3']);
  });
  it('check completing after storage wipe creates no recipe/notice/inbox/alarm (.25 B)', async () => {
    let release!: () => void;
    let arrived!: () => void;
    const wait = new Promise<void>(r => (release = r));
    const started = new Promise<void>(r => (arrived = r));
    vi.stubGlobal('fetch', async () => {
      arrived();
      await wait;
      return {
        ok: true,
        status: 200,
        url: 'https://example.com/product',
        headers: { get: () => 'text/html' },
        text: async () => '<body>Price ₹649</body>',
      };
    });
    await upsertWatch(make('wwipe'));
    const run = runWatchCheck('wwipe');
    await started;
    store.clear(); // wipe bypasses the watch queue
    alarms.clear();
    release();
    await run;
    expect(await listWatches()).toEqual([]);
    expect(await listWatchNotices()).toEqual([]);
    expect(store.get('lt.notifications.v1')).toBeUndefined();
    expect(store.has(WATCHES_KEY)).toBe(false);
    expect(notifications).toEqual([]);
    expect([...alarms.keys()]).toEqual([]);
  });
  it('delete-all clears watches, alarms and notices', async () => {
    vi.stubGlobal('fetch', respond('<body>Price ₹649</body>'));
    await upsertWatch(make('w1'));
    await runWatchCheck('w1');
    expect([...store.keys()].some(k => k.startsWith('lt.watches.'))).toBe(true); // exact local partition (.30.8)
    await clearAllWatchData();
    expect(await listWatches()).toEqual([]);
    expect(await listWatchNotices()).toEqual([]);
    expect([...alarms.keys()].filter(k => k.startsWith('lt-watch-'))).toEqual([]);
  });
});

describe('active tab picker', () => {
  const tab = (tabId: number, over = {}) => ({
    tabId,
    url: `https://example.com/${tabId}`,
    title: `t${tabId}`,
    active: false,
    ...over,
  });
  it('stored order [A,B] with B active picks B; panel tab excluded; binding respected', () => {
    expect(pickActivePageTab([tab(1), tab(2, { active: true })])?.tabId).toBe(2);
    expect(
      pickActivePageTab([tab(1, { url: 'chrome-extension://x/sidepanel.html', active: true }), tab(2)])?.tabId,
    ).toBe(2);
    expect(pickActivePageTab([tab(1, { active: true }), tab(2)], 2)?.tabId).toBe(2);
    expect(pickActivePageTab([tab(1), tab(2)])).toBeNull();
    expect(pickActivePageTab([])).toBeNull();
    expect(
      pickActivePageTab([tab(1, { active: true, lastAccessed: 10 }), tab(2, { active: true, lastAccessed: 99 })])
        ?.tabId,
    ).toBe(2);
  });
});

describe('SSRF redirects, streaming cap, manual rate limit, Settings route', () => {
  it('manual redirects: public hop followed, private/metadata/downgrade/loop refused without fetching them', async () => {
    await upsertWatch(make('w1'));
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string): Promise<Record<string, unknown>> => {
        calls.push(url);
        if (url === 'https://example.com/product')
          return {
            ok: false,
            status: 302,
            url,
            headers: { get: (n: string) => (n === 'location' ? 'https://example.com/final' : null) },
            body: { cancel: async () => undefined },
            text: async () => '',
          };
        return {
          ok: true,
          status: 200,
          url,
          headers: { get: () => 'text/html' },
          text: async () => '<body>Price ₹649</body>',
        };
      }),
    );
    expect((await runWatchCheck('w1'))?.lastStatus).toBe('triggered');
    expect(calls).toEqual(['https://example.com/product', 'https://example.com/final']);

    for (const target of [
      'http://127.0.0.1:2375/version',
      'http://169.254.169.254/latest/meta-data/',
      'http://192.168.1.1/admin',
      'http://metadata.google.internal/',
      'http://example.com/final', // https -> http downgrade
      'https://user:pass@example.com/final',
    ]) {
      await upsertWatch(make('w1')); // fresh: two blocked checks would auto-pause it
      calls.length = 0;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string): Promise<Record<string, unknown>> => {
          calls.push(url);
          return {
            ok: false,
            status: 302,
            url,
            headers: { get: (n: string) => (n === 'location' ? target : null) },
            body: { cancel: async () => undefined },
            text: async () => '',
          };
        }),
      );
      const checked = await runWatchCheck('w1');
      expect(checked?.lastStatus, target).toBe('blocked');
      expect(calls, target).toEqual(['https://example.com/product']); // target never fetched
    }
  });
  it('opaque redirect (Chrome manual mode): refused outright, never followed', async () => {
    // Chrome returns type 'opaqueredirect', status 0, no Location for
    // redirect:'manual' — the destination is unverifiable, and following
    // would GET every intermediate hop (possibly private/metadata)
    // before any final-URL check. The runner must not follow at all:
    // exactly one fetch, honest blocked, no body read, never triggered
    // even though the hidden final page would have matched.
    await upsertWatch(make('w1'));
    const calls: Array<{ url: string; redirect?: string }> = [];
    let bodyRead = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { redirect?: string }): Promise<Record<string, unknown>> => {
        calls.push({ url, redirect: init?.redirect });
        return {
          ok: false,
          status: 0,
          type: 'opaqueredirect',
          url,
          headers: { get: () => null },
          body: { cancel: async () => undefined },
          text: async () => {
            bodyRead = true;
            return '<body>Price \u20b9649</body>';
          },
        };
      }),
    );
    const checked = await runWatchCheck('w1');
    expect(checked?.lastStatus).toBe('blocked');
    expect(checked?.history.at(-1)?.detail).toContain('hid the redirect destination');
    expect(checked?.history.at(-1)?.detail).toContain('Watch the final URL directly');
    expect(calls).toEqual([{ url: 'https://example.com/product', redirect: 'manual' }]);
    expect(bodyRead).toBe(false);
    // Second opaque block auto-pauses (blocked policy), so a redirecting
    // watch does not retry forever.
    const again = await runWatchCheck('w1');
    expect(again?.state).toBe('paused');
    expect(again?.pauseReason).toBe('blocked');
    expect(calls).toHaveLength(2);
  });
  it('streaming body cap: reader cancelled at cap, truncated absence is uncertain', async () => {
    let cancelled = false;
    const chunk = new TextEncoder().encode('x'.repeat(100_000));
    const response = {
      body: {
        getReader: () => ({
          read: async () => ({ done: false, value: chunk }),
          cancel: async () => void (cancelled = true),
        }),
      },
      text: async () => {
        throw new Error('text() must not be used when a stream exists');
      },
    } as unknown as Response;
    const { body, truncated } = await readWatchBody(response);
    expect(truncated).toBe(true);
    expect(cancelled).toBe(true);
    expect(body.length).toBeLessThanOrEqual(WATCH_MAX_BYTES);

    await upsertWatch(
      make('w1', {
        condition: { kind: 'text-lacks', text: 'Operational' },
        extract: 'text',
        absenceProof: undefined,
      }),
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => ({
        ok: true,
        status: 200,
        url,
        headers: { get: () => 'text/html' },
        body: {
          getReader: () => {
            let sent = false;
            return {
              read: async () =>
                sent
                  ? { done: true }
                  : ((sent = true),
                    {
                      done: false,
                      value: new TextEncoder().encode(`<body>${'y'.repeat(WATCH_MAX_BYTES + 10)}</body>`),
                    }),
              cancel: async () => undefined,
            };
          },
        },
        text: async () => '',
      })),
    );
    expect((await runWatchCheck('w1'))?.lastStatus).toBe('uncertain');
  });
  it('manual check rate-limited to one per minute; scheduled checks exempt', async () => {
    const fetchMock = respond('<body>Price ₹949</body>');
    vi.stubGlobal('fetch', fetchMock);
    await upsertWatch(make('w1'));
    const t0 = Date.now();
    expect((await checkWatchManually('w1', t0)).rateLimited).toBeUndefined();
    const limited = await checkWatchManually('w1', t0 + 1000);
    expect(limited.rateLimited).toBe(true);
    expect(limited.retryAfterMs).toBe(WATCH_MANUAL_CHECK_MIN_MS - 1000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await runWatchCheck('w1', t0 + 2000); // alarm/first-check path not limited
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await checkWatchManually('w1', t0 + WATCH_MANUAL_CHECK_MIN_MS + 3000)).rateLimited).toBeUndefined();
  });
  it('Settings route: create/pause/resume/delete/clear-notices through the queue; cap refuses, never evicts', async () => {
    vi.stubGlobal('fetch', respond('<body>Price ₹949</body>'));
    const input = {
      name: 'via settings',
      url: 'https://example.com/product',
      condition: { kind: 'price-below' as const, threshold: 700, currency: 'INR' },
      intervalMinutes: 60,
      lifetimeDays: 7,
      maxRuns: 100,
    };
    const created = await handleWatchRequest({ op: 'create', input });
    expect(created.ok).toBe(true);
    expect(created.watch?.runs).toBe(1); // first check ran in the worker
    const id = created.watch!.id;
    expect((await handleWatchRequest({ op: 'pause', id })).watch?.state).toBe('paused');
    expect((await handleWatchRequest({ op: 'resume', id })).watch?.state).toBe('active');
    expect((await handleWatchRequest({ op: 'check', id })).rateLimited).toBe(true);
    // SSRF input refused by the worker even if a UI skipped validation.
    expect((await handleWatchRequest({ op: 'create', input: { ...input, url: 'http://127.0.0.1/admin' } })).ok).toBe(
      false,
    );
    // Fill to the cap: next create errors and the oldest watch survives.
    for (let i = (await listWatches()).length; i < WATCH_MAX_COUNT; i++) await upsertWatch(make(`fill-${i}`));
    const refused = await handleWatchRequest({ op: 'create', input: { ...input, name: 'one too many' } });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain('Nothing was removed');
    expect((await listWatches()).some(w => w.id === id)).toBe(true);
    expect(await listWatches()).toHaveLength(WATCH_MAX_COUNT);
    expect((await handleWatchRequest({ op: 'delete', id })).ok).toBe(true);
    expect((await listWatches()).some(w => w.id === id)).toBe(false);
    expect(alarms.has(watchAlarmName(id))).toBe(false);
    expect((await handleWatchRequest({ op: 'clear-notices' })).ok).toBe(true);
    expect((await handleWatchRequest({ op: 'bogus' })).ok).toBe(false);
  });
});

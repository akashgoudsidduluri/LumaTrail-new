import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addNotification,
  clearNotifications,
  listNotifications,
  markNotificationsRead,
  NOTIFICATIONS_KEY,
  removeNotificationsByIdPrefix,
  withNotificationsLock,
} from '../notifications';
import { bumpWipeEpoch, currentWipeEpoch } from '../generation';

const store = new Map<string, unknown>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: async (key: string) => {
          await new Promise(r => setTimeout(r, 1));
          return { [key]: structuredClone(store.get(key)) };
        },
        set: async (obj: Record<string, unknown>) => {
          await new Promise(r => setTimeout(r, 1));
          for (const [k, v] of Object.entries(obj)) store.set(k, structuredClone(v));
        },
        remove: async (key: string) => void store.delete(key),
      },
    },
  });
});

describe('transactional notifications (.25 H)', () => {
  it('5 simultaneous inserts all survive', async () => {
    await Promise.all(
      [1, 2, 3, 4, 5].map(i =>
        addNotification({ id: `n${i}`, kind: 'task-finished', title: `t${i}`, message: 'm', at: i }),
      ),
    );
    expect((await listNotifications()).map(n => n.id).sort()).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
  });
  it('mark-read racing an insert loses neither', async () => {
    await addNotification({ id: 'a', kind: 'watch', title: 'a', message: 'm', at: 1 });
    await Promise.all([
      markNotificationsRead(['a']),
      addNotification({ id: 'b', kind: 'watch', title: 'b', message: 'm', at: 2 }),
    ]);
    const rows = await listNotifications();
    expect(rows.map(n => n.id).sort()).toEqual(['a', 'b']);
    expect(rows.find(n => n.id === 'a')?.read).toBe(true);
  });
});

describe('queued alert vs delete-everything (.27 P0)', () => {
  const holdLock = async () => {
    let release!: () => void;
    let entered!: () => void;
    const enteredP = new Promise<void>(r => (entered = r));
    const held = withNotificationsLock(async () => {
      entered();
      await new Promise<void>(r => (release = r));
    });
    await enteredP;
    return { held, release: () => release() };
  };
  it('add blocked behind the lock, wipe, release: rejected, inbox empty (x3)', async () => {
    for (let round = 0; round < 3; round++) {
      store.clear();
      const { held, release } = await holdLock();
      const epoch = currentWipeEpoch();
      // Queued behind the held lock, exactly like the watch alert in
      // the review probe; the wipe barrier bumps, then its clear queues
      // behind the add (erase holds the inbox lock across clear+verify).
      const add = addNotification({ id: `watch-${round}`, kind: 'watch', title: 't', message: 'm', at: round }, epoch);
      bumpWipeEpoch();
      const wipe = withNotificationsLock(async () => {
        await chrome.storage.local.remove(NOTIFICATIONS_KEY);
      });
      release();
      await held;
      await expect(add).rejects.toThrow(/invalidated by delete-everything/);
      await wipe;
      expect(await listNotifications()).toEqual([]);
      expect(store.has(NOTIFICATIONS_KEY)).toBe(false);
    }
  });
  it('stale mark-read / remove / clear queued behind the lock do not recreate the inbox', async () => {
    await addNotification({ id: 'a', kind: 'watch', title: 'a', message: 'm', at: 1 });
    const epoch = currentWipeEpoch();
    const { held, release } = await holdLock();
    const mark = markNotificationsRead(['a'], epoch);
    const remove = removeNotificationsByIdPrefix('a', epoch);
    const clear = clearNotifications(epoch);
    bumpWipeEpoch();
    store.delete(NOTIFICATIONS_KEY); // the wipe's wholesale clear
    release();
    await held;
    await Promise.all([mark, remove, clear]);
    expect(store.has(NOTIFICATIONS_KEY)).toBe(false);
    expect(await listNotifications()).toEqual([]);
  });
  it('current-epoch add still commits after waiting behind the lock', async () => {
    const { held, release } = await holdLock();
    const add = addNotification({ id: 'fresh', kind: 'watch', title: 't', message: 'm', at: 1 }, currentWipeEpoch());
    release();
    await held;
    await expect(add).resolves.toMatchObject({ deduped: false });
    expect((await listNotifications()).map(n => n.id)).toEqual(['fresh']);
  });
});

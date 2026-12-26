import { beforeEach, describe, expect, it, vi } from 'vitest';
import { addNotification, listNotifications, markNotificationsRead } from '../notifications';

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

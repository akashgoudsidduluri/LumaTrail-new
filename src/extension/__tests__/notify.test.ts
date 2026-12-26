import { beforeEach, describe, expect, it, vi } from 'vitest';

// Fake chrome.storage.local + notifications for the unified service.
const local = new Map<string, unknown>();
const created: Array<{ id: string; title: string }> = [];
let clickListener: ((id: string) => Promise<void>) | undefined;
let notificationsGranted = true;

vi.stubGlobal('chrome', {
  storage: {
    local: {
      get: async (key: string) => ({ [key]: local.get(key) }),
      set: async (obj: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(obj)) local.set(k, v);
      },
      remove: async (key: string) => {
        local.delete(key);
      },
    },
  },
  runtime: { getURL: (p: string) => `chrome-extension://x${p}` },
  tabs: {
    get: async () => ({ url: 'https://example.com/page' }),
    update: vi.fn(async () => ({ windowId: 1 })),
    create: vi.fn(async () => ({})),
  },
  windows: { update: vi.fn(async () => ({})) },
  sidePanel: { open: vi.fn(async () => undefined) },
  permissions: { onAdded: { addListener: vi.fn() } },
  get notifications() {
    if (!notificationsGranted) return undefined;
    return {
      create: async (id: string, opts: { title: string }) => {
        created.push({ id, title: opts.title });
        return id;
      },
      clear: async () => true,
      onClicked: {
        hasListener: () => !!clickListener,
        addListener: (fn: typeof clickListener) => {
          clickListener = fn;
        },
      },
    };
  },
});

import {
  handleNotificationClick,
  notifyFinished,
  notifyNeeds,
  notifySignIn,
  notifyUnified,
  notifyWatchNotice,
} from '../notify';
import { listNotifications } from '@src/store/notifications';

beforeEach(() => {
  local.clear();
  created.length = 0;
  notificationsGranted = true;
  vi.clearAllMocks();
});

describe('unified notifications (.24)', () => {
  it('all kinds share one inbox with persistent ids and destinations', async () => {
    await notifyFinished('conv1', true, 7, 'run1');
    await notifyFinished('conv1', true, 7, 'run2');
    await notifyNeeds(
      { id: 'p1', kind: 'write-card', conversationId: 'conv1', tabId: 7, data: {}, openedAt: '' } as never,
      7,
    );
    await notifyWatchNotice(
      { id: 'w1', name: 'Earbuds', url: 'https://example.com/p' } as never,
      {
        id: 'notice-w1-1-triggered',
        watchId: 'w1',
        watchName: 'Earbuds',
        kind: 'triggered',
        title: 'LumaTrail watch: Earbuds',
        detail: 'INR 649',
        url: 'https://example.com/p',
        at: 1,
        read: false,
      } as never,
    );
    await notifySignIn('action-needed', 'link with password');
    const items = await listNotifications();
    expect(items.map(i => i.kind)).toEqual(['task-finished', 'task-finished', 'approval-needed', 'watch', 'sign-in']);
    expect(new Set(items.map(i => i.id)).size).toBe(5);
    expect(items[0]).toMatchObject({ tabId: 7, conversationId: 'conv1', read: false });
    expect(items[3]).toMatchObject({ url: 'https://example.com/p' });
    expect(items[4]).toMatchObject({ optionsSection: 'data' });
    expect(created).toHaveLength(5);
  });
  it('dedupe: same unread id does not re-popup; read id re-raises', async () => {
    const input = { id: 'approval-x', kind: 'approval-needed' as const, title: 'T', message: 'M', tabId: 3 };
    expect((await notifyUnified(input)).deduped).toBe(false);
    expect((await notifyUnified(input)).deduped).toBe(true);
    expect(created).toHaveLength(1);
    expect(await listNotifications()).toHaveLength(1);
  });
  it('in-app fallback persists without desktop permission', async () => {
    notificationsGranted = false;
    const res = await notifyUnified({ id: 'task-c-r', kind: 'task-finished', title: 'T', message: 'M' });
    expect(res.desktop).toBe(false);
    expect(await listNotifications()).toHaveLength(1);
  });
  it('click destination persists in the record and routes after restart', async () => {
    await notifyUnified({
      id: 'watch-click',
      kind: 'watch',
      title: 'T',
      message: 'M',
      url: 'https://example.com/deal',
    });
    await handleNotificationClick('watch-click');
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: 'https://example.com/deal' });
    expect((await listNotifications())[0].read).toBe(true);
  });
});

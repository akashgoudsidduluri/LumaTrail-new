// Unified in-app alerts (.24): task/approval/watch/sign-in notifications
// from the shared inbox, plus any legacy watch notices not yet mirrored
// there. This is the fallback when desktop notifications are not granted.
import { useEffect, useState } from 'react';
import { clearWatchNotices, listWatchNotices, markWatchNoticesRead, WATCH_NOTICES_KEY } from '@src/store/watches';
import type { WatchNotice } from '@src/lumatrail/watch';
import {
  clearNotifications,
  listNotifications,
  markNotificationsRead,
  NOTIFICATIONS_KEY,
} from '@src/store/notifications';
import type { AppNotification } from '@src/store/notifications';

interface Row {
  id: string;
  label: string;
  read: boolean;
  url?: string;
  optionsSection?: string;
  tabId?: number;
}

export function WatchNotices() {
  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => {
    const load = () =>
      void Promise.all([
        listNotifications().catch(() => [] as AppNotification[]),
        listWatchNotices().catch(() => [] as WatchNotice[]),
      ]).then(([alerts, watchNotices]) => {
        const mirrored = new Set(alerts.map(a => a.id));
        const unified: Row[] = alerts.map(a => ({
          id: a.id,
          label: `${a.title}: ${a.message}`,
          read: a.read,
          url: a.url,
          optionsSection: a.optionsSection,
          tabId: a.tabId,
        }));
        const legacy: Row[] = watchNotices
          .filter(n => !mirrored.has(n.id))
          .map(n => ({
            id: n.id,
            label: `${n.watchName} (${n.kind}): ${n.detail}`,
            read: n.read,
            url: n.url,
          }));
        setRows([...unified, ...legacy].slice(-20));
      });
    load();
    const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && (WATCH_NOTICES_KEY in changes || NOTIFICATIONS_KEY in changes)) load();
    };
    chrome.storage.onChanged.addListener(listener);
    return () => chrome.storage.onChanged.removeListener(listener);
  }, []);
  const unread = rows.filter(n => !n.read);
  const shown = [...rows].reverse().slice(0, 5);
  if (!shown.length) return null;
  const open = (row: Row) => {
    void markNotificationsRead([row.id]).catch(() => undefined);
    void markWatchNoticesRead([row.id]).catch(() => undefined);
    if (row.tabId !== undefined) void chrome.tabs.update(row.tabId, { active: true }).catch(() => undefined);
    else if (row.url) void chrome.tabs.create({ url: row.url });
    else if (row.optionsSection)
      void chrome.tabs.create({ url: chrome.runtime.getURL(`/options.html#${row.optionsSection}`) });
  };
  return (
    <div className="flex flex-col gap-1 border-b border-nb-border/60 px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <strong>Alerts{unread.length ? ` (${unread.length} unread)` : ''}</strong>
        <span className="flex-1" />
        {unread.length ? (
          <button
            type="button"
            className="underline"
            onClick={() =>
              void Promise.all([markNotificationsRead(), markWatchNoticesRead()]).then(() =>
                setRows(rows.map(r => ({ ...r, read: true }))),
              )
            }>
            Mark read
          </button>
        ) : null}
        <button
          type="button"
          className="underline"
          onClick={() => void Promise.all([clearNotifications(), clearWatchNotices()]).then(() => setRows([]))}>
          Clear
        </button>
      </div>
      {shown.map(row => (
        <div key={row.id} className="flex items-center gap-2">
          <span className={`flex-1 ${row.read ? 'opacity-60' : ''}`}>
            {row.read ? '' : '● '}
            {row.label}
          </span>
          {row.url || row.optionsSection || row.tabId !== undefined ? (
            <button type="button" className="underline" onClick={() => open(row)}>
              Open
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

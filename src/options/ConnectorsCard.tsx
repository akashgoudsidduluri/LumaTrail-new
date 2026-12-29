// Settings → Data → Connectors: Calendar/Gmail/Drive Google PKCE and
// GitHub device flow. BYO client IDs (free, no secrets); tokens vault-only.
import { useCallback, useEffect, useState } from 'react';
import { SettingsCard } from './SettingsCard';
import { CONNECTOR_REGISTRY } from '@src/lumatrail/connectors';
import { CONNECTOR_REQUEST } from '@src/ui/protocol';
interface Status {
  ok: boolean;
  clientId?: string;
  connected?: boolean;
  redirectUri?: string;
  error?: string;
  statuses?: Record<string, { clientId: string; connected: boolean }>;
  deviceCode?: string;
  userCode?: string;
  verificationUri?: string;
  pending?: boolean;
  note?: string;
  disconnected?: boolean;
}
export function ConnectorsCard() {
  const [ids, setIds] = useState<Record<string, string>>({});
  const [conn, setConn] = useState<Record<string, boolean>>({});
  const [redirectUri, setRedirectUri] = useState('');
  const [note, setNote] = useState('');
  const [gh, setGh] = useState<{ deviceCode: string; userCode: string; verificationUri: string } | null>(null);
  const send = async (op: string, extra: Record<string, unknown> = {}): Promise<Status> =>
    ((await chrome.runtime.sendMessage({ type: CONNECTOR_REQUEST, op, ...extra }).catch(() => null)) as Status) ?? {
      ok: false,
      error: 'No response from extension worker',
    };
  const refresh = useCallback(async () => {
    const s = await send('status');
    if (s.ok) {
      setIds({
        calendar: s.clientId ?? '',
        gmail: s.statuses?.gmail.clientId ?? '',
        drive: s.statuses?.drive.clientId ?? '',
        github: s.statuses?.github.clientId ?? '',
      });
      setConn({
        calendar: !!s.connected,
        gmail: !!s.statuses?.gmail.connected,
        drive: !!s.statuses?.drive.connected,
        github: !!s.statuses?.github.connected,
      });
      setRedirectUri(s.redirectUri ?? '');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- send is stable per render scope
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const connect = async (id: string) => {
    setNote('Opening sign-in…');
    if (id !== 'github') {
      const g = await chrome.permissions.request({ permissions: ['identity'] }).catch(() => false);
      if (!g) {
        setNote('Identity permission not granted; nothing connected.');
        return;
      }
    }
    if (id === 'github') {
      const s = await send('github-start', { clientId: ids.github });
      if (s.ok && s.deviceCode) {
        setGh({ deviceCode: s.deviceCode, userCode: s.userCode ?? '', verificationUri: s.verificationUri ?? '' });
        setNote(`Open ${s.verificationUri} and enter code ${s.userCode}, then tap Finish GitHub sign-in.`);
      } else setNote(`Not connected: ${s.error ?? 'failed'}`);
      return;
    }
    const s =
      id === 'calendar'
        ? await send('calendar-connect', { clientId: ids.calendar })
        : await send('connect', { kind: id, clientId: ids[id] });
    setNote(
      s.ok ? `Connected ${id}. Check its box on the consent card to use it.` : `Not connected: ${s.error ?? 'failed'}`,
    );
    await refresh();
  };
  const finishGh = async () => {
    if (!gh) return;
    const s = await send('github-poll', { deviceCode: gh.deviceCode });
    setNote(
      s.ok
        ? s.pending
          ? 'Still waiting for GitHub approval…'
          : 'Connected github. Check its consent box to use it.'
        : `Not connected: ${s.error ?? 'failed'}`,
    );
    if (s.ok && !s.pending) setGh(null);
    await refresh();
  };
  const disconnect = async (id: string) => {
    const s = id === 'calendar' ? await send('calendar-disconnect') : await send('disconnect', { kind: id });
    setNote(s.ok ? (s.note ?? `Disconnected ${id}; local tokens removed.`) : `Disconnect failed: ${s.error ?? ''}`);
    await refresh();
  };
  return (
    <SettingsCard
      title="Connectors (experimental)"
      description="Experimental — known limits remain (broad Drive scope, GitHub read:user cannot read private repos); do not rely on these yet. Each connector needs its own consent with exact scopes; a model approval never covers a connector. Unlock the vault first — tokens are stored only encrypted there."
      className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2">
        {CONNECTOR_REGISTRY.map(c => (
          <li key={c.id} className="rounded-lg border border-nb-border px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{c.name}</span>
              <span className="text-sm text-nb-muted">
                {conn[c.id]
                  ? 'Connected'
                  : ids[c.id]
                    ? 'Configured — not connected'
                    : 'Not configured — add your OAuth client ID'}
              </span>
            </div>
            <p className="text-sm">{c.purpose}</p>
            <p className="text-sm text-nb-muted">
              Scopes: {c.scopes.join(', ')}. Never: {c.never.join('; ')}.
            </p>
            <p className="text-sm text-nb-muted">{c.disabledReason}</p>
            <label className="mt-2 block text-sm">
              Your {c.id === 'github' ? 'GitHub' : 'Google'} OAuth client ID (no secret)
              <input
                className="mt-1 w-full rounded border border-nb-border bg-transparent px-2 py-1"
                value={ids[c.id] ?? ''}
                onChange={e => setIds({ ...ids, [c.id]: e.target.value })}
                placeholder={c.id === 'github' ? 'Ov23li…' : '1234567890-abc.apps.googleusercontent.com'}
              />
            </label>
            {c.id !== 'github' && redirectUri ? (
              <p className="text-sm text-nb-muted">
                Authorized redirect URI: <code>{redirectUri}</code>
              </p>
            ) : null}
            <div className="mt-2 flex gap-2">
              <button className="rounded border border-nb-border px-3 py-1" onClick={() => void connect(c.id)}>
                {conn[c.id] ? 'Reconnect' : 'Connect'} {c.name.split(' ')[0]}
              </button>
              {conn[c.id] ? (
                <button className="rounded border border-nb-border px-3 py-1" onClick={() => void disconnect(c.id)}>
                  Disconnect & revoke
                </button>
              ) : null}
              {c.id === 'github' && gh ? (
                <button className="rounded border border-nb-border px-3 py-1" onClick={() => void finishGh()}>
                  Finish GitHub sign-in
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {note ? <p className="text-sm">{note}</p> : null}
    </SettingsCard>
  );
}

// Settings → Data → Connectors. Google Calendar is real: bring your own
// OAuth client ID (free, no secret, PKCE), tokens vault-encrypted,
// busy/free only. Gmail/Drive remain honest roadmap entries.
import { useEffect, useState } from 'react';
import { SettingsCard } from './SettingsCard';
import { CONNECTOR_REGISTRY } from '@src/lumatrail/connectors';
import { CONNECTOR_REQUEST } from '@src/ui/protocol';

interface Status { ok: boolean; clientId?: string; connected?: boolean; redirectUri?: string; error?: string }

export function ConnectorsCard() {
  const [clientId, setClientId] = useState('');
  const [connected, setConnected] = useState(false);
  const [redirectUri, setRedirectUri] = useState('');
  const [note, setNote] = useState('');
  const send = async (op: string, extra: Record<string, unknown> = {}): Promise<Status> =>
    ((await chrome.runtime.sendMessage({ type: CONNECTOR_REQUEST, op, ...extra }).catch(() => null)) as Status) ?? { ok: false, error: 'No response from extension worker' };
  const refresh = async () => {
    const r = await send('calendar-status');
    if (r.ok) { setClientId(r.clientId ?? ''); setConnected(!!r.connected); setRedirectUri(r.redirectUri ?? ''); }
  };
  useEffect(() => { void refresh(); }, []);
  const connect = async () => {
    setNote('Opening Google sign-in…');
    const granted = await chrome.permissions.request({ permissions: ['identity'] }).catch(() => false);
    if (!granted) { setNote('Identity permission was not granted; nothing connected.'); return; }
    const r = await send('calendar-connect', { clientId });
    setNote(r.ok ? 'Connected. Ask LumaTrail if you are free; check the calendar box on the consent card.' : `Not connected: ${r.error ?? 'failed'}`);
    await refresh();
  };
  const disconnect = async () => {
    const r = await send('calendar-disconnect');
    setNote(r.ok ? 'Disconnected and revoked; local tokens removed.' : `Disconnect failed: ${r.error ?? ''}`);
    await refresh();
  };
  return (
    <SettingsCard
      title="Connectors"
      description="Each connector needs its own consent with exact scopes; a model approval never covers a connector."
      className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2">
        {CONNECTOR_REGISTRY.map(c => (
          <li key={c.id} className="rounded-lg border border-nb-border px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium">{c.name}</span>
              <span className="text-sm text-nb-muted">
                {c.id === 'calendar' ? (connected ? 'Connected (busy/free only)' : clientId ? 'Configured — not connected' : 'Not configured — add your OAuth client ID') : 'Roadmap — not implemented'}
              </span>
            </div>
            <p className="text-sm">{c.purpose}</p>
            <p className="text-sm text-nb-muted">Scopes it may ever request: {c.scopes.join(', ')}. Never: {c.never.join('; ')}.</p>
            <p className="text-sm text-nb-muted">{c.disabledReason}</p>
            {c.id === 'calendar' ? (
              <div className="mt-2 flex flex-col gap-2">
                <label className="text-sm">Your Google OAuth client ID (no secret — PKCE; setup: docs/CONNECTORS-GOOGLE.md)
                  <input className="mt-1 w-full rounded border border-nb-border bg-transparent px-2 py-1" value={clientId}
                    onChange={e => setClientId(e.target.value)} placeholder="1234567890-abc.apps.googleusercontent.com" />
                </label>
                {redirectUri ? <p className="text-sm text-nb-muted">Authorized redirect URI for your Google Cloud client: <code>{redirectUri}</code></p> : null}
                <p className="text-sm text-nb-muted">Unlock the vault first — tokens are stored only encrypted there. The model sees busy blocks only, and only when the consent card calendar box is checked.</p>
                <div className="flex gap-2">
                  <button className="rounded border border-nb-border px-3 py-1" onClick={() => void connect()}>{connected ? 'Reconnect' : 'Connect Google Calendar'}</button>
                  {connected ? <button className="rounded border border-nb-border px-3 py-1" onClick={() => void disconnect()}>Disconnect & revoke</button> : null}
                </div>
                {note ? <p className="text-sm">{note}</p> : null}
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </SettingsCard>
  );
}

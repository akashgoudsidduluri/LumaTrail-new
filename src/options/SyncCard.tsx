// Settings → Data → Sync & backup. E2E encrypted: server stores
// ciphertext only; sync passphrase never leaves this device and is
// different from the account password.
import { useEffect, useState } from 'react';
import { SettingsCard } from './SettingsCard';
import { SYNC_REQUEST } from '@src/ui/protocol';
import { SYNC_CATEGORIES } from '@src/lumatrail/sync';
import type { SyncCategory } from '@src/lumatrail/sync';

interface SyncSession { id: string; deviceLabel: string; createdAt: number; lastSeenAt: number; current: boolean }
interface Reply { ok: boolean; error?: string; done?: string[]; text?: string; serverUrl?: string; email?: string; connected?: boolean; categories?: Record<SyncCategory, boolean>; versions?: Partial<Record<SyncCategory, number>>; googleClientId?: string; methods?: { google: { configured: boolean }; magicLink: { configured: boolean; reason?: string } }; sessions?: SyncSession[]; revoked?: number; recoveryKey?: string; passphrase?: string }

export function SyncCard() {
  const [serverUrl, setServerUrl] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [connected, setConnected] = useState(false);
  const [categories, setCategories] = useState<Record<SyncCategory, boolean>>({ vault: true, memory: true, settings: true, history: false });
  const [note, setNote] = useState('');
  const [googleClientId, setGoogleClientId] = useState('');
  const [magicCode, setMagicCode] = useState('');
  const [methodsNote, setMethodsNote] = useState('');
  const [sessions, setSessions] = useState<SyncSession[]>([]);
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [shownRecoveryKey, setShownRecoveryKey] = useState('');
  const send = async (op: string, extra: Record<string, unknown> = {}): Promise<Reply> =>
    ((await chrome.runtime.sendMessage({ type: SYNC_REQUEST, op, ...extra }).catch(() => null)) as Reply) ?? { ok: false, error: 'No response from worker' };
  const refresh = async () => {
    const r = await send('status');
    if (r.ok) { setServerUrl(r.serverUrl ?? ''); setEmail(r.email ?? ''); setConnected(!!r.connected); if (r.categories) setCategories(r.categories); if (r.googleClientId) setGoogleClientId(r.googleClientId); }
  };
  useEffect(() => { void refresh(); }, []);
  const act = async (label: string, op: string, extra: Record<string, unknown> = {}) => {
    const r = await send(op, extra);
    setNote(r.ok ? `${label} done${r.done?.length ? ': ' + r.done.join(', ') : ''}` : `${label} failed: ${r.error ?? ''}`);
    await refresh();
    return r;
  };
  const toggle = async (c: SyncCategory, on: boolean) => {
    const next = { ...categories, [c]: on };
    setCategories(next);
    await send('categories', { categories: next });
  };
  const download = async () => {
    const r = await act('Backup export', 'export', { passphrase });
    if (!r.ok || !r.text) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([r.text], { type: 'application/json' }));
    a.download = 'lumatrail-backup.json';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const upload = async (file: File) => act('Backup import', 'import', { passphrase, text: await file.text() });
  const input = 'w-full rounded border border-nb-border bg-transparent px-2 py-1';
  return (
    <SettingsCard title="Sync & encrypted backup"
      description="Cross-device, end-to-end encrypted. The server stores ciphertext only — never plaintext, never your sync passphrase. History sync is off unless you opt in."
      className="flex flex-col gap-2">
      <label className="text-sm">Sync server URL<input className={input} value={serverUrl} onChange={e => setServerUrl(e.target.value)} placeholder="https://your-sync.example.com" /></label>
      <label className="text-sm">Account email<input className={input} value={email} onChange={e => setEmail(e.target.value)} /></label>
      <label className="text-sm">Account password (auth only, cannot decrypt)<input type="password" className={input} value={password} onChange={e => setPassword(e.target.value)} /></label>
      <div className="flex gap-2">
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Register', 'register', { serverUrl, email, password })}>Register</button>
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Login', 'login', { serverUrl, email, password })}>Login</button>
        <span className="text-sm text-nb-muted">{connected ? 'Signed in' : 'Not signed in'}</span>
      </div>

      <label className="text-sm">Google OAuth client ID (your own, free; must match the server GOOGLE_CLIENT_ID)
        <input className={input} value={googleClientId} onChange={e => setGoogleClientId(e.target.value)} placeholder="…apps.googleusercontent.com" /></label>
      <div className="flex flex-wrap gap-2">
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Google sign-in', 'google-login', { serverUrl, clientId: googleClientId })}>Sign in with Google</button>
        <button className="rounded border border-nb-border px-3 py-1" onClick={async () => {
          const r = await send('methods', { serverUrl });
          setMethodsNote(r.ok && r.methods
            ? `Google ${r.methods.google.configured ? 'configured' : 'not configured on server'} · Magic link ${r.methods.magicLink.configured ? 'configured' : 'disabled — ' + (r.methods.magicLink.reason ?? 'SMTP not configured')}`
            : `Methods failed: ${r.error ?? ''}`);
        }}>Check sign-in methods</button>
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Magic link', 'magic-link', { serverUrl, email })}>Email me a magic link</button>
      </div>
      {methodsNote ? <p className="text-sm text-nb-muted">{methodsNote}</p> : null}
      <div className="flex flex-wrap gap-2">
        <input aria-label="Magic link code" className={input} value={magicCode} onChange={e => setMagicCode(e.target.value)} placeholder="Magic-link code from email" />
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Magic-link sign-in', 'magic-consume', { code: magicCode })}>Use code</button>
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Logout', 'logout')}>Logout this device</button>
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => {
          if (window.confirm('Delete sync account and all synced ciphertext on the server? Local data stays.')) void act('Delete account', 'delete-account');
        }}>Delete sync account</button>
      </div>
      <div className="flex flex-wrap gap-2">
        <button className="rounded border border-nb-border px-3 py-1" onClick={async () => {
          const r = await send('sessions');
          if (r.ok) setSessions(r.sessions ?? []); else setNote(`Sessions failed: ${r.error ?? ''}`);
        }}>List signed-in devices</button>
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Revoke other devices', 'revoke-others')}>Revoke other devices</button>
      </div>
      {sessions.map(s => (
        <div key={s.id} className="flex flex-wrap items-center gap-2 text-sm">
          <span>{s.deviceLabel || 'Device'} · since {new Date(s.createdAt).toLocaleString()} · last seen {new Date(s.lastSeenAt).toLocaleString()}{s.current ? ' · this device' : ''}</span>
          {!s.current ? (
            <button className="rounded border border-nb-border px-2 py-0.5" onClick={async () => { await act('Revoke device', 'revoke-session', { id: s.id }); setSessions(sessions.filter(x => x.id !== s.id)); }}>Revoke</button>
          ) : null}
        </div>
      ))}
      <div className="flex flex-wrap gap-2">
        <button className="rounded border border-nb-border px-3 py-1" onClick={async () => {
          const r = await act('Recovery key', 'recovery-create', { passphrase });
          if (r.ok && r.recoveryKey) setShownRecoveryKey(r.recoveryKey);
        }}>Create recovery key for sync passphrase</button>
      </div>
      {shownRecoveryKey ? (
        <p className="text-sm">Save this recovery key offline — shown once, the server cannot unwrap it:<br /><code>{shownRecoveryKey}</code></p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <input aria-label="Recovery key" className={input} value={recoveryKeyInput} onChange={e => setRecoveryKeyInput(e.target.value)} placeholder="LT-XXXX-XXXX-…" />
        <button className="rounded border border-nb-border px-3 py-1" onClick={async () => {
          const r = await act('Recover passphrase', 'recovery-restore', { recoveryKey: recoveryKeyInput });
          if (r.ok && r.passphrase) setPassphrase(r.passphrase);
        }}>Recover sync passphrase</button>
      </div>
      <label className="text-sm">Sync passphrase (encrypts on this device; same on every device; losing it loses synced data)
        <input type="password" className={input} value={passphrase} onChange={e => setPassphrase(e.target.value)} /></label>
      <div className="flex flex-wrap gap-3">
        {SYNC_CATEGORIES.map(c => (
          <label key={c} className="flex items-center gap-1 text-sm">
            <input type="checkbox" checked={categories[c]} onChange={e => void toggle(c, e.target.checked)} /> {c}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Push', 'push', { passphrase })}>Push encrypted</button>
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Pull', 'pull', { passphrase })}>Pull & apply</button>
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void download()}>Export encrypted backup</button>
        <label className="rounded border border-nb-border px-3 py-1">Import backup
          <input type="file" accept="application/json" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) void upload(f); }} />
        </label>
      </div>
      {note ? <p className="text-sm">{note}</p> : null}
    </SettingsCard>
  );
}

// Chat-first account entry. Sign-in is optional: local mode works
// without any account. The card lives in the panel (header button or
// first run), Google/email inline; server URL + Google client ID are
// advanced, collapsed. Settings → Data keeps the full sync form as
// advanced fallback. Nothing forces a login.
import { useEffect, useState } from 'react';
import { SYNC_REQUEST } from '@src/ui/protocol';

const DISMISSED_KEY = 'lumatrail-account-card-dismissed';

interface SyncStatus { ok: boolean; connected?: boolean; email?: string; serverUrl?: string; googleClientId?: string }
interface Reply { ok: boolean; error?: string; email?: string; connected?: boolean }

export function useAccountStatus(): SyncStatus {
  const [status, setStatus] = useState<SyncStatus>({ ok: false });
  useEffect(() => {
    let live = true;
    chrome.runtime
      .sendMessage({ type: SYNC_REQUEST, op: 'status' })
      .then((r: SyncStatus) => { if (live && r) setStatus(r); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);
  return status;
}

export function openAccountSettings(): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#data') });
}

export function AccountCard({
  connected,
  forceOpen = false,
  onClose,
}: {
  connected: boolean;
  forceOpen?: boolean;
  onClose?: () => void;
}) {
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [serverUrl, setServerUrl] = useState('');
  const [clientId, setClientId] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    chrome.storage.local
      .get(DISMISSED_KEY)
      .then(r => setDismissed(r[DISMISSED_KEY] === true))
      .catch(() => setDismissed(false));
    chrome.runtime
      .sendMessage({ type: SYNC_REQUEST, op: 'status' })
      .then((r: SyncStatus) => {
        if (r?.serverUrl) setServerUrl(r.serverUrl);
        if (r?.googleClientId) setClientId(r.googleClientId);
        if (r?.email) setEmail(r.email);
      })
      .catch(() => undefined);
  }, []);
  if (!forceOpen && (connected || dismissed !== false)) return null;
  const skip = () => {
    setDismissed(true);
    void chrome.storage.local.set({ [DISMISSED_KEY]: true }).catch(() => undefined);
    onClose?.();
  };
  const send = async (op: string, extra: Record<string, unknown>): Promise<Reply> =>
    ((await chrome.runtime.sendMessage({ type: SYNC_REQUEST, op, ...extra }).catch(() => null)) as Reply) ??
    { ok: false, error: 'No response from worker' };
  const act = async (label: string, op: string, extra: Record<string, unknown>) => {
    setBusy(true);
    const r = await send(op, extra);
    setBusy(false);
    setPassword('');
    setNote(r.ok ? `${label} done — signed in${r.email ? ' as ' + r.email : ''}. Sync controls are in Settings → Data.` : `${label} failed: ${r.error ?? ''}`);
    if (r.ok) onClose?.();
  };
  const input =
    'w-full rounded-lg border border-nb-border bg-nb-bg px-2 py-1.5 text-sm text-nb-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-nb-accent/40';
  const noServer = !serverUrl.trim();
  return (
    <section
      aria-label="Optional sign-in"
      className="mx-3 mb-2 rounded-2xl border border-nb-border/60 bg-nb-surface p-3 text-left shadow-sm">
      <h2 className="text-sm font-medium text-nb-fg">Sign in to sync across devices (optional)</h2>
      <p className="mt-1 text-xs text-nb-muted">
        LumaTrail works fully in local mode with no account. Sign in only for
        end-to-end-encrypted sync — the server stores ciphertext only.
        {noServer ? ' No hosted sync server yet: set yours under Advanced.' : ''}
      </p>
      <div className="mt-2 flex flex-col gap-2">
        <button
          type="button"
          disabled={busy || noServer}
          className="rounded-full bg-nb-accent px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
          onClick={() => void act('Google sign-in', 'google-login', { serverUrl, clientId })}>
          Sign in with Google
        </button>
        <input aria-label="Account email" className={input} value={email} onChange={e => setEmail(e.target.value)} placeholder="Email" autoComplete="email" />
        <input aria-label="Account password" type="password" className={input} value={password} onChange={e => setPassword(e.target.value)} placeholder="Account password (auth only)" autoComplete="current-password" />
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy || noServer}
            className="rounded-full border border-nb-border px-3 py-1 text-xs text-nb-fg disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
            onClick={() => void act('Email sign-in', 'login', { serverUrl, email, password })}>
            Email sign-in
          </button>
          <button
            type="button"
            disabled={busy || noServer}
            className="rounded-full border border-nb-border px-3 py-1 text-xs text-nb-fg disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
            onClick={() => void act('Register', 'register', { serverUrl, email, password })}>
            Create account
          </button>
          <button
            type="button"
            className="rounded-full px-3 py-1 text-xs text-nb-muted underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
            onClick={skip}>
            Continue locally
          </button>
        </div>
        <details className="text-xs text-nb-muted">
          <summary className="cursor-pointer">Advanced: sync server</summary>
          <div className="mt-2 flex flex-col gap-2">
            <input aria-label="Sync server URL" className={input} value={serverUrl} onChange={e => setServerUrl(e.target.value)} placeholder="https://your-sync.example.com (no hosted default yet)" />
            <input aria-label="Google OAuth client ID" className={input} value={clientId} onChange={e => setClientId(e.target.value)} placeholder="Google OAuth client ID (your own, free)" />
            <button type="button" className="self-start underline" onClick={openAccountSettings}>
              Full sync settings (passphrase, devices, backup)
            </button>
          </div>
        </details>
        {note ? <p className="text-xs text-nb-fg" role="status">{note}</p> : null}
      </div>
    </section>
  );
}

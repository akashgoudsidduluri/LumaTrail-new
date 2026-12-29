// Settings → Data → Sync & backup. E2E encrypted: server stores
// ciphertext only; sync passphrase never leaves this device and is
// different from the account password.
import { useEffect, useRef, useState } from 'react';
import { SettingsCard } from './SettingsCard';
import { SYNC_REQUEST } from '@src/ui/protocol';
import { SYNC_CATEGORIES } from '@src/lumatrail/sync';
import { googleSignInGate, validateSyncServerUrl } from '@src/lumatrail/sync-config';
import type { AuthMethodsLike } from '@src/lumatrail/sync-config';
import { requestOptionalPermissions } from '@src/ui/optional-permissions';
import type { SyncCategory } from '@src/lumatrail/sync';
import { DELETE_ACCOUNT_SCOPE_NOTE, SESSION_LIFETIME_NOTE, SIGN_OUT_SCOPE_NOTE } from '@src/store/sync';
import { currentPrincipal, principalStillCurrent } from '@src/store/principal';

interface SyncSession {
  id: string;
  deviceLabel: string;
  createdAt: number;
  lastSeenAt: number;
  current: boolean;
}
interface Reply {
  ok: boolean;
  error?: string;
  done?: string[];
  text?: string;
  serverUrl?: string;
  email?: string;
  authenticatedEmail?: string;
  authenticatedServerUrl?: string;
  revision?: string;
  connected?: boolean;
  categories?: Record<SyncCategory, boolean>;
  versions?: Partial<Record<SyncCategory, number>>;
  googleClientId?: string;
  redirectUri?: string;
  methods?: AuthMethodsLike;
  sessions?: SyncSession[];
  revoked?: number;
  recoveryKey?: string;
  passphrase?: string;
  restored?: number;
  account?: {
    email?: string;
    emailVerified: boolean;
    quarantine: { quarantined: boolean; blobs?: number; recovery?: boolean; expiresAt?: number };
  };
}

export function SyncCard() {
  const [serverUrl, setServerUrl] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [connected, setConnected] = useState(false);
  // Read-only authenticated identity + worker revision (.27 P0): the
  // identity line and every account operation bind to these, never to
  // the editable sign-in fields below.
  const [authEmail, setAuthEmail] = useState('');
  const [authServer, setAuthServer] = useState('');
  const [revision, setRevision] = useState('');
  const identityRef = useRef('');
  const [categories, setCategories] = useState<Record<SyncCategory, boolean>>({
    vault: true,
    memory: true,
    settings: true,
    history: false,
  });
  const [note, setNote] = useState('');
  const [googleClientId, setGoogleClientId] = useState('');
  const [magicCode, setMagicCode] = useState('');
  const [methodsNote, setMethodsNote] = useState('');
  const [methods, setMethods] = useState<AuthMethodsLike | null>(null);
  const [methodsError, setMethodsError] = useState('');
  const [checkingMethods, setCheckingMethods] = useState(false);
  const [redirectUri, setRedirectUri] = useState('');
  const [sessions, setSessions] = useState<SyncSession[]>([]);
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [shownRecoveryKey, setShownRecoveryKey] = useState('');
  const [accountInfo, setAccountInfo] = useState<Reply['account'] | null>(null);
  const [oldPassword, setOldPassword] = useState('');
  const [pendingImport, setPendingImport] = useState<{ text: string; preview: string[] } | null>(null);
  const send = async (op: string, extra: Record<string, unknown> = {}): Promise<Reply> =>
    ((await chrome.runtime.sendMessage({ type: SYNC_REQUEST, op, revision, ...extra }).catch(() => null)) as Reply) ?? {
      ok: false,
      error: 'No response from worker',
    };
  const refresh = async (keepEdits = false) => {
    const r = await send('status');
    if (!r.ok) return;
    setConnected(!!r.connected);
    if (r.redirectUri) setRedirectUri(r.redirectUri);
    // Focus refresh always updates the authenticated identity, server,
    // categories and revision (.27 P0: it used to return early, so a
    // stale tab kept showing account A while Push went to B).
    setAuthEmail(r.authenticatedEmail ?? '');
    setAuthServer(r.authenticatedServerUrl ?? '');
    if (r.revision) setRevision(r.revision);
    if (r.categories) setCategories(r.categories);
    const identity = `${r.connected ? 'in' : 'out'}|${r.authenticatedServerUrl ?? ''}|${r.authenticatedEmail ?? ''}`;
    const identityChanged = identityRef.current !== '' && identityRef.current !== identity;
    identityRef.current = identity;
    if (identityChanged) {
      // Nothing typed/confirmed under the old identity carries over:
      // passphrases, recovery data, sessions and import previews die.
      setPassphrase('');
      setPassword('');
      setOldPassword('');
      setRecoveryKeyInput('');
      setShownRecoveryKey('');
      setPendingImport(null);
      setSessions([]);
      setAccountInfo(null);
      setServerUrl(r.serverUrl ?? '');
      setEmail(r.email ?? '');
      if (r.googleClientId) setGoogleClientId(r.googleClientId);
      return;
    }
    if (keepEdits) return; // focus refresh must not clobber typed setup
    setServerUrl(r.serverUrl ?? '');
    setEmail(r.email ?? '');
    if (r.googleClientId) setGoogleClientId(r.googleClientId);
  };
  useEffect(() => {
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh(true);
    };
    const onFocus = () => void refresh(true);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const urlCheck = validateSyncServerUrl(serverUrl);
  // No auto-probe: typing/pasting a URL never fetches it (the extension
  // can reach private addresses, so a probed URL is an SSRF surface).
  // Methods are checked only on the explicit button below; editing the
  // URL clears any earlier result so the Google gate cannot go stale.
  useEffect(() => {
    setMethods(null);
    setMethodsError('');
    setCheckingMethods(false);
  }, [serverUrl]);
  const checkMethods = async () => {
    if (!urlCheck.ok) {
      setMethodsError(urlCheck.error);
      return;
    }
    const target = urlCheck.url;
    setCheckingMethods(true);
    const r = await send('methods', { serverUrl: target });
    setCheckingMethods(false);
    if (r.ok && r.methods) {
      setMethods(r.methods);
      setMethodsError('');
      setMethodsNote(
        `Google ${r.methods.google.configured ? 'configured' : 'not configured on server'} · Magic link ${r.methods.magicLink.configured ? 'configured' : 'disabled — ' + (r.methods.magicLink.reason ?? 'SMTP not configured')}`,
      );
    } else {
      setMethods(null);
      setMethodsError(r.error ?? 'No response from worker');
      setMethodsNote(`Methods failed: ${r.error ?? ''}`);
    }
  };
  const gate = googleSignInGate({
    serverUrl,
    clientId: googleClientId,
    methods,
    methodsError,
    checking: checkingMethods,
  });
  const cleanUrl = urlCheck.ok ? urlCheck.url : serverUrl;
  const act = async (label: string, op: string, extra: Record<string, unknown> = {}) => {
    const r = await send(op, extra);
    setNote(
      r.ok ? `${label} done${r.done?.length ? ': ' + r.done.join(', ') : ''}` : `${label} failed: ${r.error ?? ''}`,
    );
    await refresh();
    return r;
  };
  const toggle = async (c: SyncCategory, on: boolean) => {
    const next = { ...categories, [c]: on };
    setCategories(next);
    const r = await send('categories', { categories: next });
    if (!r.ok) setNote(`Categories failed: ${r.error ?? ''}`);
    await refresh(true); // categories are part of the revision
  };
  const download = async () => {
    // Owner captured at click (.30.11): a backup built under A must
    // not download after a switch to B, however late the reply lands.
    const owner = await currentPrincipal().catch(() => '');
    const r = await act('Backup export', 'export', { passphrase });
    if (!r.ok || typeof r.text !== 'string' || !r.text) return;
    if (!(await principalStillCurrent(owner))) {
      setNote('Backup export cancelled: the signed-in account changed — nothing was downloaded.');
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([r.text], { type: 'application/json' }));
    a.download = 'lumatrail-backup.json';
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const upload = async (file: File) => {
    // Preview first (.25 E): counts/conflicts shown, nothing written
    // until the user confirms the import below.
    const text = await file.text();
    const r = await send('import-preview', { passphrase, text });
    if (r.ok) {
      setPendingImport({ text, preview: r.done ?? [] });
      setNote(`Import preview — nothing written yet: ${(r.done ?? []).join('; ')}`);
    } else setNote(`Import preview failed: ${r.error ?? ''} — nothing written.`);
  };
  const input = 'w-full rounded border border-nb-border bg-transparent px-2 py-1';
  return (
    <SettingsCard
      title="Sync & encrypted backup"
      description="Optional: local use needs no account. Sync is cross-device and end-to-end encrypted — synced blobs are ciphertext only, never plaintext or your sync passphrase; the server also stores account metadata (email, sessions, audit events). History sync is off unless you opt in. Deployment details are under Advanced below."
      className="flex flex-col gap-2">
      <p className="text-sm text-nb-muted">
        Ordinary setup is just email + password below — the default sync server is already filled in. Only open Advanced
        deployment if you run your own server.
      </p>
      <details>
        <summary className="cursor-pointer text-sm font-medium">
          Advanced deployment: sync server{serverUrl ? ` (${serverUrl})` : ''}
        </summary>
        <div className="mt-2 flex flex-col gap-2">
          <p className="text-sm text-nb-muted">
            The default server is hosted private staging (restricted registration, allowlist only); or run your own
            (docs/SYNC.md).
          </p>
          <label className="text-sm">
            Sync server URL (HTTPS; http://localhost only for testing)
            <input
              className={input}
              value={serverUrl}
              onChange={e => setServerUrl(e.target.value)}
              placeholder="https://your-sync.example.com"
            />
          </label>
          {!urlCheck.ok && serverUrl.trim() ? (
            <p className="text-sm" role="alert">
              {urlCheck.error}
            </p>
          ) : null}
        </div>
      </details>
      <label className="text-sm">
        Account email
        <input className={input} value={email} onChange={e => setEmail(e.target.value)} />
      </label>
      <label className="text-sm">
        Account password (auth only, cannot decrypt)
        <input type="password" className={input} value={password} onChange={e => setPassword(e.target.value)} />
      </label>
      <div className="flex gap-2">
        <button
          className="rounded border border-nb-border px-3 py-1 disabled:opacity-40"
          disabled={!urlCheck.ok}
          onClick={() => void act('Register', 'register', { serverUrl: cleanUrl, email, password })}>
          Register
        </button>
        <button
          className="rounded border border-nb-border px-3 py-1 disabled:opacity-40"
          disabled={!urlCheck.ok}
          onClick={() => void act('Login', 'login', { serverUrl: cleanUrl, email, password })}>
          Login
        </button>
        <span className="text-sm text-nb-muted" aria-label="Authenticated sync identity">
          {connected
            ? `Signed in as ${authEmail || '(unknown)'}${authServer ? ' on ' + authServer : ''}`
            : 'Not signed in'}
        </span>
      </div>

      {connected ? (
        <div className="flex flex-col gap-2 rounded border border-nb-border p-2">
          <p className="text-sm text-nb-muted">
            {SESSION_LIFETIME_NOTE} {SIGN_OUT_SCOPE_NOTE}
          </p>
          <div className="flex flex-wrap gap-2">
            <button className="rounded border border-nb-border px-3 py-1" onClick={() => void act('Logout', 'logout')}>
              Sign out (revoke this device)
            </button>
            <button
              className="rounded border border-nb-border px-3 py-1"
              onClick={() => {
                if (window.confirm(DELETE_ACCOUNT_SCOPE_NOTE + ' Continue?'))
                  void act('Delete account', 'delete-account');
              }}>
              Delete sync account
            </button>
          </div>
          <p className="text-sm text-nb-muted">{DELETE_ACCOUNT_SCOPE_NOTE}</p>
          <div className="flex flex-wrap gap-2">
            <button
              className="rounded border border-nb-border px-3 py-1"
              onClick={async () => {
                const r = await send('account-status');
                if (r.ok) setAccountInfo(r.account ?? null);
                else setNote(`Account status failed: ${r.error ?? ''}`);
              }}>
              Check verified / quarantine status
            </button>
            <button
              className="rounded border border-nb-border px-3 py-1"
              onClick={() => void act('Change password', 'change-password', { password })}>
              Set password from field above
            </button>
          </div>
          {accountInfo ? (
            <p className="text-sm">
              {accountInfo.emailVerified
                ? 'Email verified — durable sync uploads allowed.'
                : 'Email NOT verified — new sync uploads are blocked until you verify (Google or email code). Local use is unaffected.'}
              {accountInfo.quarantine.quarantined
                ? ` Quarantined pre-claim data: ${accountInfo.quarantine.blobs ?? 0} blob(s)${accountInfo.quarantine.recovery ? ' + recovery wrap' : ''}, expires ${accountInfo.quarantine.expiresAt ? new Date(accountInfo.quarantine.expiresAt).toLocaleDateString() : 'in 30 days'} — it is NOT live data. Restore needs the old account password and no conflicting live data.`
                : ' No quarantined data.'}
            </p>
          ) : null}
          {accountInfo?.quarantine.quarantined ? (
            <div className="flex flex-wrap gap-2">
              <input
                type="password"
                aria-label="Old account password for quarantine restore"
                className={input}
                value={oldPassword}
                onChange={e => setOldPassword(e.target.value)}
                placeholder="Old account password"
              />
              <button
                className="rounded border border-nb-border px-3 py-1"
                onClick={async () => {
                  const r = await act('Quarantine restore', 'quarantine-restore', { password: oldPassword });
                  setOldPassword('');
                  if (r.ok) setNote(`Quarantine restored: ${r.restored ?? 0} item(s). Pull to apply them here.`);
                }}>
                Restore quarantined data
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
      {/* .29 Data split: secondary sync controls collapse; the primary
          flow (sign in, passphrase, categories, push/pull) stays visible. */}
      <details id="sync-advanced">
        <summary className="cursor-pointer text-sm font-medium">
          Advanced sync: Google, magic link, devices, recovery
        </summary>
        <div className="mt-3 flex flex-col gap-2">
          <label className="text-sm">
            Google OAuth client ID (your own, free; must match the server GOOGLE_CLIENT_ID)
            <input
              className={input}
              value={googleClientId}
              onChange={e => setGoogleClientId(e.target.value)}
              placeholder="…apps.googleusercontent.com"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              className="rounded border border-nb-border px-3 py-1 disabled:opacity-40"
              disabled={!gate.enabled}
              onClick={() => {
                // FIRST synchronous call in the click handler (identity permission).
                const perm = requestOptionalPermissions(['identity']);
                void (async () => {
                  if (!(await perm)) {
                    setNote('Identity permission was not granted; Google sign-in needs it.');
                    return;
                  }
                  await act('Google sign-in', 'google-login', {
                    serverUrl: cleanUrl,
                    clientId: googleClientId,
                    password,
                  });
                })();
              }}>
              Sign in with Google
            </button>
            <button
              className="rounded border border-nb-border px-3 py-1 disabled:opacity-40"
              disabled={!urlCheck.ok}
              onClick={() =>
                void act('Save setup', 'save-google-setup', { serverUrl: cleanUrl, clientId: googleClientId })
              }>
              Save setup
            </button>
            <button
              className="rounded border border-nb-border px-3 py-1 disabled:opacity-40"
              disabled={!urlCheck.ok || checkingMethods}
              onClick={() => void checkMethods()}>
              {checkingMethods ? 'Checking…' : 'Check sign-in methods'}
            </button>
            <button
              className="rounded border border-nb-border px-3 py-1 disabled:opacity-40"
              disabled={!urlCheck.ok}
              onClick={() => void act('Magic link', 'magic-link', { serverUrl: cleanUrl, email })}>
              Email me a magic link
            </button>
          </div>
          <p className="text-sm text-nb-muted">
            If an email/password account already exists for your email, Google/magic sign-in links to it only when the
            account password above is filled in (proof it is yours — synced data is kept). Without it, sign-in stops
            with an explanation and nothing is deleted.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              className="rounded border border-nb-border px-3 py-1 disabled:opacity-40"
              disabled={!gate.enabled}
              onClick={() => {
                if (
                  !window.confirm(
                    'Claim this email from an account you did not create? Its synced data is quarantined on the server for 30 days (not deleted, restorable with its old password), its password and sessions are revoked, and Google sign-in continues.',
                  )
                )
                  return;
                const perm = requestOptionalPermissions(['identity']);
                void (async () => {
                  if (!(await perm)) {
                    setNote('Identity permission was not granted; nothing claimed.');
                    return;
                  }
                  await act('Google claim (quarantine old data)', 'google-login', {
                    serverUrl: cleanUrl,
                    clientId: googleClientId,
                    confirmPurge: true,
                  });
                })();
              }}>
              Claim email via Google (quarantine old data)
            </button>
          </div>
          {!gate.enabled ? <p className="text-sm text-nb-muted">{gate.reason}</p> : null}
          {redirectUri ? (
            <p className="text-sm text-nb-muted">
              Authorized redirect URI for your Google OAuth client: <code>{redirectUri}</code>
            </p>
          ) : null}
          {methodsNote ? <p className="text-sm text-nb-muted">{methodsNote}</p> : null}
          <div className="flex flex-wrap gap-2">
            <input
              aria-label="Magic link code"
              className={input}
              value={magicCode}
              onChange={e => setMagicCode(e.target.value)}
              placeholder="Magic-link code from email"
            />
            <button
              className="rounded border border-nb-border px-3 py-1"
              onClick={() => void act('Magic-link sign-in', 'magic-consume', { code: magicCode, password })}>
              Use code
            </button>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              className="rounded border border-nb-border px-3 py-1"
              onClick={async () => {
                const r = await send('sessions');
                if (r.ok) setSessions(r.sessions ?? []);
                else setNote(`Sessions failed: ${r.error ?? ''}`);
              }}>
              List signed-in devices
            </button>
            <button
              className="rounded border border-nb-border px-3 py-1"
              onClick={() => void act('Revoke other devices', 'revoke-others')}>
              Revoke other devices
            </button>
          </div>
          {sessions.map(s => (
            <div key={s.id} className="flex flex-wrap items-center gap-2 text-sm">
              <span>
                {s.deviceLabel || 'Device'} · since {new Date(s.createdAt).toLocaleString()} · last seen{' '}
                {new Date(s.lastSeenAt).toLocaleString()}
                {s.current ? ' · this device' : ''}
              </span>
              {!s.current ? (
                <button
                  className="rounded border border-nb-border px-2 py-0.5"
                  onClick={async () => {
                    const r = await act('Revoke device', 'revoke-session', { id: s.id });
                    if (r.ok) {
                      const listed = await send('sessions');
                      if (listed.ok) setSessions(listed.sessions ?? []);
                    }
                  }}>
                  Revoke
                </button>
              ) : null}
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <button
              className="rounded border border-nb-border px-3 py-1"
              onClick={async () => {
                const r = await act('Recovery key', 'recovery-create', { passphrase });
                if (r.ok && r.recoveryKey) setShownRecoveryKey(r.recoveryKey);
              }}>
              Create recovery key for sync passphrase
            </button>
          </div>
          {shownRecoveryKey ? (
            <p className="text-sm">
              Save this recovery key offline — shown once, the server cannot unwrap it:
              <br />
              <code>{shownRecoveryKey}</code>
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <input
              aria-label="Recovery key"
              className={input}
              value={recoveryKeyInput}
              onChange={e => setRecoveryKeyInput(e.target.value)}
              placeholder="LT-XXXX-XXXX-…"
            />
            <button
              className="rounded border border-nb-border px-3 py-1"
              onClick={async () => {
                const r = await act('Recover passphrase', 'recovery-restore', { recoveryKey: recoveryKeyInput });
                if (r.ok && r.passphrase) setPassphrase(r.passphrase);
              }}>
              Recover sync passphrase
            </button>
          </div>
        </div>
      </details>
      <label className="text-sm">
        Sync passphrase (encrypts on this device; same on every device; losing it loses synced data)
        <input type="password" className={input} value={passphrase} onChange={e => setPassphrase(e.target.value)} />
      </label>
      <div className="flex flex-wrap gap-3">
        {SYNC_CATEGORIES.map(c => (
          <label key={c} className="flex items-center gap-1 text-sm">
            <input type="checkbox" checked={categories[c]} onChange={e => void toggle(c, e.target.checked)} /> {c}
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          className="rounded border border-nb-border px-3 py-1"
          onClick={() => void act('Push', 'push', { passphrase })}>
          Push encrypted
        </button>
        <button
          className="rounded border border-nb-border px-3 py-1"
          onClick={() => void act('Pull', 'pull', { passphrase })}>
          Pull & apply
        </button>
        <button className="rounded border border-nb-border px-3 py-1" onClick={() => void download()}>
          Export encrypted backup
        </button>
        <label className="rounded border border-nb-border px-3 py-1">
          Import backup
          <input
            type="file"
            accept="application/json"
            className="hidden"
            onChange={e => {
              const f = e.target.files?.[0];
              if (f) void upload(f);
            }}
          />
        </label>
      </div>
      {pendingImport ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm">Preview: {pendingImport.preview.join('; ')}</span>
          <button
            className="rounded border border-nb-border px-3 py-1"
            onClick={async () => {
              await act('Backup import', 'import', { passphrase, text: pendingImport.text });
              setPendingImport(null);
            }}>
            Confirm import
          </button>
          <button className="rounded border border-nb-border px-3 py-1" onClick={() => setPendingImport(null)}>
            Cancel
          </button>
        </div>
      ) : null}
      {note ? <p className="text-sm">{note}</p> : null}
    </SettingsCard>
  );
}

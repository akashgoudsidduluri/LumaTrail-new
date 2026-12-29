// Chat-first account entry. Sign-in is optional: local mode works
// without any account. Hosted private staging is the default server
// (.26, restricted registration); Google stays disabled with its
// reason until a client ID exists. Self-hosted setup (your server
// URL + your Google OAuth client ID) stays under Advanced.
// Settings → Data (#data, landing on Sync) keeps the full sync form.
// Nothing forces a login: Continue locally is the primary action, the
// self-hosted setup stays collapsed under Advanced, and every disabled
// sign-in field says why it is disabled.
import { useCallback, useEffect, useRef, useState } from 'react';
import { SYNC_REQUEST } from '@src/ui/protocol';
import { requestOptionalPermissions } from '@src/ui/optional-permissions';
import {
  accountView,
  DEFAULT_GOOGLE_CLIENT_ID,
  DEFAULT_SYNC_SERVER_URL,
  googleSignInGate,
  validateSyncServerUrl,
} from '@src/lumatrail/sync-config';
import type { AuthMethodsLike } from '@src/lumatrail/sync-config';
import { principalSwitch, SYNC_CONFIG_KEY } from '@src/store/principal';
import { SESSION_LIFETIME_NOTE, SIGN_OUT_SCOPE_NOTE } from '@src/store/sync';

const DISMISSED_KEY = 'lumatrail-account-card-dismissed';

export interface SyncStatus {
  ok: boolean;
  connected?: boolean;
  email?: string;
  authenticatedEmail?: string;
  authenticatedServerUrl?: string;
  revision?: string;
  serverUrl?: string;
  googleClientId?: string;
  redirectUri?: string;
}
interface Reply {
  ok: boolean;
  error?: string;
  email?: string;
  connected?: boolean;
  methods?: AuthMethodsLike;
}

async function fetchStatus(): Promise<SyncStatus | null> {
  return chrome.runtime
    .sendMessage({ type: SYNC_REQUEST, op: 'status' })
    .then((r: SyncStatus) => r ?? null)
    .catch(() => null);
}

/** Account status + refresh. Refreshes on focus/visibility so the
 *  header flips immediately after sign-in/out anywhere. */
export function useAccountStatus(): [SyncStatus, () => Promise<void>] {
  const [status, setStatus] = useState<SyncStatus>({ ok: false });
  const seq = useRef(0);
  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    const r = await fetchStatus();
    if (r && mine === seq.current) setStatus(r);
  }, []);
  useEffect(() => {
    void refresh();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      const change = changes[SYNC_CONFIG_KEY];
      if (area === 'local' && change && principalSwitch(change.oldValue, change.newValue)) {
        seq.current++; // an in-flight A status must not land after B
        setStatus({ ok: false });
        void refresh();
      }
    };
    chrome.storage?.onChanged?.addListener(onStorage);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
      chrome.storage?.onChanged?.removeListener(onStorage);
    };
  }, [refresh]);
  return [status, refresh];
}

export function openAccountSettings(): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL('/options.html#data') });
}

export function AccountCard({
  connected,
  forceOpen = false,
  onClose,
  onAuthChange,
}: {
  connected: boolean;
  forceOpen?: boolean;
  onClose?: () => void;
  onAuthChange?: () => void | Promise<void>;
}) {
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [serverUrl, setServerUrl] = useState(DEFAULT_SYNC_SERVER_URL);
  const [clientId, setClientId] = useState(DEFAULT_GOOGLE_CLIENT_ID);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [methods, setMethods] = useState<AuthMethodsLike | null>(null);
  const [methodsError, setMethodsError] = useState('');
  const [checkingMethods, setCheckingMethods] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const seeded = useRef(false);
  const statusSeq = useRef(0);

  const refreshStatus = useCallback(async () => {
    const mine = ++statusSeq.current;
    const r = await fetchStatus();
    if (!r || mine !== statusSeq.current) return;
    setStatus(r);
    if (!seeded.current) {
      seeded.current = true;
      if (r.serverUrl) setServerUrl(r.serverUrl);
      // No server yet: Advanced stays collapsed; Continue locally leads.
      if (r.googleClientId) setClientId(r.googleClientId);
      if (r.email) setEmail(r.email);
    }
  }, []);

  useEffect(() => {
    chrome.storage.local
      .get(DISMISSED_KEY)
      .then(r => setDismissed(r[DISMISSED_KEY] === true))
      .catch(() => setDismissed(false));
    void refreshStatus();
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshStatus();
    };
    window.addEventListener('focus', refreshStatus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', refreshStatus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshStatus, connected]);

  const urlCheck = validateSyncServerUrl(serverUrl);
  // No auto-probe: typing/pasting a URL never fetches it (the extension
  // can reach private addresses, so a probed URL is an SSRF surface).
  // Methods are checked only on the explicit button in Advanced;
  // editing the URL clears any earlier result.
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
    setCheckingMethods(true);
    try {
      const r = (await chrome.runtime.sendMessage({
        type: SYNC_REQUEST,
        op: 'methods',
        serverUrl: urlCheck.url,
      })) as Reply;
      if (r?.ok && r.methods) {
        setMethods(r.methods);
        setMethodsError('');
      } else {
        setMethods(null);
        setMethodsError(r?.error ?? 'No response from worker');
      }
    } catch {
      setMethods(null);
      setMethodsError('No response from worker');
    } finally {
      setCheckingMethods(false);
    }
  };

  const effectiveConnected = status ? !!status.connected : connected;
  const view = accountView({ connected: effectiveConnected, forceOpen, dismissed });
  if (view === 'hidden') return null;

  const send = async (op: string, extra: Record<string, unknown>): Promise<Reply> =>
    ((await chrome.runtime.sendMessage({ type: SYNC_REQUEST, op, ...extra }).catch(() => null)) as Reply) ?? {
      ok: false,
      error: 'No response from worker',
    };

  const afterAuth = async () => {
    await refreshStatus();
    await onAuthChange?.();
  };

  const act = async (label: string, op: string, extra: Record<string, unknown>) => {
    setBusy(true);
    const r = await send(op, extra);
    setBusy(false);
    setPassword('');
    // Keep the result visible: no auto-close on success.
    setNote(
      r.ok
        ? `${label} done — signed in${r.email ? ' as ' + r.email : ''}. Sync controls are in Settings → Data.`
        : `${label} failed: ${r.error ?? ''}`,
    );
    if (r.ok) await afterAuth();
  };

  const input =
    'w-full rounded-lg border border-nb-border bg-nb-bg px-2 py-1.5 text-sm text-nb-fg focus:outline-none focus-visible:ring-2 focus-visible:ring-nb-accent/40';
  const btn =
    'rounded-full border border-nb-border px-3 py-1 text-xs text-nb-fg disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent';

  if (view === 'connected') {
    let host = status?.serverUrl ?? serverUrl;
    try {
      host = new URL(host).host;
    } catch {
      /* keep raw */
    }
    return (
      <section
        aria-label="Account"
        className="mx-3 mb-2 rounded-2xl border border-nb-border/60 bg-nb-surface p-3 text-left shadow-sm">
        <h2 className="text-sm font-medium text-nb-fg">
          Signed in
          {status?.authenticatedEmail || status?.email ? ` as ${status?.authenticatedEmail || status?.email}` : ''}
        </h2>
        <p className="mt-1 text-xs text-nb-muted">
          Encrypted sync server: {host || 'not set'}. The server stores encrypted blobs plus account metadata (email,
          sessions, audit) — never plaintext or your sync passphrase.
        </p>
        <p className="mt-1 text-xs text-nb-muted">
          {SESSION_LIFETIME_NOTE} {SIGN_OUT_SCOPE_NOTE} Revoke other devices in Manage sync settings.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          <button type="button" className={btn} onClick={openAccountSettings}>
            Manage sync settings
          </button>
          <button
            type="button"
            disabled={busy}
            className={btn}
            onClick={() => {
              setBusy(true);
              void send('logout', { revision: status?.revision ?? '' }).then(async r => {
                setBusy(false);
                setNote(
                  r.ok
                    ? 'Signed out: this device’s session was revoked and its token deleted here. Local data, your account and synced ciphertext stay.'
                    : `Sign out failed: ${r.error ?? ''}`,
                );
                if (r.ok) await afterAuth();
              });
            }}>
            Sign out (revoke this device)
          </button>
          {onClose ? (
            <button type="button" className={btn} onClick={onClose}>
              Close
            </button>
          ) : null}
        </div>
        {note ? (
          <p className="mt-2 text-xs text-nb-fg" role="status">
            {note}
          </p>
        ) : null}
      </section>
    );
  }

  const gate = googleSignInGate({
    serverUrl,
    clientId,
    methods,
    methodsError,
    checking: checkingMethods,
  });
  const emailDisabledReason = !urlCheck.ok
    ? serverUrl.trim()
      ? `${urlCheck.error} Fix the sync server URL under Advanced below.`
      : 'Add a sync server URL under Advanced below.'
    : '';
  const validateEmail = (needPassword: boolean): boolean => {
    if (!urlCheck.ok) {
      setNote(emailDisabledReason);
      return false;
    }
    if (!email.trim()) {
      setNote('Enter your email first.');
      return false;
    }
    if (needPassword && !password) {
      setNote('Enter your account password first.');
      return false;
    }
    return true;
  };
  const skip = () => {
    setDismissed(true);
    void chrome.storage.local.set({ [DISMISSED_KEY]: true }).catch(() => undefined);
    onClose?.();
  };
  return (
    <section
      aria-label="Optional sign-in"
      className="mx-3 mb-2 rounded-2xl border border-nb-border/60 bg-nb-surface p-3 text-left shadow-sm">
      <h2 className="text-sm font-medium text-nb-fg">Local-only is the default — sync is optional</h2>
      <p className="mt-1 text-xs text-nb-muted">
        No account needed: chats, watches and memory stay on this device. Sign in only for end-to-end-encrypted sync
        between devices.
      </p>
      <details className="mt-1 text-xs text-nb-muted">
        <summary className="cursor-pointer">Sync server details</summary>
        <p className="mt-1" role="status">
          Sync server: {urlCheck.ok ? new URL(urlCheck.url).host : 'not set'}
          {urlCheck.ok && urlCheck.url === DEFAULT_SYNC_SERVER_URL
            ? ' (private staging, registration by allowlist)'
            : ' (custom server)'}{' '}
          · Google sign-in {gate.enabled ? 'available' : 'not enabled here — use email, or continue locally'}. Server
          and self-hosting setup is under Advanced below; account password and sync passphrase are separate and each is
          asked only at its step.
        </p>
      </details>
      <div className="mt-2 flex flex-col gap-2">
        <button
          type="button"
          className="rounded-full bg-nb-accent px-3 py-1.5 text-sm font-medium text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
          onClick={skip}>
          Continue without account
        </button>
        {gate.enabled ? (
          <>
            <button
              type="button"
              disabled={busy || !gate.enabled}
              aria-disabled={busy || !gate.enabled}
              className={`rounded-full px-3 py-1.5 text-sm font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent ${gate.enabled ? 'bg-nb-accent text-white' : 'cursor-not-allowed bg-nb-border/50 text-nb-muted opacity-60'}`}
              onClick={() => {
                // FIRST synchronous call in the click handler: Chrome only
                // accepts the permission request while the click lasts.
                const perm = requestOptionalPermissions(['identity']);
                void (async () => {
                  if (!(await perm)) {
                    setNote('Identity permission was not granted; Google sign-in needs it.');
                    return;
                  }
                  await act('Google sign-in', 'google-login', {
                    serverUrl: urlCheck.ok ? urlCheck.url : serverUrl,
                    clientId,
                  });
                })();
              }}>
              Sign in with Google
            </button>
          </>
        ) : null}
        <input
          aria-label="Account email"
          disabled={busy || !urlCheck.ok}
          aria-describedby={emailDisabledReason ? 'account-email-disabled-reason' : undefined}
          className={`${input} disabled:opacity-50`}
          value={email}
          onChange={e => setEmail(e.target.value)}
          placeholder="Email"
          autoComplete="email"
        />
        <input
          aria-label="Account password"
          type="password"
          disabled={busy || !urlCheck.ok}
          aria-describedby={emailDisabledReason ? 'account-email-disabled-reason' : undefined}
          className={`${input} disabled:opacity-50`}
          value={password}
          onChange={e => setPassword(e.target.value)}
          placeholder="Account password (auth only)"
          autoComplete="current-password"
        />
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={busy}
            className={btn}
            onClick={() => {
              if (validateEmail(true))
                void act('Login', 'login', { serverUrl: urlCheck.ok ? urlCheck.url : serverUrl, email, password });
            }}>
            Login
          </button>
          <button
            type="button"
            disabled={busy}
            className={btn}
            onClick={() => {
              if (validateEmail(true))
                void act('Register', 'register', {
                  serverUrl: urlCheck.ok ? urlCheck.url : serverUrl,
                  email,
                  password,
                });
            }}>
            Create account
          </button>
          <button
            type="button"
            disabled={busy}
            className={btn}
            onClick={() => {
              if (!validateEmail(false)) return;
              setBusy(true);
              void send('forgot-password', { serverUrl: urlCheck.ok ? urlCheck.url : serverUrl, email }).then(r => {
                setBusy(false);
                setNote(
                  r.ok
                    ? 'Password reset code emailed — enter it in Settings → Data → Sync (Use code), then set a new password there.'
                    : `Forgot password failed: ${r.error ?? ''}`,
                );
              });
            }}>
            Forgot password
          </button>
        </div>
        {emailDisabledReason ? (
          <p id="account-email-disabled-reason" className="text-xs text-nb-muted">
            {emailDisabledReason}
          </p>
        ) : null}
        <details
          className="text-xs text-nb-muted"
          open={advancedOpen}
          onToggle={e => setAdvancedOpen((e.target as HTMLDetailsElement).open)}>
          <summary className="cursor-pointer">Advanced: sync server setup (self-hosted)</summary>
          <div className="mt-2 flex flex-col gap-2">
            <label className="flex flex-col gap-1">
              Sync server URL (HTTPS; http://localhost only for testing)
              <input
                aria-label="Sync server URL"
                className={input}
                value={serverUrl}
                onChange={e => setServerUrl(e.target.value)}
                placeholder="https://lumatrail-sync.onrender.com (hosted staging default)"
              />
            </label>
            <label className="flex flex-col gap-1">
              Google OAuth client ID (your own; must match the server GOOGLE_CLIENT_ID)
              <input
                aria-label="Google OAuth client ID"
                className={input}
                value={clientId}
                onChange={e => setClientId(e.target.value)}
                placeholder="…apps.googleusercontent.com"
              />
            </label>
            {status?.redirectUri ? (
              <p>
                Register this authorized redirect URI on your Google OAuth client: <code>{status.redirectUri}</code>
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy || !urlCheck.ok}
                className={btn}
                onClick={() => {
                  setBusy(true);
                  void send('save-google-setup', { serverUrl: urlCheck.ok ? urlCheck.url : serverUrl, clientId }).then(
                    r => {
                      setBusy(false);
                      setNote(r.ok ? 'Setup saved on this device.' : `Save setup failed: ${r.error ?? ''}`);
                    },
                  );
                }}>
                Save setup
              </button>
              <button
                type="button"
                disabled={busy || !urlCheck.ok || checkingMethods}
                className={btn}
                onClick={() => void checkMethods()}>
                {checkingMethods ? 'Checking…' : 'Check sign-in methods'}
              </button>
              <button type="button" className="self-start underline" onClick={openAccountSettings}>
                Full sync settings (passphrase, devices, backup)
              </button>
            </div>
          </div>
        </details>
        {note ? (
          <p className="text-xs text-nb-fg" role="status">
            {note}
          </p>
        ) : null}
      </div>
    </section>
  );
}

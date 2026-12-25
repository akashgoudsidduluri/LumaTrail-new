// Discoverable account entry. Sign-in is optional: local mode works
// without any account. The header button and the first-run card both
// open Settings → Data, where Google/email/magic-link sign-in and sync
// live (SyncCard). Nothing here forces a login or sends data anywhere.
import { useEffect, useState } from 'react';
import { SYNC_REQUEST } from '@src/ui/protocol';

const DISMISSED_KEY = 'lumatrail-account-card-dismissed';

interface SyncStatus { ok: boolean; connected?: boolean; email?: string }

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

/** First-run optional sign-in card. Dismissing it (Continue locally)
 *  is remembered; the header Account button stays either way. */
export function AccountCard({ connected }: { connected: boolean }) {
  const [dismissed, setDismissed] = useState<boolean | null>(null);
  useEffect(() => {
    chrome.storage.local
      .get(DISMISSED_KEY)
      .then(r => setDismissed(r[DISMISSED_KEY] === true))
      .catch(() => setDismissed(false));
  }, []);
  if (connected || dismissed !== false) return null;
  const skip = () => {
    setDismissed(true);
    void chrome.storage.local.set({ [DISMISSED_KEY]: true }).catch(() => undefined);
  };
  return (
    <section
      aria-label="Optional sign-in"
      className="mx-3 mb-2 rounded-2xl border border-nb-border/60 bg-nb-surface p-3 text-left shadow-sm">
      <h2 className="text-sm font-medium text-nb-fg">Sign in to sync across devices (optional)</h2>
      <p className="mt-1 text-xs text-nb-muted">
        LumaTrail works fully in local mode with no account. Sign in only if you want
        end-to-end-encrypted sync — the server stores ciphertext only.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className="rounded-full bg-nb-accent px-3 py-1 text-xs font-medium text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
          onClick={openAccountSettings}>
          Sign in with Google
        </button>
        <button
          type="button"
          className="rounded-full border border-nb-border px-3 py-1 text-xs text-nb-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
          onClick={openAccountSettings}>
          Email sign-in
        </button>
        <button
          type="button"
          className="rounded-full px-3 py-1 text-xs text-nb-muted underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent"
          onClick={skip}>
          Continue locally
        </button>
      </div>
    </section>
  );
}

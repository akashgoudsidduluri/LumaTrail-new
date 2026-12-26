// Settings → Memory → Experimental vault. The worker is the sole owner
// of the unlocked session and sole vault writer (.25 Phase 1A): this page
// holds no session and no entries, only the generation its editor was
// opened under, echoed on every mutation so a stale tab left open across
// a delete-everything (or erase + fresh creation) is rejected and locked
// instead of rewriting the old vault. Storage changes from another tab
// refresh + clear this editor.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import { VAULT_UNAUDITED_LABEL } from '@src/lumatrail/vault';
import { VAULT_REQUEST } from '@src/ui/protocol';

const inputCls =
  'rounded-lg border border-nb-border bg-nb-bg px-3 py-2 text-[15px] focus:border-nb-accent focus:outline-none';
const VAULT_STORAGE_KEY = 'lt.vault.v1';

interface VaultReply {
  ok?: boolean;
  error?: string;
  exists?: boolean;
  unlocked?: boolean;
  names?: string[];
  generation?: string | null;
  moved?: number;
  logins?: { id: string; origin: string; maskedUsername: string; permission: string }[];
}

async function vaultRequest(op: string, extra: Record<string, unknown> = {}): Promise<VaultReply> {
  const reply = (await chrome.runtime
    .sendMessage({ type: VAULT_REQUEST, op, ...extra })
    .catch(() => null)) as VaultReply | null;
  if (!reply?.ok) throw new Error(reply?.error ?? 'Vault worker did not respond');
  return reply;
}

export function VaultCard() {
  const [exists, setExists] = useState<boolean | null>(null);
  const [names, setNames] = useState<string[]>([]);
  const [unlocked, setUnlocked] = useState(false);
  const [generation, setGeneration] = useState<string | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [entryName, setEntryName] = useState('');
  const [entryValue, setEntryValue] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirmErase, setConfirmErase] = useState(false);
  const [logins, setLogins] = useState<{ id: string; origin: string; maskedUsername: string; permission: string }[]>(
    [],
  );
  const [loginOrigin, setLoginOrigin] = useState('');
  const [loginUser, setLoginUser] = useState('');
  const [loginPass, setLoginPass] = useState('');
  const [loginPerm, setLoginPerm] = useState<'ask' | 'auto'>('ask');
  const [editingLogin, setEditingLogin] = useState<string | null>(null);
  const stateRef = useRef<{ exists: boolean | null; unlocked: boolean; generation: string | null }>({
    exists: null,
    unlocked: false,
    generation: null,
  });

  const clearSecrets = useCallback(() => {
    setPassphrase('');
    setEntryName('');
    setEntryValue('');
    setLoginOrigin('');
    setLoginUser('');
    setLoginPass('');
    setEditingLogin(null);
    setConfirmErase(false);
  }, []);

  const applyStatus = useCallback(
    (r: VaultReply) => {
      const prev = stateRef.current;
      const next = {
        exists: r.exists ?? prev.exists,
        unlocked: r.unlocked ?? false,
        generation: r.generation ?? null,
      };
      // Another tab wiped/erased/recreated/locked the vault: close this
      // stale editor and drop anything typed into it.
      if (
        prev.exists !== null &&
        (next.exists !== prev.exists || next.generation !== prev.generation || (prev.unlocked && !next.unlocked))
      )
        clearSecrets();
      stateRef.current = next;
      setExists(next.exists);
      setUnlocked(next.unlocked);
      setGeneration(next.generation);
      if (r.names) setNames(r.names);
      if (!next.unlocked) setLogins([]);
    },
    [clearSecrets],
  );

  const refreshLogins = useCallback(async () => {
    try {
      const r = await vaultRequest('login-list');
      setLogins(r.logins ?? []);
      applyStatus(r);
    } catch {
      setLogins([]);
    }
  }, [applyStatus]);

  const refresh = useCallback(async () => {
    try {
      const r = await vaultRequest('status');
      applyStatus(r);
      if (r.unlocked) void refreshLogins();
    } catch {
      setExists(false);
      setUnlocked(false);
    }
  }, [applyStatus, refreshLogins]);

  useEffect(() => {
    void refresh();
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && VAULT_STORAGE_KEY in changes) void refresh();
    };
    chrome.storage?.onChanged?.addListener(onChanged);
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => {
      chrome.storage?.onChanged?.removeListener(onChanged);
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);

  const act = (fn: () => Promise<string>) => async () => {
    setError('');
    setNotice('');
    try {
      setNotice(await fn());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setPassphrase('');
    await refresh();
  };

  return (
    <SettingsCard
      title="Experimental vault"
      description={`${VAULT_UNAUDITED_LABEL} AES-GCM encrypted on this device; manual passphrase unlock; auto-locks after 5 minutes. Vault contents are never sent to a model.`}
      className="flex flex-col gap-3">
      {error ? <Notice tone="error">{error}</Notice> : null}
      {notice ? <Notice tone="ok">{notice}</Notice> : null}
      {exists === null ? (
        <p className="text-sm text-nb-muted">…</p>
      ) : !exists ? (
        <div className="flex flex-wrap gap-2">
          <input
            aria-label="New vault passphrase"
            type="password"
            autoComplete="new-password"
            value={passphrase}
            onChange={e => setPassphrase(e.target.value)}
            placeholder="Choose a passphrase"
            className={inputCls}
          />
          <Button
            onClick={act(async () => {
              if (passphrase.length < 8) throw new Error('Use at least 8 characters');
              applyStatus(await vaultRequest('create', { passphrase }));
              return 'Vault created and unlocked';
            })}>
            Create vault
          </Button>
        </div>
      ) : !unlocked ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-nb-muted">
            Locked. Entries: {names.length ? names.join(', ') : '(none)'} — names only, values stay encrypted.
          </p>
          <div className="flex flex-wrap gap-2">
            <input
              aria-label="Vault passphrase"
              type="password"
              autoComplete="current-password"
              value={passphrase}
              onChange={e => setPassphrase(e.target.value)}
              placeholder="Passphrase"
              className={inputCls}
            />
            <Button
              onClick={act(async () => {
                applyStatus(await vaultRequest('unlock', { passphrase, generation: generation ?? undefined }));
                return 'Vault unlocked';
              })}>
              Unlock
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-nb-muted">Unlocked. Entries: {names.length ? names.join(', ') : '(none)'}</p>
          <div className="flex flex-wrap gap-2">
            <input
              aria-label="Entry name"
              value={entryName}
              onChange={e => setEntryName(e.target.value)}
              placeholder="Entry name"
              className={inputCls}
            />
            <input
              aria-label="Entry value"
              type="password"
              value={entryValue}
              onChange={e => setEntryValue(e.target.value)}
              placeholder="Secret value"
              className={inputCls}
            />
            <Button
              onClick={act(async () => {
                if (!entryName.trim() || !entryValue) throw new Error('Name and value required');
                applyStatus(await vaultRequest('put', { name: entryName.trim(), value: entryValue, generation }));
                setEntryName('');
                setEntryValue('');
                return 'Entry saved encrypted';
              })}>
              Save entry
            </Button>
          </div>
          <div className="flex flex-wrap gap-2">
            {names.map(name => (
              <Button
                key={name}
                variant="ghost"
                onClick={act(async () => {
                  applyStatus(await vaultRequest('remove', { name, generation }));
                  return `Removed ${name}`;
                })}>
                Remove {name}
              </Button>
            ))}
          </div>

          <div className="flex flex-col gap-2 border-t border-nb-border pt-3">
            <p className="text-sm font-medium">Saved logins</p>
            <p className="text-sm text-nb-muted">
              Stored encrypted in the vault. Passwords are never shown — not to the agent, and not to you: no reveal,
              copy or plaintext export, only edit (new password) or delete. LumaTrail fills it directly on the exact
              site after your approval (or automatically, only if you choose that per login). One-time codes stay your
              step.
            </p>
            {logins.map(l => (
              <div key={l.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span>
                  {l.origin} · {l.maskedUsername} · {'••••••••'} ·{' '}
                  {l.permission === 'auto' ? 'Use automatically' : 'Always ask'}
                </span>
                <Button
                  variant="ghost"
                  onClick={act(async () => {
                    setEditingLogin(l.id);
                    setLoginOrigin(l.origin);
                    setLoginUser('');
                    setLoginPass('');
                    setLoginPerm(l.permission === 'auto' ? 'auto' : 'ask');
                    return 'Editing login — re-enter username; leave password blank to keep it';
                  })}>
                  Edit
                </Button>
                <Button
                  variant="ghost"
                  onClick={act(async () => {
                    applyStatus(await vaultRequest('login-remove', { id: l.id, generation }));
                    await refreshLogins();
                    return 'Login removed';
                  })}>
                  Remove
                </Button>
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <input
                aria-label="Login site"
                value={loginOrigin}
                onChange={e => setLoginOrigin(e.target.value)}
                placeholder="Site (https://amazon.in)"
                className={inputCls}
              />
              <input
                aria-label="Login username"
                value={loginUser}
                onChange={e => setLoginUser(e.target.value)}
                placeholder="Username / email / phone"
                autoComplete="off"
                className={inputCls}
              />
              <input
                aria-label="Login password"
                type="password"
                value={loginPass}
                onChange={e => setLoginPass(e.target.value)}
                placeholder={editingLogin ? 'New password (blank = keep)' : 'Password'}
                autoComplete="new-password"
                className={inputCls}
              />
              <select
                aria-label="Login permission"
                value={loginPerm}
                onChange={e => setLoginPerm(e.target.value as 'ask' | 'auto')}
                className={inputCls}>
                <option value="ask">Always ask before using</option>
                <option value="auto">Use this login automatically</option>
              </select>
              <Button
                onClick={act(async () => {
                  const login = {
                    origin: loginOrigin,
                    username: loginUser,
                    password: loginPass,
                    permission: loginPerm,
                  };
                  applyStatus(
                    await vaultRequest(editingLogin ? 'login-update' : 'login-add', {
                      ...(editingLogin ? { id: editingLogin } : {}),
                      login,
                      generation,
                    }),
                  );
                  setLoginOrigin('');
                  setLoginUser('');
                  setLoginPass('');
                  setLoginPerm('ask');
                  setEditingLogin(null);
                  await refreshLogins();
                  return 'Login saved encrypted';
                })}>
                {editingLogin ? 'Save login changes' : 'Add login'}
              </Button>
              {editingLogin ? (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setEditingLogin(null);
                    setLoginOrigin('');
                    setLoginUser('');
                    setLoginPass('');
                  }}>
                  Cancel edit
                </Button>
              ) : null}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="ghost"
              onClick={act(async () => {
                const r = await vaultRequest('move-provider-keys', { generation });
                applyStatus(r);
                return `Moved ${r.moved ?? 0} provider key(s) into the vault; plain copies deleted. Unlock before runs.`;
              })}>
              Move provider API keys into vault
            </Button>
            <Button
              variant="ghost"
              onClick={act(async () => {
                applyStatus(await vaultRequest('lock'));
                clearSecrets();
                return 'Vault locked';
              })}>
              Lock now
            </Button>
          </div>
        </div>
      )}
      {exists ? (
        confirmErase ? (
          <div className="flex gap-2">
            <Button
              variant="danger"
              onClick={act(async () => {
                applyStatus(await vaultRequest('erase', { generation }));
                clearSecrets();
                return 'Vault erased. Vault-stored keys are gone.';
              })}>
              Confirm erase vault
            </Button>
            <Button variant="ghost" onClick={() => setConfirmErase(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <Button variant="danger" className="self-start" onClick={() => setConfirmErase(true)}>
            Erase vault
          </Button>
        )
      ) : null}
    </SettingsCard>
  );
}

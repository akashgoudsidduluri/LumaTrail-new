// Settings → Memory → Experimental vault. Passphrase never stored; unlock
// also unlocks the worker session so vault-stored API keys can be used.
import { useCallback, useEffect, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import { VAULT_UNAUDITED_LABEL } from '@src/lumatrail/vault';
import {
  createVault,
  eraseVault,
  lockVault,
  moveProviderKeyToVault,
  readVaultRecord,
  unlockVault,
  vaultPut,
  vaultRemove,
  vaultSession,
} from '@src/store/vault';
import { keysStorage, providersStorage } from '@src/store/settings';
import { VAULT_REQUEST } from '@src/ui/protocol';

const inputCls =
  'rounded-lg border border-nb-border bg-nb-bg px-3 py-2 text-[15px] focus:border-nb-accent focus:outline-none';

export function VaultCard() {
  const [exists, setExists] = useState<boolean | null>(null);
  const [names, setNames] = useState<string[]>([]);
  const [unlocked, setUnlocked] = useState(false);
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

  const refreshLogins = useCallback(async () => {
    const r = (await chrome.runtime.sendMessage({ type: VAULT_REQUEST, op: 'login-list' }).catch(() => null)) as {
      ok?: boolean;
      logins?: typeof logins;
    } | null;
    setLogins(r?.ok && r.logins ? r.logins : []);
  }, []);

  const refresh = useCallback(async () => {
    const record = await readVaultRecord();
    setExists(!!record);
    setNames(vaultSession.unlocked ? vaultSession.names() : (record?.entryNames ?? []));
    setUnlocked(vaultSession.unlocked);
    if (vaultSession.unlocked) void refreshLogins();
  }, [refreshLogins]);
  useEffect(() => {
    void refresh();
    vaultSession.onLock = () => void refresh();
    return () => {
      vaultSession.onLock = null;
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
              await createVault(passphrase);
              await chrome.runtime.sendMessage({ type: VAULT_REQUEST, op: 'unlock', passphrase }).catch(() => null);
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
                await unlockVault(passphrase);
                const worker = (await chrome.runtime
                  .sendMessage({ type: VAULT_REQUEST, op: 'unlock', passphrase })
                  .catch(() => null)) as { ok?: boolean } | null;
                return worker?.ok ? 'Vault unlocked (this page + agent worker)' : 'Vault unlocked (this page)';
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
                await vaultPut(entryName.trim(), entryValue);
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
                  await vaultRemove(name);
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
                  {l.origin} · {l.maskedUsername} · {'••••••••'} · {l.permission === 'auto' ? 'Use automatically' : 'Always ask'}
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
                    const r = (await chrome.runtime.sendMessage({
                      type: VAULT_REQUEST,
                      op: 'login-remove',
                      id: l.id,
                    })) as { ok?: boolean; error?: string };
                    if (!r?.ok) throw new Error(r?.error ?? 'Remove failed');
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
                  const r = (await chrome.runtime.sendMessage(
                    editingLogin
                      ? { type: VAULT_REQUEST, op: 'login-update', id: editingLogin, login }
                      : { type: VAULT_REQUEST, op: 'login-add', login },
                  )) as { ok?: boolean; error?: string };
                  if (!r?.ok) throw new Error(r?.error ?? 'Save failed — is the vault unlocked?');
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
                const [providers, keys] = await Promise.all([providersStorage.get(), keysStorage.get()]);
                const movable = providers.filter(p => keys[p.id]);
                if (!movable.length) throw new Error('No plain-stored provider keys to move');
                for (const p of movable) await moveProviderKeyToVault(p.id);
                return `Moved ${movable.length} provider key(s) into the vault; plain copies deleted. Unlock before runs.`;
              })}>
              Move provider API keys into vault
            </Button>
            <Button
              variant="ghost"
              onClick={act(async () => {
                lockVault();
                await chrome.runtime.sendMessage({ type: VAULT_REQUEST, op: 'lock' }).catch(() => null);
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
                await eraseVault();
                await chrome.runtime.sendMessage({ type: VAULT_REQUEST, op: 'lock' }).catch(() => null);
                setConfirmErase(false);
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

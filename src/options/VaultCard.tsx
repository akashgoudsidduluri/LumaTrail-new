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

  const refresh = useCallback(async () => {
    const record = await readVaultRecord();
    setExists(!!record);
    setNames(vaultSession.unlocked ? vaultSession.names() : (record?.entryNames ?? []));
    setUnlocked(vaultSession.unlocked);
  }, []);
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

// Principal-bound surfaces (.30.7 P0-01): every Settings/Welcome
// surface is bound to the current principal. A principal switch
// (sign-in, sign-out, account-to-account, local principal rotation)
// bumps the epoch synchronously from the storage change itself —
// never from focus, never from a count of changed keys — and the
// caller remounts the whole surface by key, so no expanded
// conversation, draft, notice or captured page content from the old
// principal can remain visible under the new one. Async loads must
// also capture the epoch and discard results that land after it
// changes (see MemoryControls).
import { useEffect, useState } from 'react';
import { LOCAL_PRINCIPAL_KEY, SYNC_CONFIG_KEY, principalSwitch } from '@src/store/principal';

export function usePrincipalEpoch(): number {
  const [epoch, setEpoch] = useState(0);
  useEffect(() => {
    const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local') return;
      const sync = changes[SYNC_CONFIG_KEY];
      const local = changes[LOCAL_PRINCIPAL_KEY];
      // First minting of the local principal (.31 P1-08) is
      // initialization of the same signed-out owner, not a switch:
      // remounting here ate the first-fact draft mid-add. Rotation
      // or deletion of an existing id still remounts.
      const localSwitch = !!local && typeof local.oldValue === 'string' && local.oldValue !== local.newValue;
      if ((sync && principalSwitch(sync.oldValue, sync.newValue)) || localSwitch) setEpoch(e => e + 1);
    };
    chrome.storage?.onChanged?.addListener(listener);
    return () => chrome.storage?.onChanged?.removeListener(listener);
  }, []);
  return epoch;
}

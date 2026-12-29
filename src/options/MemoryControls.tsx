// Settings → Memory → view / export (redacted) / erase conversation memory.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import {
  deleteConversation,
  deletePrincipalMemory,
  getEntries,
  listConversations,
  sealedConversationCount,
} from '@src/store/conversations';
import {
  SEALED_LEGACY_MESSAGE,
  SYNC_CONFIG_KEY,
  currentPrincipal,
  principalStillCurrent,
  principalSwitch,
} from '@src/store/principal';
import { DEFAULT_SETTINGS, settingsStorage } from '@src/store/settings';
import { exportMemoryRedacted, summarizeConversation } from '@src/lumatrail/memory-controls';
import type { ConversationMemory } from '@src/lumatrail/memory-controls';
import { BUILD_ID } from '@src/lumatrail/build-id';
import { VAULT_REQUEST } from '@src/ui/protocol';
import { classifyScrubReply } from './export-scrub';

export function MemoryControls() {
  const [items, setItems] = useState<ConversationMemory[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [notice, setNotice] = useState('');
  const [quarantined, setQuarantined] = useState(0);

  // Principal+generation binding (.30.7 P0-01): this view belongs to
  // one principal. A switch synchronously clears every piece of
  // state (list, expanded conversation, notice, confirm) and bumps
  // the generation so an async load started under the old principal
  // can never repopulate the view under the new one. Focus and the
  // number of changed storage keys are not ownership boundaries.
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const gen = generation.current;
    const principal = await currentPrincipal().catch(() => '');
    const conversations = await listConversations();
    const summarized: ConversationMemory[] = [];
    for (const c of conversations) summarized.push(summarizeConversation(c, await getEntries(c.id)));
    const sealed = await sealedConversationCount().catch(() => 0);
    if (gen !== generation.current) return;
    if (principal && (await currentPrincipal().catch(() => '')) !== principal) return;
    setItems(summarized);
    setQuarantined(sealed);
  }, []);
  useEffect(() => {
    void refresh();
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area !== 'local') return;
      const sync = changes[SYNC_CONFIG_KEY];
      if (sync && principalSwitch(sync.oldValue, sync.newValue)) {
        generation.current += 1;
        setItems(null);
        setOpenId(null);
        setConfirmAll(false);
        setNotice('');
        setQuarantined(0);
        void refresh();
        return;
      }
      // A wipe in another tab clears this snapshot; export re-reads.
      if (Object.keys(changes).length > 3) {
        generation.current += 1;
        setItems([]);
        setOpenId(null);
        void refresh();
      }
    };
    chrome.storage?.onChanged?.addListener(onChanged);
    return () => chrome.storage?.onChanged?.removeListener(onChanged);
  }, [refresh]);

  const exportRedacted = async () => {
    // Owner+generation captured at click (.30.11): a late scrub reply
    // landing after an A->B switch must download nothing under B.
    const gen = generation.current;
    const principal = await currentPrincipal().catch(() => '');
    const settings = await settingsStorage.get().catch(() => DEFAULT_SETTINGS);
    const built = exportMemoryRedacted({
      profileName: settings.profileName,
      customInstructions: settings.customInstructions,
      conversations: await (async () => {
        const cs = await listConversations(undefined, principal || undefined);
        const out: ConversationMemory[] = [];
        for (const c of cs) out.push(summarizeConversation(c, await getEntries(c.id)));
        // Never repopulate A's list into B's view from a late export.
        if (gen === generation.current) setItems(out);
        return out;
      })(),
      buildId: BUILD_ID,
    });
    // The worker owns the unlocked vault (.25 A): it scrubs vault values
    // out of the export so plaintext never enters this page. If the
    // worker cannot scrub, fail instead of downloading unscrubbed text.
    if (gen !== generation.current || !(await principalStillCurrent(principal))) {
      setNotice('Export cancelled: the signed-in account changed — nothing was downloaded.');
      void refresh();
      return;
    }
    const scrubbed = classifyScrubReply(
      await chrome.runtime.sendMessage({ type: VAULT_REQUEST, op: 'scrub', text: built }).catch(() => null),
    );
    if (!scrubbed.ok) {
      // Distinct malformed / locked / unavailable (.31 P1-05); never
      // fall back to the raw unscrubbed `built` text.
      setNotice(scrubbed.message);
      return;
    }
    // Final commit check as the last await before the click (.30.11):
    // the scrub itself is async, so the pre-scrub check above cannot
    // bind the download. No await between here and a.click().
    if (gen !== generation.current || !(await principalStillCurrent(principal))) {
      setNotice('Export cancelled: the signed-in account changed — nothing was downloaded.');
      void refresh();
      return;
    }
    const markdown = scrubbed.text;
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'lumatrail-memory-redacted.md' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    setNotice('Redacted memory export downloaded');
  };

  return (
    <SettingsCard
      title="Conversation memory"
      description="Your own messages are shown here. Captured page content attached to a message is not your writing and is left out. Export is redacted; erase removes the conversation, its entries, attachments and run record."
      className="flex flex-col gap-3">
      {notice ? <Notice tone="ok">{notice}</Notice> : null}
      {items === null ? (
        <p className="text-sm text-nb-muted">…</p>
      ) : items.length === 0 ? (
        <p className="text-sm text-nb-muted">No conversations stored.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {items.map(item => (
            <li key={item.id} className="rounded-lg border border-nb-border px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{item.title}</span>
                <span className="text-sm text-nb-muted">
                  {item.userFacts.length} user message(s) · {item.entryCount} entries
                </span>
                <Button variant="ghost" onClick={() => setOpenId(openId === item.id ? null : item.id)}>
                  {openId === item.id ? 'Hide' : 'View'}
                </Button>
                <Button
                  variant="danger"
                  onClick={() =>
                    void deleteConversation(item.id).then(async () => {
                      setNotice(`Erased “${item.title}”`);
                      await refresh();
                    })
                  }>
                  Erase
                </Button>
              </div>
              {openId === item.id ? (
                item.userFacts.length ? (
                  <ul className="mt-2 list-disc pl-5 text-sm">
                    {item.userFacts.map((fact, i) => (
                      <li key={i}>{fact}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-2 text-sm text-nb-muted">(no user messages)</p>
                )
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {quarantined > 0 ? (
        <div className="rounded-lg border border-amber-300 px-3 py-2 text-sm dark:border-amber-800">
          <p>
            {quarantined} sealed legacy conversation(s) are held on this device. {SEALED_LEGACY_MESSAGE}
          </p>
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => void exportRedacted()}>Export memory (redacted)</Button>
        {confirmAll ? (
          <>
            <Button
              variant="danger"
              onClick={() =>
                void (async () => {
                  await deletePrincipalMemory();
                  await settingsStorage.set(s => ({ ...s, profileName: '', customInstructions: '' }));
                  setConfirmAll(false);
                  setNotice(
                    'Your conversation memory, profile name and instructions erased. Other accounts and sealed legacy data were not touched.',
                  );
                  await refresh();
                })()
              }>
              Confirm erase all memory
            </Button>
            <Button variant="ghost" onClick={() => setConfirmAll(false)}>
              Cancel
            </Button>
          </>
        ) : (
          <Button variant="danger" onClick={() => setConfirmAll(true)}>
            Erase all memory
          </Button>
        )}
      </div>
    </SettingsCard>
  );
}

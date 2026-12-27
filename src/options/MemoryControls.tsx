// Settings → Memory → view / export (redacted) / erase conversation memory.
import { useCallback, useEffect, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import {
  claimQuarantinedConversations,
  deleteConversation,
  deleteEverything,
  discardQuarantinedConversations,
  getEntries,
  listConversations,
  quarantinedConversations,
} from '@src/store/conversations';
import { DEFAULT_SETTINGS, settingsStorage } from '@src/store/settings';
import { exportMemoryRedacted, summarizeConversation } from '@src/lumatrail/memory-controls';
import type { ConversationMemory } from '@src/lumatrail/memory-controls';
import { BUILD_ID } from '@src/lumatrail/build-id';
import { VAULT_REQUEST } from '@src/ui/protocol';

export function MemoryControls() {
  const [items, setItems] = useState<ConversationMemory[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [notice, setNotice] = useState('');
  const [quarantined, setQuarantined] = useState(0);

  const refresh = useCallback(async () => {
    const conversations = await listConversations();
    const summarized: ConversationMemory[] = [];
    for (const c of conversations) summarized.push(summarizeConversation(c, await getEntries(c.id)));
    setItems(summarized);
    setQuarantined((await quarantinedConversations().catch(() => [])).length);
  }, []);
  useEffect(() => {
    void refresh();
    // .28 A1: a wipe in another tab clears this snapshot; export re-reads.
    const onChanged = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && Object.keys(changes).length > 3) {
        setItems([]);
        setOpenId(null);
        void refresh();
      }
    };
    const onFocus = () => void refresh();
    chrome.storage?.onChanged?.addListener(onChanged);
    window.addEventListener('focus', onFocus);
    return () => {
      chrome.storage?.onChanged?.removeListener(onChanged);
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);

  const exportRedacted = async () => {
    const settings = await settingsStorage.get().catch(() => DEFAULT_SETTINGS);
    const built = exportMemoryRedacted({
      profileName: settings.profileName,
      customInstructions: settings.customInstructions,
      conversations: await (async () => {
        const cs = await listConversations();
        const out: ConversationMemory[] = [];
        for (const c of cs) out.push(summarizeConversation(c, await getEntries(c.id)));
        setItems(out);
        return out;
      })(),
      buildId: BUILD_ID,
    });
    // The worker owns the unlocked vault (.25 A): it scrubs vault values
    // out of the export so plaintext never enters this page. If the
    // worker cannot scrub, fail instead of downloading unscrubbed text.
    const scrubbed = (await chrome.runtime
      .sendMessage({ type: VAULT_REQUEST, op: 'scrub', text: built })
      .catch(() => null)) as { ok?: boolean; text?: string; error?: string } | null;
    if (!scrubbed?.ok || typeof scrubbed.text !== 'string') {
      setNotice(`Export failed: ${scrubbed?.error ?? 'vault worker did not respond'} — nothing was downloaded.`);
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
      description="Only what you wrote is shown as facts — nothing inferred from pages. Export is redacted; erase removes the conversation, its entries, attachments and run record."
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
            {quarantined} legacy conversation(s) have no account owner and are quarantined: no account can see, export
            or sync them. Claim them for the current account/local space only if they are yours, or discard them.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button
              onClick={() =>
                void claimQuarantinedConversations().then(async n => {
                  setNotice(`Claimed ${n} legacy conversation(s) for the current account/local space`);
                  await refresh();
                })
              }>
              Claim legacy conversations
            </Button>
            <Button
              variant="danger"
              onClick={() =>
                void discardQuarantinedConversations().then(async n => {
                  setNotice(`Discarded ${n} quarantined legacy conversation(s)`);
                  await refresh();
                })
              }>
              Discard quarantined
            </Button>
          </div>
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
                  await deleteEverything();
                  await settingsStorage.set(s => ({ ...s, profileName: '', customInstructions: '' }));
                  setConfirmAll(false);
                  setNotice('All conversation memory, profile name and instructions erased');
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

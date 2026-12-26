// Settings → Data: the Privacy choices, how much is stored, where to delete one conversation, the conversations the previous version left
// (export or delete), and Delete everything, which the worker carries out so that running tasks stop first.
import { useEffect, useRef, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import { PrivacyCard } from './PrivacyCard';
import { ConnectorsCard } from './ConnectorsCard';
import { SyncCard } from './SyncCard';
import { WatchesCard } from './WatchesCard';
import { RelayCard } from './RelayCard';
import { t } from '@src/ui/i18n';
import { DATA_REQUEST } from '@src/ui/protocol';
import { useStorage } from '@src/ui/hooks';
import { deleteOldChats, oldChatsFilename, oldChatsMarkdown, oldChatsStorage, readOldChats } from '@src/store/legacy';
import type { OldChat } from '@src/store/legacy';

const NO_CHATS: OldChat[] = [];

/** Saves the old conversations as one Markdown file, through an anchor's download. */
async function exportOldChats(): Promise<void> {
  const now = Date.now();
  const url = URL.createObjectURL(new Blob([oldChatsMarkdown(await readOldChats(), now)], { type: 'text/markdown' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: oldChatsFilename(now) });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** The old version's conversations, shown while there are any. */
function PreviousCard({ onDeleted }: { onDeleted: () => void }) {
  const chats = useStorage(oldChatsStorage, NO_CHATS);
  const [confirming, setConfirming] = useState(false);
  if (!chats.length) return null;
  return (
    <SettingsCard
      title={t('data.previous')}
      description={t(chats.length === 1 ? 'data.previousHintOne' : 'data.previousHint', { count: chats.length })}
      className="flex flex-col gap-2">
      {confirming ? (
        <div className="flex gap-2">
          <Button
            variant="danger"
            onClick={() =>
              void deleteOldChats().then(() => {
                setConfirming(false);
                onDeleted();
              })
            }>
            {t('data.previousConfirm')}
          </Button>
          <Button variant="ghost" onClick={() => setConfirming(false)}>
            {t('common.cancel')}
          </Button>
        </div>
      ) : (
        <div className="flex gap-2">
          <Button onClick={() => void exportOldChats()}>{t('history.export')}</Button>
          <Button variant="danger" onClick={() => setConfirming(true)}>
            {t('history.delete')}
          </Button>
        </div>
      )}
    </SettingsCard>
  );
}

function size(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function DataSection() {
  const [used, setUsed] = useState<number | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const syncRef = useRef<HTMLDivElement>(null);
  // Deep link options.html#data (account card "Full sync settings"):
  // land on Sync, the card that link is about. The Advanced phone-relay
  // <details> below stays collapsed until the user opens it.
  useEffect(() => {
    const scrollIfData = () => {
      if (location.hash === '#data') {
        requestAnimationFrame(() => syncRef.current?.scrollIntoView({ block: 'start' }));
      }
    };
    scrollIfData();
    window.addEventListener('hashchange', scrollIfData);
    return () => window.removeEventListener('hashchange', scrollIfData);
  }, []);
  const [confirming, setConfirming] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const measure = () =>
    void navigator.storage
      ?.estimate()
      .then(e => setUsed(e.usage ?? null))
      .catch(() => setUsed(null));
  useEffect(measure, []);
  return (
    <div className="flex flex-col gap-6">
      <h2 className="sr-only">{t('settings.nav.data')}</h2>
      <PrivacyCard />
      <div id="data-sync" ref={syncRef} className="scroll-mt-4">
        <SyncCard />
      </div>
      <WatchesCard />
      <ConnectorsCard />
      <PreviousCard onDeleted={measure} />
      <details
        id="data-relay"
        className="flex flex-col gap-6"
        open={advancedOpen}
        onToggle={e => setAdvancedOpen((e.target as HTMLDetailsElement).open)}>
        <summary className="cursor-pointer text-sm font-medium">Advanced: phone relay</summary>
        <div className="mt-4 flex flex-col gap-6">
          <RelayCard />
        </div>
      </details>
      <SettingsCard
        title={t('data.everything')}
        description={`${used === null ? '' : `${t('data.usageLine', { used: size(used) })} `}${t('data.conversationsHint')} ${t('data.everythingHint')}`}
        className="flex flex-col gap-2">
        {deleted ? <Notice tone="ok">{t('data.deleted')}</Notice> : null}
        {deleteError ? <Notice tone="warn">{deleteError}</Notice> : null}
        {confirming ? (
          <div className="flex gap-2">
            <Button
              variant="danger"
              onClick={() =>
                void chrome.runtime
                  .sendMessage({ type: DATA_REQUEST, op: 'delete-all' })
                  .then((reply: { ok?: boolean; error?: string } | undefined) => {
                    setConfirming(false);
                    // Honest result: only claim deletion when the worker confirms it.
                    if (reply?.ok) {
                      setDeleted(true);
                      setDeleteError('');
                    } else {
                      setDeleted(false);
                      setDeleteError(`Delete everything failed: ${reply?.error ?? 'no response from worker'}`);
                    }
                    measure();
                  })
                  .catch((e: unknown) => {
                    setConfirming(false);
                    setDeleteError(`Delete everything failed: ${e instanceof Error ? e.message : String(e)}`);
                  })
              }>
              {t('data.everythingConfirm')}
            </Button>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        ) : (
          <Button className="self-start" variant="danger" onClick={() => setConfirming(true)}>
            {t('data.everything')}
          </Button>
        )}
      </SettingsCard>
    </div>
  );
}

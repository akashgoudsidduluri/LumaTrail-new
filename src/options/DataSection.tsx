// Settings → Data: the Privacy choices, how much is stored, where to delete one conversation, the conversations the previous version left
// (export or delete), and Delete everything, which the worker carries out so that running tasks stop first.
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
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
import { DELETE_ACCOUNT_SCOPE_NOTE, LOCAL_DELETE_SCOPE_NOTE, SIGN_OUT_SCOPE_NOTE } from '@src/store/sync';
import { currentPrincipal, principalStillCurrent } from '@src/store/principal';

const NO_CHATS: OldChat[] = [];

/** Saves the old conversations as one Markdown file, through an anchor's download. */
async function exportOldChats(): Promise<void> {
  // Owner captured at click (.30.11): no late download under a
  // different principal than the one that asked for the export.
  const owner = await currentPrincipal().catch(() => '');
  const now = Date.now();
  const markdown = oldChatsMarkdown(await readOldChats(), now);
  if (typeof markdown !== 'string' || !(await principalStillCurrent(owner))) return;
  const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown' }));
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
          <Button onClick={() => void exportOldChats()}>Export as Markdown</Button>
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

type DataGroup = 'watches' | 'connectors' | 'relay';

/** .29 Data split: secondary groups start collapsed behind one labelled
 *  row each, so the page opens on Privacy + Sync + Delete only. */
function CollapsedGroup({
  id,
  title,
  hint,
  open,
  onToggle,
  children,
}: {
  id: string;
  title: string;
  hint: string;
  open: boolean;
  onToggle: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <details id={id} open={open} onToggle={e => onToggle((e.target as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer rounded-xl border border-nb-border bg-nb-bg px-5 py-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-nb-accent sm:px-8">
        <span className="text-base font-medium">{title}</span> <span className="text-sm text-nb-muted">{hint}</span>
      </summary>
      <div className="mt-4 flex flex-col gap-6">{children}</div>
    </details>
  );
}

export function DataSection() {
  const [used, setUsed] = useState<number | null>(null);
  const [openGroups, setOpenGroups] = useState<ReadonlySet<DataGroup>>(new Set());
  const setGroup = (group: DataGroup, open: boolean) =>
    setOpenGroups(prev => {
      const next = new Set(prev);
      if (open) next.add(group);
      else next.delete(group);
      return next;
    });
  const jumpTo = (group: DataGroup) => {
    setGroup(group, true);
    requestAnimationFrame(() => document.getElementById(`data-${group}`)?.scrollIntoView({ block: 'start' }));
  };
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
      <nav aria-label={t('settings.nav.data')} className="flex flex-wrap gap-2 text-sm">
        {(
          [
            ['watches', 'Watches'],
            ['connectors', 'Connectors'],
            ['relay', 'Phone relay'],
          ] as Array<[DataGroup, string]>
        ).map(([group, label]) => (
          <Button key={group} variant="ghost" onClick={() => jumpTo(group)}>
            {label}
          </Button>
        ))}
      </nav>
      <PrivacyCard />
      <div id="data-sync" ref={syncRef} className="scroll-mt-4">
        <SyncCard />
      </div>
      <CollapsedGroup
        id="data-watches"
        title="Watches"
        hint="Price/page monitoring you created."
        open={openGroups.has('watches')}
        onToggle={open => setGroup('watches', open)}>
        <WatchesCard />
      </CollapsedGroup>
      <CollapsedGroup
        id="data-connectors"
        title="Connectors (experimental)"
        hint="Gmail, Drive, GitHub and Calendar access."
        open={openGroups.has('connectors')}
        onToggle={open => setGroup('connectors', open)}>
        <ConnectorsCard />
      </CollapsedGroup>
      <PreviousCard onDeleted={measure} />
      <CollapsedGroup
        id="data-relay"
        title="Advanced: phone relay"
        hint="Send/stop from your phone; approvals stay here."
        open={openGroups.has('relay')}
        onToggle={open => setGroup('relay', open)}>
        <RelayCard />
      </CollapsedGroup>
      <SettingsCard
        title={t('data.everything')}
        description={`${used === null ? '' : `${t('data.usageLine', { used: size(used) })} `}${t('data.conversationsHint')} ${t('data.everythingHint')}`}
        className="flex flex-col gap-2">
        <ul className="list-disc pl-5 text-sm text-nb-muted">
          <li>
            <strong>Delete everything (below):</strong> {LOCAL_DELETE_SCOPE_NOTE}
          </li>
          <li>
            <strong>Sign out</strong> (Sync card above): {SIGN_OUT_SCOPE_NOTE}
          </li>
          <li>
            <strong>Delete sync account</strong> (Sync card above): {DELETE_ACCOUNT_SCOPE_NOTE} Remote backups are that
            synced ciphertext; an exported backup file is yours to delete wherever you saved it.
          </li>
        </ul>
        {deleted ? (
          <Notice tone="ok" onDismiss={() => setDeleted(false)} dismissLabel={t('common.close')}>
            {t('data.deleted')}
          </Notice>
        ) : null}
        {deleteError ? (
          <Notice tone="warn" onDismiss={() => setDeleteError('')} dismissLabel={t('common.close')}>
            {deleteError}
          </Notice>
        ) : null}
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
          <Button
            className="self-start"
            variant="danger"
            onClick={() => {
              setDeleted(false);
              setDeleteError('');
              setConfirming(true);
            }}>
            {t('data.everything')}
          </Button>
        )}
      </SettingsCard>
    </div>
  );
}

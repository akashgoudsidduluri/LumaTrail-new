// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// Settings → Memory → long-term facts (Stage 4): view, add your own,
// edit, erase, export. Agent proposals arrive on a card in the panel and
// are stored only after approval; sensitive facts are refused.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import { MEMORY_PROMPT_MAX_CHARS, MEMORY_SCOPES, memoryPromptBlock } from '@src/lumatrail/long-term-memory';
import type { MemoryFact, MemoryScope } from '@src/lumatrail/long-term-memory';
import { MEMORY_REQUEST } from '@src/ui/protocol';

interface MemoryReply {
  ok?: boolean;
  error?: string;
  generation?: string;
  workspace?: string;
  facts?: MemoryFact[];
  legacyCount?: number;
  imported?: number;
  markdown?: string;
}
const memoryCommand = (op: string, extra: Record<string, unknown> = {}): Promise<MemoryReply> =>
  chrome.runtime.sendMessage({ type: MEMORY_REQUEST, op, ...extra }).catch((e: unknown) => ({
    ok: false,
    error: String(e),
  }));

export function LongTermMemoryCard() {
  const [facts, setFacts] = useState<MemoryFact[] | null>(null);
  const [draft, setDraft] = useState('');
  const [scope, setScope] = useState<MemoryScope>('global');
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [notice, setNotice] = useState('');
  const [binding, setBinding] = useState<{ generation: string; workspace: string } | null>(null);
  const [legacyCount, setLegacyCount] = useState(0);
  const bindingRef = useRef<{ generation: string; workspace: string } | null>(null);

  // .28 A1: the worker owns facts. This view only holds a snapshot bound
  // to a generation+workspace; any invalidation clears editors/drafts.
  // .30: a generation/workspace change observed on ANY refresh (focus
  // included) clears drafts — even when the wipe removed no storage key
  // this tab was watching (empty-store wipe, Codex .28).
  const applySnapshot = useCallback((reply: MemoryReply) => {
    if (reply.generation && reply.workspace) {
      const prev = bindingRef.current;
      if (prev && (prev.generation !== reply.generation || prev.workspace !== reply.workspace)) {
        setEditing(null);
        setEditText('');
        setDraft('');
      }
      bindingRef.current = { generation: reply.generation, workspace: reply.workspace };
      setBinding(bindingRef.current);
    }
    if (Array.isArray(reply.facts)) setFacts(reply.facts);
    if (typeof reply.legacyCount === 'number') setLegacyCount(reply.legacyCount);
  }, []);
  const invalidate = useCallback(
    async (message?: string) => {
      setEditing(null);
      setEditText('');
      setDraft('');
      setFacts([]);
      if (message) setNotice(message);
      applySnapshot(await memoryCommand('list'));
    },
    [applySnapshot],
  );
  const refresh = useCallback(async () => applySnapshot(await memoryCommand('list')), [applySnapshot]);
  // Exact prompt budget: what the model actually gets, and how many
  // stored facts the cap leaves out (newest facts win).
  const promptBlock = facts?.length ? memoryPromptBlock(facts) : null;
  const includedFacts = promptBlock ? promptBlock.split('\n').filter(line => line.startsWith('- (')).length : 0;
  const omittedFacts = facts ? facts.length - includedFacts : 0;
  useEffect(() => {
    void refresh();
    // A wipe/account change in another tab clears this snapshot+editor.
    // Correctness does not rely on this: the worker revalidates on save.
    const onChanged = (changes: Record<string, unknown>, area: string) => {
      if (area === 'local' && Object.keys(changes).some(k => k.startsWith('lt.longTermMemory') || k === 'lt.sync.v1'))
        void invalidate();
    };
    const onFocus = () => void refresh();
    chrome.storage?.onChanged?.addListener(onChanged);
    window.addEventListener('focus', onFocus);
    return () => {
      chrome.storage?.onChanged?.removeListener(onChanged);
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh, invalidate]);

  const run = async (op: string, extra: Record<string, unknown>, okNotice: string) => {
    const reply = await memoryCommand(op, { ...binding, ...extra });
    if (!reply.ok) {
      await invalidate(reply.error ?? 'Memory command failed — nothing was written.');
      return false;
    }
    applySnapshot(reply);
    setNotice(okNotice);
    return true;
  };

  const addOwn = async () => {
    if (
      await run(
        'add',
        { text: draft, scope },
        'Fact stored. It is sent to a model only when the consent card’s memory box is checked.',
      )
    )
      setDraft('');
  };

  const saveEdit = async (fact: MemoryFact) => {
    if (await run('edit', { id: fact.id, expectedVersion: fact.version ?? 1, text: editText }, 'Fact updated.'))
      setEditing(null);
  };

  const exportFacts = async () => {
    const reply = await memoryCommand('export', { ...binding });
    if (!reply.ok || typeof reply.markdown !== 'string') {
      await invalidate(reply.error ?? 'Export failed — nothing was downloaded.');
      return;
    }
    const url = URL.createObjectURL(new Blob([reply.markdown], { type: 'text/markdown' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'lumatrail-memory-facts.md' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <SettingsCard
      title="Long-term memory facts"
      description="Only facts you approved on a card, or typed here. Page content is never memorized; credentials, codes, payment, health and ID facts are refused. Each fact has a scope and expiry, and reaches a model only under the consent card’s memory box."
      className="flex flex-col gap-3">
      {notice ? (
        <Notice tone="ok" onDismiss={() => setNotice('')}>
          {notice}
        </Notice>
      ) : null}
      {binding ? (
        <p className="text-sm text-nb-muted">
          {binding.workspace === 'local-only'
            ? 'These facts belong to this device only (not signed in). Signing in shows that account’s own facts instead.'
            : `These facts belong to ${binding.workspace.replace(/^sync:[^|]*\|/, '')}. Other accounts and local-only facts stay separate.`}
        </p>
      ) : null}
      {legacyCount > 0 ? (
        <div className="flex flex-col gap-2 rounded-lg border border-nb-border px-3 py-2">
          <p className="text-sm">
            {legacyCount} fact{legacyCount === 1 ? '' : 's'} from before account separation{' '}
            {legacyCount === 1 ? 'is' : 'are'} held aside — not shown to any account, not sent to models and not synced.
            Import {legacyCount === 1 ? 'it' : 'them'} into the current workspace, or discard{' '}
            {legacyCount === 1 ? 'it' : 'them'}.
          </p>
          <div className="flex gap-2">
            <Button onClick={() => void run('import-legacy', {}, 'Earlier facts imported into this workspace.')}>
              Import into this workspace
            </Button>
            <Button variant="danger" onClick={() => void run('discard-legacy', {}, 'Earlier facts discarded.')}>
              Discard
            </Button>
          </div>
        </div>
      ) : null}
      {facts?.length ? (
        <p className="text-sm text-nb-muted" role="status">
          Prompt block: {(promptBlock?.length ?? 0).toLocaleString()} / {MEMORY_PROMPT_MAX_CHARS.toLocaleString()}{' '}
          characters · {includedFacts} of {facts.length} fact{facts.length === 1 ? '' : 's'} included
          {omittedFacts > 0
            ? ` · ${omittedFacts} omitted to fit the cap (newest facts win; erase or shorten facts to include more)`
            : ' · none omitted'}
          .
        </p>
      ) : null}
      {facts === null ? (
        <p className="text-sm text-nb-muted">…</p>
      ) : facts.length === 0 ? (
        <p className="text-sm text-nb-muted">No approved facts stored.</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {facts.map(fact => (
            <li key={fact.id} className="rounded-lg border border-nb-border px-3 py-2">
              {editing === fact.id ? (
                <div className="flex flex-col gap-2">
                  <input
                    aria-label="Edit fact"
                    value={editText}
                    maxLength={280}
                    className="rounded-lg border border-nb-border bg-nb-bg px-3 py-2 text-[15px]"
                    onChange={e => {
                      setNotice('');
                      setEditText(e.target.value);
                    }}
                  />
                  <div className="flex gap-2">
                    <Button onClick={() => void saveEdit(fact)}>Save</Button>
                    <Button variant="ghost" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{fact.text}</span>
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setEditing(fact.id);
                        setEditText(fact.text);
                      }}>
                      Edit
                    </Button>
                    <Button
                      variant="danger"
                      onClick={() =>
                        void run('erase', { id: fact.id, expectedVersion: fact.version ?? 1 }, 'Fact erased.')
                      }>
                      Erase
                    </Button>
                  </div>
                  <p className="text-sm text-nb-muted">
                    {fact.scope} · {fact.source} · approved {new Date(fact.approvedAt).toISOString().slice(0, 10)} ·
                    expires {new Date(fact.expiresAt).toISOString().slice(0, 10)}
                  </p>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <input
          aria-label="Add a fact about yourself"
          value={draft}
          maxLength={280}
          placeholder="Add a fact about yourself…"
          className="min-w-64 flex-1 rounded-lg border border-nb-border bg-nb-bg px-3 py-2 text-[15px]"
          onChange={e => {
            setNotice('');
            setDraft(e.target.value);
          }}
        />
        <select
          aria-label="Fact scope"
          value={scope}
          className="rounded-lg border border-nb-border bg-nb-bg p-2 text-[15px]"
          onChange={e => setScope(e.target.value as MemoryScope)}>
          {MEMORY_SCOPES.map(s => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
        <Button onClick={() => void addOwn()}>Add fact</Button>
      </div>
      <div className="flex gap-2">
        <Button variant="ghost" onClick={() => void exportFacts()}>
          Export facts
        </Button>
        <Button variant="danger" onClick={() => void run('erase-all', {}, 'All long-term memory facts erased.')}>
          Erase all facts
        </Button>
      </div>
    </SettingsCard>
  );
}

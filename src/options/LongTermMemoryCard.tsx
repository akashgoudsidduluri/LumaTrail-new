// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// Settings → Memory → long-term facts (Stage 4): view, add your own,
// edit, erase, export. Agent proposals arrive on a card in the panel and
// are stored only after approval; sensitive facts are refused.
import {
  SEALED_LEGACY_MESSAGE,
  isLocalInitialization,
  principalDisplayName,
  principalStillCurrent,
} from '@src/store/principal';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import { MEMORY_PROMPT_MAX_CHARS, MEMORY_SCOPES, memoryPromptBlock } from '@src/lumatrail/long-term-memory';
import type { MemoryFact, MemoryScope } from '@src/lumatrail/long-term-memory';
import { MEMORY_REQUEST } from '@src/ui/protocol';

interface LegacyImportPlan {
  current: number;
  cap: number;
  quarantined: number;
  duplicates: number;
  importable: number;
  willImport: number;
  overflow: number;
}
interface LegacyPartitionPlan {
  fingerprint?: string;
  heldPartitions?: number;
  partitions: number;
  facts: number;
  duplicates: number;
  current: number;
  cap: number;
  willClaim: number;
  overflow: number;
}
interface MemoryReply {
  ok?: boolean;
  error?: string;
  generation?: string;
  workspace?: string;
  facts?: MemoryFact[];
  legacyCount?: number;
  legacyImport?: LegacyImportPlan;
  legacyPartitions?: LegacyPartitionPlan;
  claimed?: number;
  discardedPartitions?: number;
  discardedFacts?: number;
  imported?: number;
  duplicatesSkipped?: number;
  overflow?: number;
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
  const [legacyPlan, setLegacyPlan] = useState<LegacyImportPlan | null>(null);
  const [partitionPlan, setPartitionPlan] = useState<LegacyPartitionPlan | null>(null);
  const bindingRef = useRef<{ generation: string; workspace: string } | null>(null);
  const loadSeq = useRef(0);

  // .28 A1: the worker owns facts. This view only holds a snapshot bound
  // to a generation+workspace; any invalidation clears editors/drafts.
  // .30: a generation/workspace change observed on ANY refresh (focus
  // included) clears drafts — even when the wipe removed no storage key
  // this tab was watching (empty-store wipe, Codex .28).
  const applySnapshot = useCallback((reply: MemoryReply) => {
    if (reply.generation && reply.workspace) {
      const prev = bindingRef.current;
      if (prev && (prev.generation !== reply.generation || prev.workspace !== reply.workspace)) {
        // Same-owner local initialization (.31 P1-08): local-only ->
        // local:<id> at the same generation keeps the draft; a true
        // owner/generation change (B, wipe, sign-in) discards it.
        const sameOwnerInit =
          prev.generation === reply.generation && isLocalInitialization(prev.workspace, reply.workspace);
        if (!sameOwnerInit) {
          setEditing(null);
          setEditText('');
          setDraft('');
        }
      }
      bindingRef.current = { generation: reply.generation, workspace: reply.workspace };
      setBinding(bindingRef.current);
    }
    if (Array.isArray(reply.facts)) setFacts(reply.facts);
    if (typeof reply.legacyCount === 'number') setLegacyCount(reply.legacyCount);
    if (reply.legacyImport) setLegacyPlan(reply.legacyImport);
    if (reply.legacyPartitions) setPartitionPlan(reply.legacyPartitions);
  }, []);
  const invalidate = useCallback(
    async (message?: string) => {
      const mine = ++loadSeq.current;
      setEditing(null);
      setEditText('');
      setDraft('');
      setFacts([]);
      setLegacyCount(0);
      setLegacyPlan(null);
      setPartitionPlan(null);
      bindingRef.current = null;
      setBinding(null);
      if (message) setNotice(message);
      const reply = await memoryCommand('list');
      if (mine === loadSeq.current) applySnapshot(reply);
    },
    [applySnapshot],
  );
  const refresh = useCallback(async () => {
    const mine = ++loadSeq.current;
    const reply = await memoryCommand('list');
    if (mine === loadSeq.current) applySnapshot(reply);
  }, [applySnapshot]);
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

  const run = async (
    op: string,
    extra: Record<string, unknown>,
    okNotice: string,
    bound?: { generation: string; workspace: string } | null,
  ) => {
    const reply = await memoryCommand(op, { ...(bound ?? binding), ...extra });
    if (!reply.ok) {
      await invalidate(reply.error ?? 'Memory command failed — nothing was written.');
      return false;
    }
    applySnapshot(reply);
    setNotice(okNotice);
    return true;
  };

  const addOwn = async () => {
    const text = draft;
    if (!text.trim()) return;
    // Explicit add intent initializes local ownership BEFORE binding
    // the write (.31 P1-08): reads stay side-effect-free, but the
    // first fact must not be bound to the unminted local-only read
    // workspace and then rejected after minting.
    const before = bindingRef.current;
    const prepared = await memoryCommand('prepare-write');
    if (!prepared.ok || !prepared.generation || !prepared.workspace) {
      // Same-owner failure keeps the draft for retry; nothing written.
      setNotice(prepared.error ?? 'Memory is unavailable — nothing was written. Your draft is kept.');
      return;
    }
    const sameOwner =
      !before ||
      before.workspace === prepared.workspace ||
      (before.generation === prepared.generation && isLocalInitialization(before.workspace, prepared.workspace));
    if (!sameOwner) {
      // True account change (A->B, sign-in/out, wipe): B starts blank,
      // the old draft is discarded and never written under B.
      setDraft('');
      setEditing(null);
      setEditText('');
      applySnapshot(prepared);
      setNotice('The signed-in account changed — your draft was discarded and nothing was written.');
      return;
    }
    applySnapshot(prepared);
    const bound = { generation: prepared.generation, workspace: prepared.workspace };
    const reply = await memoryCommand('add', { ...bound, text, scope });
    if (!reply.ok) {
      // Retain the draft only if a refresh proves the same owner is
      // still current; otherwise discard it with the old owner.
      const refreshed = await memoryCommand('list');
      const stillSame =
        refreshed.ok &&
        refreshed.generation === bound.generation &&
        (refreshed.workspace === bound.workspace || isLocalInitialization(bound.workspace, refreshed.workspace));
      if (stillSame) {
        applySnapshot(refreshed);
        setDraft(text);
        setNotice(reply.error ?? 'Memory command failed — nothing was written. Your draft is kept.');
      } else {
        await invalidate(reply.error ?? 'Memory command failed — nothing was written.');
      }
      return;
    }
    applySnapshot(reply);
    setNotice('Fact stored. It is sent to a model only when the consent card’s memory box is checked.');
    setDraft('');
  };

  const saveEdit = async (fact: MemoryFact) => {
    if (await run('edit', { id: fact.id, expectedVersion: fact.version ?? 1, text: editText }, 'Fact updated.'))
      setEditing(null);
  };

  const exportFacts = async () => {
    // Owner binding captured at click (.30.11): the worker validates
    // it when the command runs, but a reply landing after an A->B
    // switch must not download A's facts under B.
    const captured = bindingRef.current;
    if (!captured) {
      await invalidate('Export failed — nothing was downloaded.');
      return;
    }
    const reply = await memoryCommand('export', { ...captured });
    if (!reply.ok || typeof reply.markdown !== 'string') {
      await invalidate(reply.error ?? 'Export failed — nothing was downloaded.');
      return;
    }
    // Reply must be for the captured generation+workspace, the view
    // must not have been invalidated/switched since, and the owner
    // must still be current — checked as the last await before click.
    if (
      reply.generation !== captured.generation ||
      reply.workspace !== captured.workspace ||
      bindingRef.current?.generation !== captured.generation ||
      bindingRef.current?.workspace !== captured.workspace ||
      !(await principalStillCurrent(captured.workspace))
    ) {
      await invalidate('Export cancelled: the signed-in account changed — nothing was downloaded.');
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
          {`These facts belong to ${principalDisplayName(binding.workspace)}. Other accounts and local-only facts stay separate.`}
        </p>
      ) : null}
      {legacyCount > 0 || (partitionPlan && partitionPlan.partitions > 0) ? (
        <div className="rounded-lg border border-amber-300 px-3 py-2 text-sm dark:border-amber-800">
          <p>Sealed earlier facts are held on this device. {SEALED_LEGACY_MESSAGE}</p>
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
        <Button disabled={legacyPlan !== null && legacyPlan.current >= legacyPlan.cap} onClick={() => void addOwn()}>
          Add fact
        </Button>
      </div>
      {legacyPlan && legacyPlan.current >= legacyPlan.cap ? (
        <p className="text-sm text-nb-muted">
          Memory is full ({legacyPlan.current} of {legacyPlan.cap} facts). Erase a fact before adding another — adding
          never removes an existing fact to make room.
        </p>
      ) : legacyPlan ? (
        <p className="text-sm text-nb-muted">
          {legacyPlan.current} of {legacyPlan.cap} facts stored in this workspace.
        </p>
      ) : null}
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

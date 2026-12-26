// Settings → Memory → long-term facts (Stage 4): view, add your own,
// edit, erase, export. Agent proposals arrive on a card in the panel and
// are stored only after approval; sensitive facts are refused.
import { useCallback, useEffect, useState } from 'react';
import { Button, Notice } from '@src/ui/components';
import { SettingsCard } from './SettingsCard';
import {
  checkMemoryProposal,
  exportMemoryFacts,
  MEMORY_PROMPT_MAX_CHARS,
  MEMORY_SCOPES,
  memoryPromptBlock,
  newMemoryFact,
} from '@src/lumatrail/long-term-memory';
import type { MemoryFact, MemoryScope } from '@src/lumatrail/long-term-memory';
import {
  addMemoryFact,
  eraseAllMemoryFacts,
  eraseMemoryFact,
  listMemoryFacts,
  writeMemoryFacts,
} from '@src/store/long-term-memory';
import { BUILD_ID } from '@src/lumatrail/build-id';

export function LongTermMemoryCard() {
  const [facts, setFacts] = useState<MemoryFact[] | null>(null);
  const [draft, setDraft] = useState('');
  const [scope, setScope] = useState<MemoryScope>('global');
  const [editing, setEditing] = useState<string | null>(null);
  const [editText, setEditText] = useState('');
  const [notice, setNotice] = useState('');

  const refresh = useCallback(async () => setFacts(await listMemoryFacts()), []);
  // Exact prompt budget: what the model actually gets, and how many
  // stored facts the cap leaves out (newest facts win).
  const promptBlock = facts?.length ? memoryPromptBlock(facts) : null;
  const includedFacts = promptBlock ? promptBlock.split('\n').filter(line => line.startsWith('- (')).length : 0;
  const omittedFacts = facts ? facts.length - includedFacts : 0;
  useEffect(() => {
    void refresh();
  }, [refresh]);

  const addOwn = async () => {
    const check = checkMemoryProposal({ fact: draft, source: 'user-entered', scope });
    if (!check.ok) return setNotice(check.reason);
    setFacts(await addMemoryFact(newMemoryFact(check)));
    setDraft('');
    setNotice('Fact stored. It is sent to a model only when the consent card’s memory box is checked.');
  };

  const saveEdit = async (fact: MemoryFact) => {
    const check = checkMemoryProposal({ fact: editText, source: 'user-entered', scope: fact.scope });
    if (!check.ok) return setNotice(check.reason);
    const next = (facts ?? []).map(f => (f.id === fact.id ? { ...f, text: check.text } : f));
    await writeMemoryFacts(next);
    setFacts(next);
    setEditing(null);
    setNotice('Fact updated.');
  };

  const exportFacts = () => {
    const url = URL.createObjectURL(new Blob([exportMemoryFacts(facts ?? [], BUILD_ID)], { type: 'text/markdown' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: 'lumatrail-memory-facts.md' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  return (
    <SettingsCard
      title="Long-term memory facts"
      description="Only facts you approved on a card, or typed here. Page content is never memorized; credentials, codes, payment, health and ID facts are refused. Each fact has a scope and expiry, and reaches a model only under the consent card’s memory box."
      className="flex flex-col gap-3">
      {notice ? <Notice tone="ok">{notice}</Notice> : null}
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
                    onChange={e => setEditText(e.target.value)}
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
                    <Button variant="danger" onClick={() => void eraseMemoryFact(fact.id).then(setFacts)}>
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
          onChange={e => setDraft(e.target.value)}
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
        <Button variant="ghost" onClick={exportFacts}>
          Export facts
        </Button>
        <Button
          variant="danger"
          onClick={() =>
            void eraseAllMemoryFacts().then(async () => {
              await refresh();
              setNotice('All long-term memory facts erased.');
            })
          }>
          Erase all facts
        </Button>
      </div>
    </SettingsCard>
  );
}

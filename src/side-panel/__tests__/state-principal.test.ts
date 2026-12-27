// Stale-panel principal invalidation (.30.2 GPT partial finding):
// an already-open panel showing A's chat must drop every A surface
// when B signs in — entries, prompts/cards, history, tabs, queue,
// streaming, selections and attachments — not just stop the run.
import { describe, expect, it } from 'vitest';
import { INITIAL, reduce } from '../state';
import type { PanelState } from '../state';

const dirty: PanelState = {
  ...INITIAL,
  loaded: true,
  conversationId: 'conv-a',
  conversation: { id: 'conv-a', title: 'A secret chat' } as PanelState['conversation'],
  live: { model: { providerId: 'p', model: 'm' }, reasoning: 'none' },
  entries: [{ kind: 'user', id: 'e1', text: 'A-MARKER', at: '2026-12-27T00:00:00Z' }],
  streaming: { id: 's1', text: 'A streaming' },
  status: 'running',
  runId: 'run-a',
  queue: [{ id: 'q1', text: 'A queued words', attachments: [], at: '2026-12-27T00:00:00Z' }],
  historyOff: true,
  compacting: true,
  returned: [{ id: 'q2', text: 'A returned words', attachments: [], at: '2026-12-27T00:00:00Z' }],
  prompts: [
    {
      id: 'prompt-a',
      kind: 'memory-proposal',
      conversationId: 'conv-a',
      data: { text: 'A memory draft' },
      openedAt: '2026-12-27T00:00:00Z',
    },
  ],
  error: 'A error',
  history: [{ id: 'conv-a', title: 'A secret chat', updatedAt: '', status: 'idle', agentTabs: 0, tabs: [1] }],
  tabs: [{ tabId: 1, title: 'A tab', url: 'https://example.com/', origin: 'user' }],
  attached: [{ ref: { id: 'f1', name: 'a.txt', mimeType: 'text/plain', size: 1 } }],
  selections: [{ text: 'A selection', url: 'https://example.com/', title: 'A' }],
};

describe('principal_changed panel invalidation', () => {
  it('clears every prior-principal surface and stays loaded/empty', () => {
    const next = reduce(dirty, { type: 'principal_changed', seq: 0, conversationId: null });
    expect(next).toEqual({ ...INITIAL, loaded: true });
    expect(JSON.stringify(next)).not.toContain('A-MARKER');
    expect(JSON.stringify(next)).not.toContain('A memory draft');
  });

  it('a following empty snapshot/history/tabs keeps it empty (worker sequence)', () => {
    let next = reduce(dirty, { type: 'principal_changed', seq: 0, conversationId: null });
    next = reduce(next, { type: 'bound', conversationId: null, seq: 0 });
    next = reduce(next, {
      type: 'snapshot',
      conversation: null,
      entries: [],
      status: 'idle',
      queue: [],
      prompts: [],
      seq: 0,
      conversationId: null,
    });
    next = reduce(next, { type: 'history', items: [], seq: 0, conversationId: null });
    next = reduce(next, { type: 'tabs', tabs: [], seq: 0, conversationId: null });
    expect(next.entries).toEqual([]);
    expect(next.history).toEqual([]);
    expect(next.prompts).toEqual([]);
    expect(next.conversationId).toBeNull();
  });
});

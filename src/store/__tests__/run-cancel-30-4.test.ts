import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { closeDb, createConversation, getRun, patchRun, putRun } from '../index';
import { EMPTY_GUARDS, ZERO_USAGE } from '../types';
import type { RunRecord } from '../types';

// .30.4 P1-02: Cancel/Escape on a live clarification question left the
// run awaiting_user with the question pending — a stale whole-record
// queue write resurrected what the terminal cancel cleared. Run writes
// are atomic patches now, and a terminal record refuses stale writers.

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

const awaiting = (conversationId: string, over: Partial<RunRecord> = {}): RunRecord => ({
  conversationId,
  runId: 'run-1',
  leafEntryId: null,
  status: 'awaiting_user',
  steering: [{ id: 'q1', text: 'queued words', attachments: [], at: '2026-12-27T10:00:00.000Z' }],
  turns: 3,
  usage: ZERO_USAGE,
  debt: [],
  guards: EMPTY_GUARDS,
  obligations: [{ kind: 'watch', id: 'ob-1' }],
  tabs: [],
  pendingQuestion: {
    id: 'q-run-1',
    question: 'Below what price?',
    askedAt: '2026-12-27T10:00:00.000Z',
    obligationIds: ['ob-1'],
    taskSummary: 'watch',
  },
  startedAt: '2026-12-27T10:00:00.000Z',
  updatedAt: '2026-12-27T10:00:00.000Z',
  ...over,
});

const cancel = (conversationId: string) =>
  patchRun(conversationId, record =>
    record.status === 'awaiting_user' || record.status === 'interrupted'
      ? {
          status: 'stopped' as const,
          reason: 'Stopped by you while waiting for your answer. The requested step was not done.',
          pendingQuestion: undefined,
          pendingPrompt: undefined,
          obligations: [],
          steering: [],
        }
      : null,
  );

describe('durable terminal cancel (.30.4 P1-02)', () => {
  it('cancel clears question, obligations and steering atomically', async () => {
    const c = await createConversation({ mode: 'ask' });
    await putRun(awaiting(c.id));
    const stopped = await cancel(c.id);
    expect(stopped?.status).toBe('stopped');
    const stored = await getRun(c.id);
    expect(stored?.status).toBe('stopped');
    expect(stored?.pendingQuestion).toBeUndefined();
    expect(stored?.obligations).toEqual([]);
    expect(stored?.steering).toEqual([]);
  });

  it('a stale queue write after cancel cannot resurrect the question', async () => {
    const c = await createConversation({ mode: 'ask' });
    const stale = awaiting(c.id);
    await putRun(stale);
    await cancel(c.id);
    // The exact race: a whole-record copy read before the cancel,
    // written after it with only steering changed.
    const landed = await putRun({ ...stale, steering: [] });
    expect(landed).toBe(false);
    // And the atomic queue patch refuses a terminal record.
    await patchRun(c.id, run => (run.status === 'awaiting_user' ? { steering: [] } : null));
    const stored = await getRun(c.id);
    expect(stored?.status).toBe('stopped');
    expect(stored?.pendingQuestion).toBeUndefined();
    expect(stored?.obligations).toEqual([]);
  });

  it('a late answer cannot resurrect a cancelled question', async () => {
    const c = await createConversation({ mode: 'ask' });
    await putRun(awaiting(c.id));
    await cancel(c.id);
    const consumed = await patchRun(c.id, current =>
      current.pendingQuestion?.id === 'q-run-1' ? { pendingQuestion: undefined, status: 'running' as const } : null,
    );
    expect(consumed?.status).toBe('stopped');
    expect((await getRun(c.id))?.status).toBe('stopped');
  });

  it('patch preserves fields it does not name; a new run may replace a terminal record', async () => {
    const c = await createConversation({ mode: 'ask' });
    await putRun(awaiting(c.id));
    const patched = await patchRun(c.id, () => ({ steering: [] }));
    expect(patched?.pendingQuestion?.question).toBe('Below what price?');
    expect(patched?.turns).toBe(3);
    await cancel(c.id);
    const fresh = awaiting(c.id, {
      runId: 'run-2',
      status: 'running',
      pendingQuestion: undefined,
      obligations: [],
      steering: [],
      startedAt: '2026-12-27T11:00:00.000Z',
    });
    expect(await putRun(fresh)).toBe(true);
    expect((await getRun(c.id))?.runId).toBe('run-2');
    // A stale writer from run-1 cannot overwrite run-2.
    expect(await putRun(awaiting(c.id))).toBe(false);
    expect((await getRun(c.id))?.runId).toBe('run-2');
  });
});

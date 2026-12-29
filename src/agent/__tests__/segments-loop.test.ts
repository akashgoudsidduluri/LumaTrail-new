import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import type { ScriptedReply } from '@src/llm';
import { activeBranch, appendEntry, createConversation, getRun, putRun } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { EMPTY_GUARDS, ZERO_USAGE } from '@src/store/types';
import { AgentLoop } from '../loop';
import type { LoopOptions } from '../loop';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer, ok } from '../testing/fake-layer';

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

async function setup(script: ScriptedReply[], layer = new FakeLayer(), extra: Partial<LoopOptions> = {}) {
  const c = await createConversation({ mode: 'ask' });
  await appendEntry(c.id, {
    type: 'message',
    message: { role: 'user', parts: [{ type: 'text', text: 'Do the long task' }] },
  });
  // The run record the loop persists checkpoints into.
  const now = new Date().toISOString();
  await putRun({
    conversationId: c.id,
    runId: 'r1',
    leafEntryId: null,
    status: 'running',
    steering: [],
    turns: 0,
    usage: ZERO_USAGE,
    debt: [],
    guards: EMPTY_GUARDS,
    tabs: [1],
    checkpoints: [],
    startedAt: now,
    updatedAt: now,
  });
  const scripted = new ScriptedModel(script);
  const events: unknown[] = [];
  const loop = new AgentLoop({
    conversationId: c.id,
    runId: 'r1',
    model: {
      ref: { providerId: 'p', model: 'm' },
      chat: scripted.chat(),
      profile: resolveProfile({ kind: 'openai-compatible', modelName: 'm' }),
      reasoning: 'none',
    },
    system: 'sys',
    tools: toolsForRun({ vision: false }),
    layer,
    host: new FakeHost(),
    signal: new AbortController().signal,
    emit: e => events.push(e),
    turnCap: 3,
    ...extra,
  });
  return { c, loop, layer, scripted, events };
}

const call = (name: string, input: unknown, id: string) => ({ name, input, id });
const page = (n: number) => ({
  tabId: 1,
  url: `https://shop.example/list?n=${n}`,
  title: `List ${n}`,
  rev: n,
  changed: 'full' as const,
});

describe('segmented continuation in the loop (BUG-01)', () => {
  it('a task longer than one segment completes via checkpoint auto-continue', async () => {
    let n = 0;
    const layer = new FakeLayer({
      navigate: () => ok(`page ${++n} · Laptop ₹47,879`, { page: page(n) }),
    });
    // 7 working turns at turnCap 3: segments 1 and 2 checkpoint-continue.
    const script: ScriptedReply[] = [
      ...Array.from({ length: 7 }, (_, i) => ({
        toolCalls: [call('navigate', { url: `https://shop.example/list?n=${i + 1}` }, `t${i}`)],
      })),
      { toolCalls: [call('done', { outcome: 'success', summary: 'Observed on shop.example: Laptop ₹47,879.' }, 'd')] },
    ];
    const { c, loop } = await setup(script, layer);
    const end = await loop.run();
    expect(end).toMatchObject({ status: 'done', outcome: 'answered', turns: 8, segments: 3 });
    expect(loop.checkpoints).toHaveLength(2);
    expect(loop.checkpoints.map(cp => cp.decision)).toEqual(['continue', 'continue']);
    expect(loop.checkpoints[0]).toMatchObject({ segment: 1, maxSegments: 3, turns: 3 });
    expect(loop.checkpoints[0].progress.newPages).toBeGreaterThan(0);
    // Persisted in the run record, and shown as a panel notice.
    const record = await getRun(c.id);
    expect(record?.checkpoints).toHaveLength(2);
    const branch = await activeBranch(c.id);
    const notices = branch.filter(e => e.type === 'ui' && e.kind === 'notice');
    expect(notices).toHaveLength(2);
    // The model was told via the header to continue, not restart.
    expect(JSON.stringify(branch)).toContain('segment 2 of 3 (checkpoint passed on progress');
  });

  it('a segment with no progress stalls: partial synthesis, no third segment burned', async () => {
    const layer = new FakeLayer({
      read: () => ok('same page · Laptop ₹47,879', { page: page(1) }),
    });
    const script: ScriptedReply[] = [
      // Segment 1 (3 turns): first read is new evidence, then repeats.
      { toolCalls: [call('read', {}, 'a')] },
      { toolCalls: [call('read', {}, 'b')] },
      { toolCalls: [call('read', {}, 'c')] },
      // Segment 2 (3 turns): identical re-reads only — a stall.
      { toolCalls: [call('read', {}, 'e')] },
      { toolCalls: [call('read', {}, 'f')] },
      { toolCalls: [call('read', {}, 'g')] },
      // Synthesis turn (done only).
      { toolCalls: [call('done', { outcome: 'partial', summary: 'Saw Laptop ₹47,879 on shop.example.' }, 's')] },
    ];
    const { loop, scripted } = await setup(script, layer);
    const end = await loop.run();
    expect(end).toMatchObject({ status: 'capped', outcome: 'partial', cause: 'budget', segments: 2 });
    expect(end.summary).toContain('stalled');
    expect(end.summary).toContain('**Partial result —');
    expect(loop.checkpoints.map(cp => cp.decision)).toEqual(['continue', 'stall']);
    // Synthesis offered only done; the run did not start segment 3 work.
    expect(scripted.calls.at(-1)?.tools.map(t => t.name)).toEqual(['done']);
    expect(layer.calls.filter(x => x.tool === 'read')).toHaveLength(6);
  });

  it('steering delivered across a checkpoint reaches the model and the guards', async () => {
    let n = 0;
    const layer = new FakeLayer({
      navigate: () => ok(`page ${++n}`, { page: page(n) }),
      set: () => ok('set · ok', { page: page(n) }),
    });
    let steered = false;
    const script: ScriptedReply[] = [
      { toolCalls: [call('navigate', { url: 'https://shop.example/list?n=1' }, 'a')] },
      { toolCalls: [call('navigate', { url: 'https://shop.example/list?n=2' }, 'b')] },
      { toolCalls: [call('navigate', { url: 'https://shop.example/list?n=3' }, 'c')] },
      // Segment 2: the pincode the user steered in may be entered.
      { toolCalls: [call('set', { target: { ref: 'a1' }, value: '500001' }, 'p')] },
      { toolCalls: [call('done', { outcome: 'success', summary: 'Done.' }, 'd')] },
    ];
    const { c, loop } = await setup(script, layer, {
      takeSteering: () => {
        if (steered || loop.turns < 3) return [];
        steered = true;
        return ['use pincode 500001'];
      },
    });
    const end = await loop.run();
    // A generic set dispatch is not matching proof of the task
    // (.31 P0): steering reached the model/guards, outcome stays
    // an answer, never a verified success.
    expect(end.outcome).toBe('answered');
    expect(layer.calls.filter(x => x.tool === 'set')).toHaveLength(1);
    const branch = await activeBranch(c.id);
    expect(JSON.stringify(branch)).toContain('use pincode 500001');
  });

  it('Stop during a later segment ends the run stopped', async () => {
    let n = 0;
    const layer = new FakeLayer({ navigate: () => ok(`page ${++n}`, { page: page(n) }) });
    const controller = new AbortController();
    const script: ScriptedReply[] = Array.from({ length: 9 }, (_, i) => ({
      toolCalls: [call('navigate', { url: `https://shop.example/list?n=${i + 1}` }, `t${i}`)],
    }));
    const { loop } = await setup(script, layer, {
      signal: controller.signal,
      emit: e => {
        // The checkpoint notice of segment 1: the user presses Stop.
        if (e.type === 'message_end' && e.entry.kind === 'notice') controller.abort();
      },
    });
    const end = await loop.run();
    expect(end.status).toBe('stopped');
    expect(loop.checkpoints).toHaveLength(1);
  });
});

describe('false-reporting guards in the loop (BUG-05)', () => {
  it('a false price in done is labelled unverified and success is downgraded', async () => {
    const layer = new FakeLayer({
      read: () => ok('DELL 5420 ₹47,879', { page: page(1) }),
    });
    const { loop } = await setup(
      [
        { toolCalls: [call('read', {}, 'a')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'The DELL costs ₹44,999.' }, 'd')] },
      ],
      layer,
    );
    const end = await loop.run();
    expect(end.outcome).toBe('partial');
    expect(end.summary).toContain('**Unverified — not in any observed result:** ₹44,999');
  });

  it('an invented pincode is refused before dispatch; the layer never sees it', async () => {
    const layer = new FakeLayer({
      snapshot: () => ok('snapshot · [a1] textbox "Enter pincode"', { page: page(1) }),
      set: () => ok('set · ok', { page: page(1) }),
    });
    const { c, loop } = await setup(
      [
        { toolCalls: [call('snapshot', {}, 'a')] },
        { toolCalls: [call('set', { target: { ref: 'a1' }, value: '400049' }, 'p')] },
        { toolCalls: [call('done', { outcome: 'partial', summary: 'Need your pincode.' }, 'd')] },
      ],
      layer,
    );
    const end = await loop.run();
    expect(end.outcome).toBe('partial');
    expect(layer.calls.filter(x => x.tool === 'set')).toHaveLength(0);
    const branch = await activeBranch(c.id);
    expect(JSON.stringify(branch)).toContain('identity values must never be invented');
  });
});

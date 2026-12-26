// .29 deferred: compaction x20 + stream/failure-class edges.
// Repeated compaction on one conversation, silent and partial summary
// streams, free-cap vs rate-limit vs credit-exhaustion classification,
// Stop during compaction, fallback consent, and no duplicate action
// after a model-call timeout (partial streams never fall back).
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import type { ScriptedReply } from '@src/llm';
import { isContextOverflow } from '@src/llm/overflow';
import { activeBranch, appendEntry, createConversation } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import type { EntryOf } from '@src/store/types';
import { isFallbackEligible, runFallbackChain } from '@src/lumatrail/model-fallback';
import { NO_SUMMARY, runCompaction } from '../compaction';
import { toModelMessages } from '../context';
import { AgentLoop } from '../loop';
import { agentSystemPrompt } from '../prompt';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer, ok, receipt } from '../testing/fake-layer';
import type { ResolvedModel } from '../run';

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

let groupSeq = 0;
async function addGroup(conversationId: string, chars = 3_200): Promise<void> {
  const i = ++groupSeq;
  await appendEntry(conversationId, {
    type: 'message',
    message: {
      role: 'assistant',
      parts: [{ type: 'tool-call', toolCallId: `r${i}`, toolName: 'read', input: {} }],
    },
  });
  await appendEntry(conversationId, {
    type: 'message',
    message: {
      role: 'tool',
      parts: [
        {
          type: 'tool-result',
          toolCallId: `r${i}`,
          toolName: 'read',
          text: `listing ${i} `.repeat(chars / 10),
          isError: false,
        },
      ],
    },
    result: { ok: true, page: { tabId: 1, url: 'https://flats.example/' } },
  });
}

function modelFor(script: ScriptedReply[] | ((call: never, index: number) => ScriptedReply), window = 8_192) {
  const scripted = new ScriptedModel(script as never);
  const model: ResolvedModel = {
    ref: { providerId: 'p', model: 'm' },
    chat: scripted.chat(),
    profile: resolveProfile({ kind: 'ollama', modelName: 'm', overrides: { contextWindow: window } }),
    reasoning: 'none',
  };
  return { scripted, model };
}

const compact = (conversationId: string, model: ResolvedModel, signal?: AbortSignal) =>
  runCompaction({
    conversationId,
    model,
    fixedChars: 0,
    unverified: new Set(),
    signal,
    messages: branch => toModelMessages(branch, { vision: false }),
  });

async function seeded(summary: ScriptedReply | ((index: number) => ScriptedReply)) {
  const c = await createConversation({ mode: 'auto' });
  await appendEntry(c.id, {
    type: 'message',
    message: { role: 'user', parts: [{ type: 'text', text: 'Save every listing under 900.' }] },
  });
  for (let i = 0; i < 6; i++) await addGroup(c.id);
  let calls = 0;
  const { scripted, model } = modelFor(() => (typeof summary === 'function' ? summary(calls++) : summary));
  return { c, scripted, model };
}

describe('compaction x20 (repeated)', () => {
  it('20 cycles: ledger accumulates, summary rolls, user message always kept, context shrinks each cycle', async () => {
    const { c, model } = await seeded(i => ({ text: `## Progress\nCycle ${i} summary. Saved listings so far.` }));
    let lastLedger = 0;
    for (let cycle = 0; cycle < 20; cycle++) {
      await addGroup(c.id);
      await addGroup(c.id);
      const result = await compact(c.id, model);
      expect(result, `cycle ${cycle}`).not.toBeNull();
      expect(result!.tokensAfter).toBeLessThan(result!.tokensBefore);
      const branch = await activeBranch(c.id);
      const latest = branch.filter((e): e is EntryOf<'compaction'> => e.type === 'compaction').at(-1)!;
      expect(latest.summary).toContain(`Cycle ${cycle} summary`);
      expect(latest.ledger.length).toBeGreaterThanOrEqual(lastLedger);
      lastLedger = latest.ledger.length;
      const sent = JSON.stringify(toModelMessages(branch, { vision: false }));
      expect(sent).toContain('Save every listing under 900.');
      expect(sent).toContain(`Cycle ${cycle} summary`);
    }
    const branch = await activeBranch(c.id);
    expect(branch.filter(e => e.type === 'compaction')).toHaveLength(20);
    expect(lastLedger).toBeGreaterThan(20);
  });
});

describe('silent and partial summary streams', () => {
  it('silent stream (empty text): ledger alone, NO_SUMMARY notice, no summary stored', async () => {
    const { c, model } = await seeded({ text: '' });
    const result = await compact(c.id, model);
    expect(result).not.toBeNull();
    expect(result!.notices.map(n => n.text)).toContain(NO_SUMMARY);
    const latest = (await activeBranch(c.id))
      .filter((e): e is EntryOf<'compaction'> => e.type === 'compaction')
      .at(-1)!;
    expect(latest.summary).toBeNull();
    expect(latest.ledger.length).toBeGreaterThan(0);
  });

  it('partial stream (text then stream error): partial notes are never stored', async () => {
    const { c, model } = await seeded({
      text: '## Progress\nPartial notes that must not survive',
      streamError: Object.assign(new Error('stream cut'), { statusCode: 500 }),
    });
    const result = await compact(c.id, model);
    expect(result).not.toBeNull();
    const branch = await activeBranch(c.id);
    const latest = branch.filter((e): e is EntryOf<'compaction'> => e.type === 'compaction').at(-1)!;
    expect(latest.summary).toBeNull();
    expect(JSON.stringify(toModelMessages(branch, { vision: false }))).not.toContain('must not survive');
  });

  it('summary provider errors (free-cap, rate-limit, credits): ledger alone each time, run not blocked', async () => {
    for (const error of [
      Object.assign(new Error('err_free_prompt_cap: longer than the free tier allows'), { statusCode: 400 }),
      Object.assign(new Error('rate limit exceeded'), { statusCode: 429 }),
      Object.assign(new Error('out of credits'), { statusCode: 402 }),
    ]) {
      const { c, model } = await seeded({ error });
      const result = await compact(c.id, model);
      expect(result, error.message).not.toBeNull();
      const latest = (await activeBranch(c.id))
        .filter((e): e is EntryOf<'compaction'> => e.type === 'compaction')
        .at(-1)!;
      expect(latest.summary).toBeNull();
      expect(latest.ledger.length).toBeGreaterThan(0);
      await closeDb();
      globalThis.indexedDB = new IDBFactory();
    }
  });
});

describe('free-cap vs rate-limit vs credit exhaustion classification', () => {
  const err = (message: string, statusCode: number) => Object.assign(new Error(message), { statusCode });
  it('free prompt cap is overflow (compact/shorten), not a plain rate limit', () => {
    expect(isContextOverflow(err('err_free_prompt_cap', 400))).toBe(true);
    expect(isContextOverflow(err('free_rate_limited', 429))).toBe(true);
    expect(isContextOverflow(err('longer than the free tier allows', 400))).toBe(true);
  });
  it('429 rate limit and 402 credits are fallback-eligible, not overflow', () => {
    expect(isContextOverflow(err('rate limit exceeded, retry in 30s', 429))).toBe(false);
    expect(isFallbackEligible({ status: 429, message: 'rate limit exceeded' })).toBe(true);
    expect(isContextOverflow(err('insufficient credits', 402))).toBe(false);
    expect(isFallbackEligible({ status: 402, message: 'out of credits' })).toBe(true);
    expect(isFallbackEligible({ message: 'insufficient_deposits' })).toBe(true);
  });
  it('auth and bad-request failures neither overflow nor fall back', () => {
    expect(isContextOverflow(err('invalid api key', 401))).toBe(false);
    expect(isFallbackEligible({ status: 401, message: 'invalid api key' })).toBe(false);
    expect(isFallbackEligible({ status: 400, message: 'bad request' })).toBe(false);
  });
});

describe('Stop during compaction', () => {
  it('writes no compaction entry and no notices; partial summary text is dropped', async () => {
    const { c, model } = await seeded({ text: '## Progress\nPartial', delayMs: 5_000 });
    const abort = new AbortController();
    const pending = compact(c.id, model, abort.signal);
    setTimeout(() => abort.abort(), 50);
    const result = await pending;
    expect(result).toBeNull();
    const branch = await activeBranch(c.id);
    expect(branch.filter(e => e.type === 'compaction')).toHaveLength(0);
    expect(branch.filter(e => e.type === 'ui')).toHaveLength(0);
  });
});

describe('fallback consent and duplicate actions', () => {
  it('consent refusal stops the chain: no attempt, later entries never tried', async () => {
    const attempt = vi.fn(async () => ({ ok: true as const, value: 'x' }));
    const result = await runFallbackChain(
      [
        { providerId: 'a', model: 'm1' },
        { providerId: 'b', model: 'm2' },
      ],
      async () => false,
      attempt,
    );
    expect(result.kind).toBe('consent-stopped');
    expect(attempt).not.toHaveBeenCalled();
  });

  it('timeout then fallback success executes the action exactly once', async () => {
    const c = await createConversation({ mode: 'auto' });
    await appendEntry(c.id, {
      type: 'message',
      message: { role: 'user', parts: [{ type: 'text', text: 'Save the listing.' }] },
    });
    let clicks = 0;
    const layer = new FakeLayer({
      click: () => {
        clicks++;
        return ok('click · [a1] button «Save listing» · dispatched', {
          receipt: receipt({ target: '[a1] button «Save listing»', sensitive: 'submit', allowedBy: 'auto' }),
          page: { tabId: 1, url: 'https://flats.example/' } as never,
        });
      },
    });
    // Primary: first call hangs (timeout), later calls finish the run.
    let primaryCalls = 0;
    const { model } = modelFor(() => {
      primaryCalls++;
      return primaryCalls === 1
        ? { text: '', delayMs: 5_000 }
        : { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'Saved.' }, id: 'd' }] };
    }, 32_768);
    const tools = toolsForRun({ vision: false });
    const loop = new AgentLoop({
      conversationId: c.id,
      runId: 'r',
      model,
      system: agentSystemPrompt({ tools: tools.map(t => t.name) }),
      tools,
      layer,
      host: new FakeHost(),
      signal: new AbortController().signal,
      emit: () => undefined,
      turnCap: 10,
      mode: () => 'auto',
      modelFallback: {
        timeoutMs: 60,
        tryFallback: async () => ({
          reply: {
            text: '',
            toolCalls: [{ toolCallId: 'fb1', toolName: 'click', input: { target: { ref: 'a1' } } }],
            finish: 'tool-calls' as const,
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
            durationMs: 1,
            attempts: 1,
          },
          providerId: 'fb',
          model: 'fb-model',
          label: 'Fallback · fb-model',
        }),
      },
    });
    const end = await loop.run();
    expect(end).toMatchObject({ status: 'done' });
    expect(clicks).toBe(1);
  });

  it('partial stream never falls back and executes no action', async () => {
    const c = await createConversation({ mode: 'auto' });
    await appendEntry(c.id, {
      type: 'message',
      message: { role: 'user', parts: [{ type: 'text', text: 'Save the listing.' }] },
    });
    let clicks = 0;
    const layer = new FakeLayer({
      click: () => {
        clicks++;
        return ok('click', { page: { tabId: 1, url: 'https://flats.example/' } as never });
      },
    });
    const { model } = modelFor(
      () => ({
        text: 'Saving it now',
        streamError: Object.assign(new Error('rate limit exceeded'), { statusCode: 429 }),
      }),
      32_768,
    );
    const tools = toolsForRun({ vision: false });
    const tryFallback = vi.fn(async () => null);
    const loop = new AgentLoop({
      conversationId: c.id,
      runId: 'r',
      model,
      system: agentSystemPrompt({ tools: tools.map(t => t.name) }),
      tools,
      layer,
      host: new FakeHost(),
      signal: new AbortController().signal,
      emit: () => undefined,
      turnCap: 5,
      mode: () => 'auto',
      modelFallback: { timeoutMs: 0, tryFallback },
    });
    await loop.run();
    expect(tryFallback).not.toHaveBeenCalled();
    expect(clicks).toBe(0);
  });
});

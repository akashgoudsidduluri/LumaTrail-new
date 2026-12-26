import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import type { ScriptedReply } from '@src/llm';
import { activeBranch, appendEntry, createConversation, getRun } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { AgentLoop } from '../loop';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer } from '../testing/fake-layer';
import { applyOutcome, operationOf, unreceiptedEffectClaims } from '../completion';
import { hasExplicitWatchIntent } from '@src/lumatrail/watch-intent';
import { extractPrice, extractProductPreview, parseHtml } from '@src/lumatrail/watch-extract';
import { connectorAccountDisplay, connectorAccountMatches } from '@src/lumatrail/connectors';
// .30 P0-2 (Codex .28): a canceled watch.create must not be cleared by
// watch.list, a different target, or a model success claim.

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

const call = (name: string, input: unknown, id: string) => ({ name, input, id });
const CREATE = {
  action: 'create',
  name: 'Widget price',
  url: 'https://example.test/widget',
  conditionKind: 'price-below',
  threshold: 700,
  currency: 'INR',
  intervalMinutes: 60,
};

async function run(
  script: ScriptedReply[],
  agentTool: (c: { toolName: string; input: unknown }) => Promise<{ text: string; isError: boolean }>,
) {
  const c = await createConversation({ mode: 'ask' });
  await appendEntry(c.id, { type: 'message', message: { role: 'user', parts: [{ type: 'text', text: 'Watch it' }] } });
  const scripted = new ScriptedModel(script);
  const loop = new AgentLoop({
    conversationId: c.id,
    runId: 'r30',
    model: {
      ref: { providerId: 'p', model: 'm' },
      chat: scripted.chat(),
      profile: resolveProfile({ kind: 'openai-compatible', modelName: 'm' }),
      reasoning: 'none',
    },
    system: 'sys',
    tools: toolsForRun({ disabled: [], vision: false }),
    layer: new FakeLayer(),
    host: new FakeHost(),
    signal: new AbortController().signal,
    emit: () => undefined,
    turnCap: 100,
    agentTool: async callReq => agentTool(callReq as never),
  });
  const end = await loop.run();
  const branch = await activeBranch(c.id);
  const assistantTexts = branch.flatMap(e =>
    e.type === 'message' && e.message.role === 'assistant'
      ? e.message.parts.flatMap(p => (p.type === 'text' ? [p.text] : []))
      : [],
  );
  return { end, assistantTexts, loop };
}

describe('false completion (.30 P0-2)', () => {
  it('canceled create + watch.list + done(success) x2 ends partial, no success prose', async () => {
    const { end, assistantTexts } = await run(
      [
        { toolCalls: [call('watch', CREATE, 'w1')] },
        { toolCalls: [call('watch', { action: 'list' }, 'w2')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Your watch is active.' }, 'd1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Your watch is active.' }, 'd2')] },
      ],
      async c => {
        const input = c.input as { action?: string };
        if (input.action === 'create')
          return { text: 'watch · the user declined; no watch was created.', isError: true };
        return { text: 'watch · no watches yet.', isError: false };
      },
    );
    expect(end.outcome).toBe('partial');
    expect(end.summary ?? '').not.toContain('Your watch is active');
    expect(assistantTexts.join('\n')).not.toContain('Your watch is active');
    expect(end.summary ?? '').toMatch(/watch\.create|not created|canceled/i);
  });
});

describe('operation binding (.30 P0-2)', () => {
  it('watch.list and wrong-target create never clear a canceled create; same retry does', () => {
    let r = applyOutcome([], 'watch', CREATE, true, 'watch · the user declined; no watch was created.');
    expect(r.unresolved).toHaveLength(1);
    r = applyOutcome(r.unresolved, 'watch', { action: 'list' }, false, 'watch · no watches yet.');
    expect(r.unresolved).toHaveLength(1);
    r = applyOutcome(
      r.unresolved,
      'watch',
      { ...CREATE, url: 'https://example.test/other', name: 'Other' },
      false,
      'watch · created and active: Other. Created, first check pending.',
    );
    expect(r.unresolved).toHaveLength(1);
    r = applyOutcome(r.unresolved, 'watch', CREATE, false, 'watch · created and active. Created, first check pending.');
    expect(r.unresolved).toEqual([]);
    expect(r.receipt?.evidence).toContain('first check pending');
    expect(operationOf('watch', CREATE).verb).toBe('create');
  });

  it('scheduling failure is not a receipt; save_file binds to filename', () => {
    const r = applyOutcome([], 'watch', CREATE, false, 'watch · created but scheduling failed: no alarms');
    expect(r.receipt).toBeUndefined();
    expect(r.unresolved[0]?.state).toBe('failed');
    let s = applyOutcome([], 'save_file', { filename: 'a.txt' }, true, 'save_file · the user discarded the file');
    s = applyOutcome(s.unresolved, 'save_file', { filename: 'b.txt' }, false, 'save_file · saved b.txt');
    expect(s.unresolved).toHaveLength(1);
    s = applyOutcome(s.unresolved, 'save_file', { filename: 'a.txt' }, false, 'save_file · saved a.txt');
    expect(s.unresolved).toEqual([]);
  });

  it('plain-text endings after cancellation end partial with deterministic correction', async () => {
    const { end, assistantTexts } = await run(
      [
        { toolCalls: [call('watch', CREATE, 'w1')] },
        { text: 'Your watch is active.' },
        { text: 'Your watch is active, all done.' },
      ],
      async () => ({ text: 'watch · the user declined; no watch was created.', isError: true }),
    );
    expect(end.outcome).toBe('partial');
    expect(end.summary).toContain('Incomplete');
    expect(assistantTexts.at(-1)).toContain('Incomplete');
  });

  it('missing tool stays unresolved across other successes', async () => {
    const { end } = await run(
      [
        { toolCalls: [call('watch', CREATE, 'w1')] },
        { toolCalls: [call('save_file', { filename: 'x.txt' }, 's1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Done.' }, 'd1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Done.' }, 'd2')] },
      ],
      async c =>
        c.toolName === 'watch'
          ? { text: 'error: watch is not available in this run.', isError: true }
          : { text: 'save_file · saved x.txt', isError: false },
    );
    expect(end.outcome).toBe('partial');
    expect(end.unresolved?.[0]?.state).toBe('unavailable');
  });

  it('successful retry of the same create clears and receipts ride the summary', async () => {
    let attempts = 0;
    const { end } = await run(
      [
        { toolCalls: [call('watch', CREATE, 'w1')] },
        { toolCalls: [call('watch', CREATE, 'w2')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Watch created.' }, 'd1')] },
      ],
      async () =>
        ++attempts === 1
          ? { text: 'watch · the user declined; no watch was created.', isError: true }
          : {
              text: 'watch · created and active: Widget price. Created, first check pending — no sample yet.',
              isError: false,
            },
    );
    expect(end.outcome).toBe('success');
    expect(end.summary).toContain('first check pending');
    expect(end.receipts?.some(r => r.verb === 'create')).toBe(true);
  });

  it('unresolved + receipts persist on the run record for restart/resume', async () => {
    const { end, loop } = await run(
      [
        { toolCalls: [call('watch', CREATE, 'w1')] },
        { toolCalls: [call('done', { outcome: 'partial', summary: 'Your watch is active.' }, 'd1')] },
      ],
      async () => ({ text: 'watch · the user declined; no watch was created.', isError: true }),
    );
    expect(end.outcome).toBe('partial');
    expect(end.summary).not.toContain('Your watch is active');
    const record = await getRun(loop.options.conversationId).catch(() => undefined);
    // Record may not exist in the unit harness (no RunManager); the loop
    // state itself is the restore source and must carry the binding.
    expect(loop.unresolved[0]).toMatchObject({ tool: 'watch', verb: 'create', state: 'canceled' });
    if (record) expect(record.unresolved?.[0]?.verb).toBe('create');
  });
});

describe('watch intent + variant price (.30 P1)', () => {
  it('positive price-watch phrasings accepted, negations refused', () => {
    for (const t of [
      'Watch prices for this item',
      'Watch the price and tell me if it drops',
      'Monitor prices for this phone',
      'Track the price of this',
      'Set a price alert below 700',
      'Alert me when it is back in stock',
    ])
      expect(hasExplicitWatchIntent(t), t).toBe(true);
    for (const t of [
      'Do not create a price alert',
      "Don't alert me about this",
      'No price alerts please',
      'Never notify me about prices',
      'Do not watch this page',
      'Find a watch under 2000',
      'Compare monitor prices',
      'Watch the product video',
      'Continue',
    ])
      expect(hasExplicitWatchIntent(t), t).toBe(false);
  });

  it('256GB heading + 128GB JSON-LD INR 499 abstains; matching 256GB binds', () => {
    const page = (offerName: string) =>
      '<h1>Aster Phone 256GB</h1><script type="application/ld+json">' +
      JSON.stringify({
        '@type': 'Product',
        name: offerName,
        offers: { price: 499, priceCurrency: 'INR' },
      }) +
      '</script>';
    const wrong = extractProductPreview(parseHtml(page('Aster Phone 128GB')));
    expect(wrong.ok && wrong.amount === 499).toBe(false);
    expect(extractPrice(parseHtml(page('Aster Phone 128GB'))).ok).toBe(false);
    const right = extractProductPreview(parseHtml(page('Aster Phone 256GB')));
    expect(right.ok && right.amount === 499).toBe(true);
    // Offer that does not state the variant cannot verify it: abstain.
    expect(extractPrice(parseHtml(page('Aster Phone'))).ok).toBe(false);
  });
});

describe('connector consent identity (.30 P1)', () => {
  it('displays known account, refuses changed or unknown', () => {
    expect(connectorAccountDisplay('gmail:a@example.test')).toBe('a@example.test');
    expect(connectorAccountDisplay('github:12345')).toBe('GitHub account #12345');
    expect(connectorAccountDisplay('')).toBe('');
    expect(connectorAccountDisplay(undefined)).toBe('');
    expect(connectorAccountMatches('gmail:a@example.test', 'gmail:a@example.test')).toBe(true);
    expect(connectorAccountMatches('gmail:a@example.test', 'gmail:b@example.test')).toBe(false);
    expect(connectorAccountMatches('', 'gmail:a@example.test')).toBe(false);
    expect(connectorAccountMatches('gmail:a@example.test', '')).toBe(false);
  });
});

describe('unreceipted prose claims (.30 interim)', () => {
  it('model claims watch created with no tool: partial, claim not in transcript', async () => {
    const { end, assistantTexts } = await run(
      [{ text: 'Your watch is active. I created the watch for you.' }],
      async () => {
        throw new Error('no tool should run');
      },
    );
    expect(end.outcome).toBe('partial');
    expect(assistantTexts.join('\n')).not.toContain('Your watch is active');
    expect(assistantTexts.join('\n')).toContain('no tool receipt confirms');
  });

  it('done(success) summary claiming watch with no receipt ends partial', async () => {
    const { end, assistantTexts } = await run(
      [{ toolCalls: [call('done', { outcome: 'success', summary: 'Watch created and active.' }, 'd1')] }],
      async () => ({ text: 'unused', isError: false }),
    );
    expect(end.outcome).toBe('partial');
    expect(end.summary).toContain('no tool receipt confirms');
    expect(assistantTexts.join('\n')).not.toContain('Watch created and active');
  });

  it('receipt-backed claim and negations are not flagged', () => {
    const receipt = [{ tool: 'watch', verb: 'create', subject: 'x', evidence: 'created', at: 'now' }];
    expect(unreceiptedEffectClaims('Your watch is active.', receipt)).toEqual([]);
    expect(unreceiptedEffectClaims('No watch was created.', [])).toEqual([]);
    expect(unreceiptedEffectClaims('I will create a watch next.', [])).toEqual([]);
    expect(unreceiptedEffectClaims('The file was saved.', []).map(c => c.kind)).toEqual(['file']);
  });
});

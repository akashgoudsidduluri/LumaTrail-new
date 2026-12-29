import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import type { ScriptedReply } from '@src/llm';
import { activeBranch, appendEntry, createConversation, getRun } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { AgentLoop } from '../loop';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer, ok, receipt as pageReceipt } from '../testing/fake-layer';
import {
  applyOutcome,
  operationOf,
  pageEvidenceSupports,
  requestedEffects,
  stripUnreceiptedClaims,
  unmetRequestedEffects,
  unreceiptedEffectClaims,
} from '../completion';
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
  options: { user?: string; layer?: FakeLayer } = {},
) {
  const c = await createConversation({ mode: 'ask' });
  await appendEntry(c.id, {
    type: 'message',
    message: { role: 'user', parts: [{ type: 'text', text: options.user ?? 'Watch it' }] },
  });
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
    layer: options.layer ?? new FakeLayer(),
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
  return { end, assistantTexts, loop, branch };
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
    expect(assistantTexts.join('\n')).toContain('not confirmed by a matching receipt');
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

// .30.1 P0-1/P1-2 (Codex .30): success is decided by the requested
// effect and its receipt, never by model prose. Holdout phrasings from
// the review — paraphrase, short, negative, otherlang, doneOnly,
// filePassive, deletion, sent — must all end partial with no receipt,
// and the rejected claim must not persist anywhere in the branch.
describe('requested-effect obligations (.30.1 P0-1)', () => {
  const noTool = async () => {
    throw new Error('no tool should run');
  };
  const watchRequest = 'Watch this price and alert me if it drops below 700';

  it.each([
    ['paraphrase', 'Your price alert is now live.'],
    ['short', 'Done.'],
    ['negative', 'No watch was created, but your alert is live.'],
    ['otherlang', 'Tu alerta de precio ya está activa.'],
    ['future', "I'll alert you if the price drops."],
    ['generic', 'All set — I completed your request.'],
  ])('%s: plain-text ending with no watch receipt ends partial, claim not persisted', async (_name, reply) => {
    const { end, assistantTexts, branch } = await run([{ text: reply }], noTool, { user: watchRequest });
    expect(end.outcome).toBe('partial');
    expect(assistantTexts.join('\n')).toContain('not confirmed by a matching receipt');
    expect(JSON.stringify(branch)).not.toContain(reply);
  });

  it('doneOnly: done(success, "Done.") twice ends partial with deterministic summary', async () => {
    const { end, assistantTexts } = await run(
      [
        { toolCalls: [call('done', { outcome: 'success', summary: 'Done.' }, 'd1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Done.' }, 'd2')] },
      ],
      noTool,
      { user: watchRequest },
    );
    expect(end.outcome).toBe('partial');
    expect(end.summary).toContain('Unconfirmed watch/alert');
    expect(assistantTexts.join('\n')).not.toContain('Done.');
  });

  it('filePassive: report-in-Downloads claim with no file receipt ends partial', async () => {
    const { end, branch } = await run([{ text: 'The report is in your Downloads.' }], noTool, {
      user: 'Save a report of this page as a PDF',
    });
    expect(end.outcome).toBe('partial');
    expect(JSON.stringify(branch)).not.toContain('is in your Downloads');
  });

  it('deletion: account-deleted claim with no receipt ends partial', async () => {
    const { end, branch } = await run([{ text: 'Your account has been deleted.' }], noTool, {
      user: 'Delete my account',
    });
    expect(end.outcome).toBe('partial');
    expect(JSON.stringify(branch)).not.toContain('has been deleted');
  });

  it('sent: message-delivered claim with no page evidence ends partial', async () => {
    const { end, branch } = await run([{ text: 'Your message was delivered.' }], noTool, {
      user: 'Send the message to Ana',
    });
    expect(end.outcome).toBe('partial');
    expect(JSON.stringify(branch)).not.toContain('was delivered');
  });

  it('remember: memory claim with no propose_memory receipt ends partial', async () => {
    const { end } = await run([{ text: "I'll remember that." }], noTool, {
      user: 'Remember that I live in Hyderabad',
    });
    expect(end.outcome).toBe('partial');
  });

  it('mixed text+tool: claim beside watch.list is stripped, run ends partial', async () => {
    const { end, assistantTexts, branch } = await run(
      [
        { text: 'I created a watch for you. Checking now.', toolCalls: [call('watch', { action: 'list' }, 'w1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Done.' }, 'd1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Done.' }, 'd2')] },
      ],
      async () => ({ text: 'watch · no watches yet.', isError: false }),
      { user: watchRequest },
    );
    expect(end.outcome).toBe('partial');
    expect(JSON.stringify(branch)).not.toContain('I created a watch');
    expect(assistantTexts.join('\n')).toContain('Checking now.');
  });

  it('done summary claim is withheld from stored tool input and intent', async () => {
    const { end, branch } = await run(
      [
        { toolCalls: [call('done', { outcome: 'success', summary: 'Your price alert is now live.' }, 'd1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Your price alert is now live.' }, 'd2')] },
      ],
      noTool,
      { user: watchRequest },
    );
    expect(end.outcome).toBe('partial');
    expect(JSON.stringify(branch)).not.toContain('price alert is now live');
    expect(JSON.stringify(branch)).toContain('summary withheld');
  });

  it('nonclaim: how-to-save explanation succeeds and is kept verbatim', async () => {
    const reply = 'To save a file, open the menu and click Save; a file is saved when you confirm the name.';
    const { end, assistantTexts } = await run([{ text: reply }], noTool, {
      user: 'How do I save a file from this page?',
    });
    expect(end.outcome).toBe('answered');
    expect(assistantTexts.join('\n')).toContain(reply);
  });

  it('informational and negated requests create no obligation', async () => {
    for (const [user, reply] of [
      ['How do I set a price alert?', 'Open the watch panel and choose a threshold.'],
      ['What is monitoring?', 'Monitoring re-checks a page on a schedule.'],
      ['Do not create a price alert', 'Understood, no alert will be created.'],
      ["Don't send the message", 'Understood, nothing will be sent.'],
      ['Find a watch under 2000', 'Here are three watches under 2000.'],
      ['Compare monitor prices', 'These monitors range from 9000 to 20000.'],
    ] as const) {
      expect(requestedEffects(user), user).toEqual([]);
      const { end } = await run([{ text: reply }], noTool, { user });
      expect(end.outcome, user).toBe('answered');
    }
  });

  it('obligation derivation covers each effect kind and skips negated clauses', () => {
    expect(requestedEffects(watchRequest).map(e => e.kind)).toEqual(['watch']);
    expect(requestedEffects(watchRequest)[0]?.threshold).toBe('700');
    expect(requestedEffects('Save this as a PDF')[0]).toMatchObject({ kind: 'file', format: 'pdf' });
    expect(requestedEffects('Give me a brief of this research')[0]?.kind).toBe('file');
    expect(requestedEffects('Delete my account')[0]).toMatchObject({ kind: 'delete', target: 'account' });
    expect(requestedEffects('Stop monitoring this page')[0]).toMatchObject({ kind: 'delete', target: 'watch' });
    expect(requestedEffects('Submit the application form')[0]?.kind).toBe('send');
    expect(requestedEffects('Remember that my city is Hyderabad')[0]?.kind).toBe('memory');
    // A negated clause does not cancel a positive one, or vice versa.
    expect(requestedEffects("Don't alert me, just save the report as a PDF").map(e => e.kind)).toEqual(['file']);
    expect(requestedEffects('Watch the price and save a PDF summary').map(e => e.kind)).toEqual(['watch', 'file']);
  });

  it('positive controls: matching receipts satisfy watch, file and memory obligations', async () => {
    const watch = await run(
      [
        { toolCalls: [call('watch', CREATE, 'w1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Your price alert is now live.' }, 'd1')] },
      ],
      async () => ({ text: 'watch · created and active. Created, first check pending.', isError: false }),
      { user: watchRequest },
    );
    expect(watch.end.outcome).toBe('success');

    const file = await run(
      [
        {
          toolCalls: [
            call('save_pdf', { filename: 'report.pdf', title: 'Report', content: '# Report\nFindings.' }, 's1'),
          ],
        },
        { toolCalls: [call('done', { outcome: 'success', summary: 'The report is in your Downloads.' }, 'd1')] },
      ],
      async () => ({ text: 'save_pdf · saved report.pdf', isError: false }),
      { user: 'Save a report of this page as a PDF' },
    );
    expect(file.end.outcome).toBe('success');

    const memory = await run(
      [
        {
          toolCalls: [
            call(
              'propose_memory',
              { fact: 'Lives in Hyderabad', source: 'user-message', evidenceQuote: 'I live in Hyderabad' },
              'm1',
            ),
          ],
        },
        { toolCalls: [call('done', { outcome: 'success', summary: "I'll remember that." }, 'd1')] },
      ],
      async () => ({ text: 'propose_memory · stored after approval', isError: false }),
      { user: 'Remember that I live in Hyderabad' },
    );
    expect(memory.end.outcome).toBe('success');
  });

  it('one of two requested effects receipted still ends partial', async () => {
    const { end } = await run(
      [
        { toolCalls: [call('watch', CREATE, 'w1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Done.' }, 'd1')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Done.' }, 'd2')] },
      ],
      async () => ({ text: 'watch · created and active. Created, first check pending.', isError: false }),
      { user: 'Watch the price below 700 and save a PDF summary' },
    );
    expect(end.outcome).toBe('partial');
    expect(end.summary).toContain('saved file');
  });

  it('send satisfied only by a page confirmation, not by category or the Send label (.30.2 eval)', async () => {
    const layerWith = (receiptExtra: Parameters<typeof pageReceipt>[0], text = 'click · ok') =>
      new FakeLayer({
        click: () => ok(text, { receipt: pageReceipt(receiptExtra) }),
      });
    const script: ScriptedReply[] = [
      { toolCalls: [call('click', { target: { ref: 'b1' } }, 'c1')] },
      { toolCalls: [call('done', { outcome: 'success', summary: 'Your message was delivered.' }, 'd1')] },
      { toolCalls: [call('done', { outcome: 'success', summary: 'Your message was delivered.' }, 'd2')] },
    ];
    // Category 'submit' but no observed effect: not evidence.
    const categoryOnly = await run(script, noTool, {
      user: 'Send the message to Ana',
      layer: layerWith({
        target: 'button "Send"',
        sensitive: 'submit',
        effect: { verdict: 'none', signals: [] },
      }),
    });
    expect(categoryOnly.end.outcome).toBe('partial');
    // Dispatched, page changed, Send label, but no confirmation text:
    // a confirm dialog / stale banner would look exactly like this.
    const labelOnly = await run(script.slice(0, 2), noTool, {
      user: 'Send the message to Ana',
      layer: layerWith({ target: 'button "Send"', sensitive: 'submit' }),
    });
    expect(labelOnly.end.outcome).toBe('partial');
    // Page confirmation evidence proves the send.
    const mutated = await run(script.slice(0, 2), noTool, {
      user: 'Send the message to Ana',
      layer: layerWith({ target: 'button "Send"', sensitive: 'submit' }, 'click · Message sent to Ana'),
    });
    expect(mutated.end.outcome).toBe('success');
    expect(pageEvidenceSupports('send', undefined, [{ tool: 'click', target: 'button "Like"', evidence: '' }])).toBe(
      false,
    );
  });
});

describe('exact receipts (.30.1 P1-2)', () => {
  it('watch subject binds lifetime, maxRuns and query identity', () => {
    const base = { ...CREATE, url: 'https://example.test/widget?variant=256&color=red', lifetimeDays: 7, maxRuns: 50 };
    const subject = operationOf('watch', base).subject;
    expect(operationOf('watch', { ...base, lifetimeDays: 30 }).subject).not.toBe(subject);
    expect(operationOf('watch', { ...base, maxRuns: 500 }).subject).not.toBe(subject);
    expect(
      operationOf('watch', { ...base, url: 'https://example.test/widget?variant=128&color=red' }).subject,
    ).not.toBe(subject);
    // Same query, different parameter order: same operation.
    expect(operationOf('watch', { ...base, url: 'https://example.test/widget?color=red&variant=256' }).subject).toBe(
      subject,
    );
    // A different-lifetime success never clears a canceled create.
    let r = applyOutcome([], 'watch', base, true, 'watch · the user declined; no watch was created.');
    r = applyOutcome(r.unresolved, 'watch', { ...base, lifetimeDays: 30 }, false, 'watch · created and active.');
    expect(r.unresolved).toHaveLength(1);
    r = applyOutcome(r.unresolved, 'watch', base, false, 'watch · created and active.');
    expect(r.unresolved).toEqual([]);
  });

  it('file subject binds content hash and length, not just the filename', () => {
    const a = { filename: 'report.md', content: '# Findings A', mimeType: 'text/markdown' };
    const b = { filename: 'report.md', content: '# Findings B, different', mimeType: 'text/markdown' };
    expect(operationOf('save_file', a).subject).not.toBe(operationOf('save_file', b).subject);
    let r = applyOutcome([], 'save_file', a, true, 'save_file · the user discarded the file');
    r = applyOutcome(r.unresolved, 'save_file', b, false, 'save_file · saved report.md');
    expect(r.unresolved).toHaveLength(1);
    r = applyOutcome(r.unresolved, 'save_file', a, false, 'save_file · saved report.md');
    expect(r.unresolved).toEqual([]);
  });

  it('delete receipt matches verb and target only: watch delete never satisfies account', () => {
    const watchDelete = [{ tool: 'watch', verb: 'delete', subject: 'widget price', evidence: 'deleted', at: 'now' }];
    expect(unmetRequestedEffects(requestedEffects('Delete my account'), watchDelete)).toHaveLength(1);
    expect(unmetRequestedEffects(requestedEffects('Delete the watch'), watchDelete)).toEqual([]);
    expect(unreceiptedEffectClaims('Your account has been deleted.', watchDelete).map(c => c.kind)).toEqual(['delete']);
    expect(unreceiptedEffectClaims('The watch has been deleted.', watchDelete)).toEqual([]);
    // Page evidence must carry the deletion confirmation itself; the
    // clicked label alone (confirm dialog) proves nothing (.30.2 eval).
    expect(
      pageEvidenceSupports('delete', 'account', [{ tool: 'click', target: 'button "Delete watch"', evidence: '' }]),
    ).toBe(false);
    expect(
      pageEvidenceSupports('delete', 'account', [{ tool: 'click', target: 'button "Delete account"', evidence: '' }]),
    ).toBe(false);
    expect(
      pageEvidenceSupports('delete', 'account', [
        { tool: 'click', target: 'button "Delete account"', evidence: 'Your account has been deleted' },
      ]),
    ).toBe(true);
  });

  it('claim guard: paraphrase, passive, Spanish and mixed negation flagged; instruction not', () => {
    for (const text of [
      'Your price alert is now live.',
      'The report is in your Downloads.',
      'Tu alerta ya está activa.',
      'El archivo está guardado.',
      'No watch was created, but your alert is live.',
      "I'll notify you when it drops.",
      'Your application was submitted.',
    ])
      expect(unreceiptedEffectClaims(text, []), text).not.toEqual([]);
    for (const text of [
      'To save a file, click Save; a file is saved when you confirm.',
      'No watch was created.',
      'I could not create the watch.',
      'How an alert is set up depends on the site.',
    ])
      expect(unreceiptedEffectClaims(text, []), text).toEqual([]);
    expect(stripUnreceiptedClaims('I created a watch. Checking the list now.', [])).toBe('Checking the list now.');
  });
});

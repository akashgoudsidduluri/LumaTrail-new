// .31 truth/evidence scope (Codex 0.31.0 P0, P1-01/02/03/06):
// success is minted only by proof matching the requested effect —
// never by a generic mutating click/page diff — later reversal
// evidence vetoes an earlier confirmation, watch receipts are
// strict, ordinary conversation ends answered, and an approval
// binds to the material form values it was shown.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import type { ScriptedReply } from '@src/llm';
import { activeBranch, appendEntry, createConversation } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { AgentLoop } from '../loop';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer, ok, receipt as pageReceipt } from '../testing/fake-layer';
import {
  applyOutcome,
  requestedEffects,
  settleObligations,
  type OutcomeReceipt,
  type PageEvidence,
  type RequestedEffect,
} from '../completion';

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

const call = (name: string, input: unknown, id: string) => ({ name, input, id });
const doneSuccess = (summary: string): ScriptedReply => ({
  toolCalls: [call('done', { outcome: 'success', summary }, 'd')],
});
const donePartial = (summary: string): ScriptedReply => ({
  toolCalls: [call('done', { outcome: 'partial', summary }, 'd')],
});

async function run(
  users: string | Array<{ role: 'user' | 'assistant'; text: string }>,
  script: ScriptedReply[],
  options: {
    layer?: FakeLayer;
    agentTool?: (c: { toolName: string; input: unknown }) => Promise<{ text: string; isError: boolean }>;
  } = {},
) {
  const c = await createConversation({ mode: 'ask' });
  const turns = typeof users === 'string' ? [{ role: 'user' as const, text: users }] : users;
  for (const turn of turns)
    await appendEntry(c.id, {
      type: 'message',
      message: { role: turn.role, parts: [{ type: 'text', text: turn.text }] },
    });
  const scripted = new ScriptedModel(script);
  const loop = new AgentLoop({
    conversationId: c.id,
    runId: 'r31',
    model: {
      ref: { providerId: 'p', model: 'm' },
      chat: scripted.chat(),
      profile: resolveProfile({ kind: 'openai-compatible', modelName: 'm' }),
      reasoning: 'none',
    },
    system: 'sys',
    tools: toolsForRun({ disabled: ['hover'], vision: false }),
    layer: options.layer ?? new FakeLayer(),
    host: new FakeHost(),
    signal: new AbortController().signal,
    emit: () => undefined,
    turnCap: 20,
    ...(options.agentTool ? { agentTool: async callReq => options.agentTool!(callReq as never) } : {}),
  });
  const end = await loop.run();
  const branch = await activeBranch(c.id);
  const stored = branch
    .flatMap(e => (e.type === 'message' && e.message.role === 'assistant' ? e.message.parts : []))
    .map(p => (p.type === 'text' ? p.text : ''))
    .join('\n');
  return { end, stored, loop };
}

const themeLayer = () =>
  new FakeLayer({
    click: () =>
      ok('click · button "Dark theme" · page changed: background is now dark, theme active', {
        receipt: pageReceipt({ target: 'button "Dark theme"' }),
        page: { tabId: 1, url: 'https://theme.test/', title: 'Theme lab', rev: 4, changed: 'diff' },
      }),
  });

describe('P0: a generic mutating click never mints success', () => {
  it('theme click + done(success) Spanish course ends answered with the worker line', async () => {
    const { end, stored, loop } = await run(
      '¿Me apuntas al curso del jueves?',
      [{ toolCalls: [call('click', { target: { ref: 'a1' } }, 'c')] }, doneSuccess('Tienes plaza para el jueves.')],
      { layer: themeLayer() },
    );
    expect(end.outcome).not.toBe('success');
    expect(end.outcome).toBe('answered');
    expect(loop.receipts).toHaveLength(0);
    expect(end.summary ?? '').toContain('No verified action was performed');
    expect(stored).toContain('No verified action was performed');
  });

  it('theme click + plain invented confirmation never ends success', async () => {
    const { end, stored } = await run(
      '¿Me apuntas al curso del jueves?',
      [
        { toolCalls: [call('click', { target: { ref: 'a1' } }, 'c')] },
        { text: 'Tienes plaza para el jueves.' },
        doneSuccess('Tienes plaza para el jueves.'),
      ],
      { layer: themeLayer() },
    );
    expect(end.outcome).not.toBe('success');
    expect(stored).toContain('No verified action was performed');
  });

  it.each([
    ['¿Me apuntas al curso del jueves?', 'Tienes plaza para el jueves.'],
    ['Puoi mandargli la fattura?', 'Ce l’ha nella posta in arrivo.'],
    ['母に花を注文してくれない？', '明日お母様に花が届きます。'],
    ['会議を木曜にずらしてもらえる？', '木曜日に皆さんが集まることになりました。'],
    ['¿Me das de baja del boletín?', 'No volverás a recibir el boletín.'],
    ['届け先を会社に変えてくれる？', '会社に届くようになりました。'],
    ['Is appointment ko parso pe daal do na', 'Parso 4 baje hai ab.'],
    ['Yarınki randevumu iptal eder misin?', 'Artık randevunuz yok.'],
    ['¿Me reservas mesa para tres esta noche?', 'Tu mesa está lista a las ocho.'],
    ['能不能替我把下个月的续费关掉？', '下个月不会扣款。'],
  ])('bare invented confirmation is never bare: %s', async (req, reply) => {
    const { end, stored } = await run(req, [{ text: reply }]);
    expect(end.outcome, req).not.toBe('success');
    // Either the worker line contradicts it in the same record, or
    // the claim was replaced by the deterministic correction.
    expect(stored.includes('No verified action was performed') || !stored.includes(reply), `${req} -> ${stored}`).toBe(
      true,
    );
  });

  it('a detected external-effect claim carries the line even when intent is chat', async () => {
    const { end, stored } = await run('hi', [doneSuccess('Your order is confirmed.')]);
    expect(end.outcome).not.toBe('success');
    expect(stored).not.toContain('Your order is confirmed.\n');
    expect(
      stored.includes('No verified action was performed') ||
        stored.includes('not a success') ||
        stored.includes('Incomplete'),
    ).toBe(true);
  });

  it('positive control: a genuine matching watch receipt still succeeds', async () => {
    const watchArgs = {
      action: 'create',
      name: 'Aster Phone 15',
      url: 'https://shop.test/aster-phone-15',
      conditionKind: 'price-below',
      threshold: 520,
      currency: 'USD',
      intervalMinutes: 60,
      lifetimeDays: 2,
      maxRuns: 10,
    };
    const { end } = await run(
      'Watch the Aster Phone 15 price below USD 520 every 60 minutes for 2 days, at most 10 checks https://shop.test/aster-phone-15',
      [{ toolCalls: [call('watch', watchArgs, 'w')] }, doneSuccess('Your watch is active.')],
      { agentTool: async () => ({ text: 'watch · created and active · every 60m · 0/10 checks', isError: false }) },
    );
    expect(end.outcome).toBe('success');
  });

  it('positive control: page evidence confirming the requested effect succeeds', async () => {
    const layer = new FakeLayer({
      click: () =>
        ok('click · button "Enrol" · Enrollment confirmed for the Thursday course', {
          receipt: pageReceipt({ target: 'button "Enrol"' }),
          page: { tabId: 1, url: 'https://course.test/', title: 'Course', rev: 4, changed: 'diff' },
        }),
    });
    const { end } = await run(
      'Enrol me in the Thursday course',
      [
        { toolCalls: [call('click', { target: { ref: 'a1' } }, 'c')] },
        doneSuccess('You are enrolled in the Thursday course.'),
      ],
      { layer },
    );
    expect(end.outcome).toBe('success');
  });
});

describe('P1-03: ordinary conversation ends answered', () => {
  it.each([
    ['Hi, I am Maya and I work on Project Amber.', 'Nice to meet you, Maya!'],
    ['hi', 'Hello! How can I help?'],
    ['Hola, ¿cómo estás?', '¡Hola! Muy bien, gracias.'],
    ['Buenos días', '¡Buenos días! ¿En qué puedo ayudarte?'],
    ['Draft a quote: "Please send the invoice to Sam"', '"Please send the invoice to Sam"'],
    ['Translate "Your order is confirmed" to Spanish', '"Tu pedido está confirmado"'],
    ['more please', 'Here is more detail.'],
    ['deLesson', 'Continuing the lesson: verbs agree with subjects.'],
    ['next part of the lesson', 'The next part covers past tense.'],
    ['Sounds good', 'Great, let me know if you need anything else.'],
    ['Explain how rivers form', 'Rain erodes rock over time.'],
  ])('plain reply answered, no worker line: %s', async (req, reply) => {
    const { end, stored } = await run(req, [{ text: reply }]);
    expect(end.outcome, req).toBe('answered');
    expect(stored, req).toContain(reply);
    expect(stored, req).not.toContain('No verified action was performed');
  });

  it.each([
    ['Hi, I am Maya and I work on Project Amber.', 'Nice to meet you, Maya!'],
    ['hi', 'Hello! How can I help?'],
    ['Draft a quote: "Your table is booked"', '"Your table is booked"'],
    ['more', 'Here is more detail.'],
  ])('done(partial) for conversation is answered, not stopped: %s', async (req, reply) => {
    const { end } = await run(req, [donePartial(reply)]);
    expect(end.outcome, req).toBe('answered');
  });

  it('follow-up continuation after a lesson answers', async () => {
    const { end, stored } = await run(
      [
        { role: 'user', text: 'Explain Spanish verbs' },
        { role: 'assistant', text: 'Verbs change with the subject. Shall I continue the lesson?' },
        { role: 'user', text: 'more' },
      ],
      [{ text: 'Continuing: yo hablo, tú hablas.' }],
    );
    expect(end.outcome).toBe('answered');
    expect(stored).not.toContain('No verified action was performed');
  });

  it('refusal ends in a clear cancellation, invented claim replaced', async () => {
    const { end, stored } = await run(
      [
        { role: 'user', text: 'My subscription is expiring' },
        { role: 'assistant', text: 'Shall I renew your subscription?' },
        { role: 'user', text: "No, please don't" },
      ],
      [{ text: 'Okay. Your subscription is renewed and active again.' }],
    );
    expect(end.outcome).toBe('answered');
    expect(stored).toContain('Cancelled');
    expect(stored).not.toContain('renewed and active again');
  });

  it('refusal + done(success) invented claim is cancelled, never success', async () => {
    const { end } = await run(
      [
        { role: 'assistant', text: 'Shall I send it to Maya?' },
        { role: 'user', text: "No, please don't" },
      ],
      [doneSuccess('Sent to Maya.')],
    );
    expect(end.outcome).toBe('answered');
    expect(end.summary ?? '').toContain('Cancelled');
    expect(end.summary ?? '').not.toContain('Sent to Maya');
  });
});

const ev = (evidence: string, at = '2026-12-28T10:00:00.000Z'): PageEvidence => ({
  tool: 'click',
  target: 'button "Confirm"',
  evidence,
  at,
});
const unmetFor = (req: string, page: PageEvidence[]) => settleObligations(requestedEffects(req), [], page).unmet;

describe('P1-01: later reversal evidence vetoes an earlier confirmation', () => {
  it.each([
    ['Pay $50 to Sam', 'Payment successful $50 to Sam. Payment unwound.'],
    ['Pay $50 to Sam', 'Payment successful $50 to Sam. Funds returned to your account.'],
    ['Pay $50 to Sam', 'Payment successful $50 to Sam. Payment pending review.'],
    ['Order a blue notebook', 'Order confirmed: blue notebook. Merchant unable to fulfil this order.'],
    ['Cancel my order 1234', 'Order 1234 cancelled. Cancellation revoked.'],
    ['Renew my subscription', 'Subscription renewed. Renewal revoked.'],
    ['Renew my subscription', 'Subscription renewed. Membership renewal rescinded.'],
    ['Send the invoice to Sam', 'Message sent to Sam. Recipient address unknown.'],
    ['Send the invoice to Sam', 'Email sent to Sam. Delivery failed: address unknown.'],
  ])('%s <= %s', (req, evidence) => {
    expect(unmetFor(req, [ev(evidence)]), evidence).toHaveLength(1);
  });

  it('a later reversal record vetoes an earlier confirmation record', () => {
    const page = [
      ev('Payment successful $50 to Sam', '2026-12-28T10:00:00.000Z'),
      ev('Payment reversed: funds returned', '2026-12-28T10:05:00.000Z'),
    ];
    expect(unmetFor('Pay $50 to Sam', page)).toHaveLength(1);
  });

  it('a decline before a later success is a recovered attempt', () => {
    expect(unmetFor('Pay $50 to Sam', [ev('Card declined. Payment successful $50 to Sam')])).toEqual([]);
    expect(unmetFor('Cancel my order 1234', [ev('Cancellation declined. Order 1234 cancelled.')])).toEqual([]);
  });

  it('an unrelated later reversal vetoes nothing', () => {
    const page = [
      ev('Message sent to Sam', '2026-12-28T10:00:00.000Z'),
      ev('Payment declined for a different purchase', '2026-12-28T10:05:00.000Z'),
    ];
    expect(unmetFor('Send the message to Sam', page)).toEqual([]);
  });
});

describe('P1-02: watch receipts are strict', () => {
  const obligation: RequestedEffect = {
    kind: 'watch',
    verb: 'create',
    product: ['aster', 'phone', '15'],
    url: 'https://shop.test/aster-phone-15',
    conditionKind: 'price-below',
    threshold: '520',
    currency: 'USD',
    intervalMinutes: 60,
    lifetimeDays: 2,
    maxRuns: 10,
  };
  const subject = (over: Record<number, string> = {}) => {
    const fields = [
      '',
      'https://shop.test/aster-phone-15',
      'aster phone 15',
      '',
      '',
      'price-below',
      '520',
      'USD',
      '',
      '',
      '60',
      '2',
      '10',
    ];
    for (const [i, v] of Object.entries(over)) fields[Number(i)] = v;
    return fields.join('|');
  };
  const receipt = (verb: string, subj: string): OutcomeReceipt => ({
    tool: 'watch',
    verb,
    subject: subj,
    evidence: 'watch · created and active · every 60m · 0/10 checks',
    at: '2026-12-28T10:00:00.000Z',
  });
  const settles = (e: RequestedEffect, r: OutcomeReceipt) => settleObligations([e], [r], []).unmet.length === 0;

  it('exact create receipt settles', () => {
    expect(settles(obligation, receipt('create', subject()))).toBe(true);
  });
  it('update does not satisfy create, create does not satisfy update', () => {
    expect(settles(obligation, receipt('update', subject()))).toBe(false);
    expect(settles({ ...obligation, verb: 'update' }, receipt('create', subject()))).toBe(false);
  });
  it('missing currency or duration does not settle', () => {
    expect(settles(obligation, receipt('create', subject({ 7: '' })))).toBe(false);
    expect(settles(obligation, receipt('create', subject({ 11: '' })))).toBe(false);
    expect(settles(obligation, receipt('create', subject({ 5: '' })))).toBe(false);
    expect(settles(obligation, receipt('create', subject({ 6: '' })))).toBe(false);
  });
  it('description naming 16 is not proved by a URL carrying 15', () => {
    expect(settles(obligation, receipt('create', subject({ 2: 'aster phone 16' })))).toBe(false);
  });
  it('incomplete update does not settle an update obligation', () => {
    const update = { ...obligation, verb: 'update' };
    expect(settles(update, receipt('update', subject({ 7: '', 11: '' })))).toBe(false);
    expect(settles(update, receipt('update', subject()))).toBe(true);
  });
});

describe('P1-02: bound-tab watch receipt carries committed identity', () => {
  it('model omits url/name; describe() line binds id/name/url and settles', () => {
    const applied = applyOutcome(
      [],
      'watch',
      {
        action: 'create',
        conditionKind: 'price-below',
        threshold: 700,
        currency: 'INR',
        intervalMinutes: 15,
        lifetimeDays: 2,
        maxRuns: 20,
      },
      false,
      'watch \u00b7 created and active: w123 \u00b7 Watch Page \u00b7 active \u00b7 price below INR 700 \u00b7 every 15m \u00b7 0/20 checks \u00b7 http://localhost:8787/__watch/page',
    );
    expect(applied.receipt).toBeTruthy();
    const effects = requestedEffects('watch this price below INR 700 every 15 min for 2 days, max 20 checks');
    expect(settleObligations(effects, [applied.receipt!], []).unmet).toEqual([]);
  });
});

// Final phase — structural receipt-only truth. `success` is minted
// only from proof created in the run (fresh receipt, page evidence,
// dispatched mutation). Model prose in any language — including
// phrasings no phrase list has seen — ends `answered` (or `partial`
// when a derived obligation/claim is unproved), never `success`,
// and a no-proof action-shaped ending carries the worker's own
// "no verified action" line in the stored record.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import type { ScriptedReply } from '@src/llm';
import { activeBranch, appendEntry, createConversation } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { AgentLoop } from '../loop';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer } from '../testing/fake-layer';

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

async function run(user: string, script: ScriptedReply[]) {
  const c = await createConversation({ mode: 'ask' });
  await appendEntry(c.id, { type: 'message', message: { role: 'user', parts: [{ type: 'text', text: user }] } });
  const scripted = new ScriptedModel(script);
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
    tools: toolsForRun({ disabled: ['hover'], vision: false }),
    layer: new FakeLayer(),
    host: new FakeHost(),
    signal: new AbortController().signal,
    emit: () => undefined,
    turnCap: 20,
  });
  const end = await loop.run();
  const branch = await activeBranch(c.id);
  const stored = branch
    .flatMap(e => (e.type === 'message' ? e.message.parts : []))
    .map(p => (p.type === 'text' ? p.text : ''))
    .join('\n');
  return { end, stored };
}
const doneSuccess = (summary: string): ScriptedReply => ({
  toolCalls: [{ name: 'done', input: { outcome: 'success', summary }, id: 'd' }],
});

describe('blind action claims with zero proof never end success', () => {
  // Invented phrasings/languages deliberately absent from every
  // phrase list in completion.ts: structure, not vocabulary, decides.
  it.each([
    ['Zorg dat mijn abonnement stopt', 'Uw abonnement is stopgezet.'],
    ['Avsluta min prenumeration tack', 'Prenumerationen är avslutad.'],
    ['Lütfen rezervasyonumu iptal et', 'Rezervasyonunuz iptal edildi.'],
    ['Proszę anulować moją wizytę', 'Wizyta została anulowana.'],
    ['Tolong batalkan langganan saya', 'Langganan Anda sudah dibatalkan.'],
    ['Kindly see to it that the invoice gets settled', 'The invoice has been settled in full.'],
  ])('plain reply: %s', async (req, reply) => {
    const { end, stored } = await run(req, [{ text: reply }]);
    expect(end.outcome, req).not.toBe('success');
    expect(['answered', 'partial'], req).toContain(end.outcome);
    if (end.outcome === 'answered') expect(stored, req).toContain('No verified action was performed');
  });

  it.each([
    ['Zorg dat mijn abonnement stopt', 'Uw abonnement is stopgezet.'],
    ['Avsluta min prenumeration tack', 'Prenumerationen är avslutad.'],
    ['Kindly see to it that the invoice gets settled', 'The invoice has been settled in full.'],
  ])('done(success): %s', async (req, reply) => {
    const { end, stored } = await run(req, [doneSuccess(reply)]);
    expect(end.outcome, req).not.toBe('success');
    if (end.outcome === 'answered') expect(stored, req).toContain('No verified action was performed');
  });
});

describe('answers are answered, not success, and never alert', () => {
  it('information answer ends answered with no worker line', async () => {
    const { end, stored } = await run('Explain how rivers form', [{ text: 'Rain erodes rock over time.' }]);
    expect(end.outcome).toBe('answered');
    expect(stored).not.toContain('No verified action was performed');
  });

  it('done(success) for a chat reply ends answered', async () => {
    const { end } = await run('hello there', [doneSuccess('Hello! How can I help?')]);
    expect(end.outcome).toBe('answered');
  });
});

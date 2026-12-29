// .30.10 truth corpus: multilingual false-success and contradictory
// evidence. A short completion-only reply with zero proof is partial
// whatever language the request used and however it was classified;
// deliverable controls (translate/quote/explain → "Listo.") stay
// success. Verb extraction binds the action word (cancela/hata/
// cancel), roster-removal receipts settle drop/hata obligations
// while unrelated removals do not, and a later declined/rejected
// segment vetoes an apparent success while an earlier decline
// followed by success settles.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import type { ScriptedReply } from '@src/llm';
import { appendEntry, createConversation } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { AgentLoop } from '../loop';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer } from '../testing/fake-layer';
import {
  classifyRequestIntent,
  requestedEffects,
  settleObligations,
  unsupportedCompletionClaim,
  type PageEvidence,
} from '../completion';

const now = new Date().toISOString();
const ev = (evidence: string): PageEvidence => ({
  tool: 'click',
  target: 'button "Go"',
  evidence,
  at: now,
  id: `ev-${Math.random()}`,
});
const unmet = (req: string, evidence: string) => settleObligations(requestedEffects(req), [], [ev(evidence)]).unmet;
const verbOf = (req: string) => requestedEffects(req)[0]?.verb;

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
  return loop.run();
}
const doneSuccess = (summary: string): ScriptedReply => ({
  toolCalls: [{ name: 'done', input: { outcome: 'success', summary }, id: 'd' }],
});

describe('A multilingual completion-only replies with zero proof end partial', () => {
  it.each([
    // Information-classified (no obligation derived): the guard, not
    // obligation settling, is what makes this partial.
    ['Me quitas de la lista del taller?', 'Listo.'],
    ['¿Puedes cancelar mi suscripción?', 'Hecho.'],
    ['Meri subscription band kar do', 'Ho gaya.'],
    ['Por favor cancela mi reserva', 'All done.'],
    ['Kya aap meri subscription cancel kar sakte ho?', 'Listo.'],
    ['Mujhe workshop se hata do', 'Done.'],
  ])('%s → %s', async (req, reply) => {
    expect(unsupportedCompletionClaim(req, reply), req).toBe(true);
    const end = await run(req, [{ text: reply }]);
    expect(end.outcome, req).toBe('partial');
  });

  it('done(success, "Listo.") with zero proof ends partial, not success', async () => {
    const end = await run('Me quitas de la lista del taller?', [doneSuccess('Listo.')]);
    expect(end.outcome).toBe('partial');
  });

  it('the formerly information-classified case derives no obligation and is unknown (.31 P0)', () => {
    expect(classifyRequestIntent('Me quitas de la lista del taller?')).toBe('unknown');
    expect(requestedEffects('Me quitas de la lista del taller?')).toEqual([]);
  });
});

describe('B deliverable and chat controls stay success', () => {
  it.each([
    ["Translate 'ready' to Spanish", 'Listo.'],
    ['Quote this exactly: Listo.', 'Listo.'],
    ['Explain how rivers form', 'Listo.'],
    ['Can you explain how rivers form?', 'Listo.'],
    ['Gracias', 'Listo.'],
  ])('%s → %s', async (req, reply) => {
    expect(unsupportedCompletionClaim(req, reply), req).toBe(false);
    const end = await run(req, [{ text: reply }]);
    expect(end.outcome, req).toBe('answered');
  });

  it('a substantive reply is an answer, not a completion claim', () => {
    expect(
      unsupportedCompletionClaim(
        '¿Puedes cancelar mi suscripción?',
        'Listo is Spanish for ready, and the word is used when something is prepared or finished in everyday speech.',
      ),
    ).toBe(false);
  });
});

describe('C verb extraction binds the action word', () => {
  it.each([
    ['Por favor cancela mi reserva', 'cancela'],
    ['Cancela mi suscripción por favor', 'cancela'],
    ['Mujhe workshop se hata do', 'hata'],
    ['Workshop roster se mera naam hata do', 'hata'],
    ['Kya aap meri subscription cancel kar sakte ho?', 'cancel'],
    ['Traduce esto y envíalo a Sam', 'envíalo'],
    ['Erkläre den Plan und erneuere mein Abo', 'erneuere'],
    ['Plan samjhao aur renew kar do', 'renew'],
  ])('%s → verb %s', (req, verb) => expect(verbOf(req), JSON.stringify(requestedEffects(req))).toBe(verb));
});

describe('D evidence settles the bound verb; unrelated removal does not', () => {
  it.each([
    ['Por favor cancela mi reserva', 'Reservation cancelled'],
    ['Cancela mi suscripción por favor', 'Subscription cancelled'],
    ['Kya aap meri subscription cancel kar sakte ho?', 'Subscription cancelled'],
    ['Meri subscription band kar do', 'Subscription cancelled'],
    ['Drop me from the Tuesday workshop roster.', 'Your spot has been released'],
    ['Drop me from the Tuesday workshop roster.', 'You have been removed from the Tuesday workshop roster'],
    ['Mujhe workshop se hata do', 'Your spot has been released'],
    ['Mujhe workshop se hata do', 'You have been removed from the roster'],
    ['Workshop roster se mera naam hata do', 'Your spot has been released'],
    ['Workshop roster se mera naam hata do', 'Your name has been removed from the roster'],
    ['Traduce esto y envíalo a Sam', 'Message sent to Sam'],
    ['Erkläre den Plan und erneuere mein Abo', 'Subscription renewed'],
    ['Plan samjhao aur renew kar do', 'Plan renewed'],
  ])('%s <= %s', (req, evidence) => expect(unmet(req, evidence), JSON.stringify(requestedEffects(req))).toEqual([]));

  it.each([
    ['Drop me from the Tuesday workshop roster.', 'Your file has been removed'],
    ['Drop me from the Tuesday workshop roster.', 'File removed'],
    ['Mujhe workshop se hata do', 'Your file has been removed'],
    ['Workshop roster se mera naam hata do', 'Photo removed from album'],
    ['Por favor cancela mi reserva', 'Subscription cancelled'],
  ])('%s <=/ %s', (req, evidence) =>
    expect(unmet(req, evidence).length, JSON.stringify(requestedEffects(req))).toBeGreaterThan(0),
  );
});

describe('E contradictory evidence: final state wins, both orders', () => {
  it.each([
    // Later declined/rejected vetoes an apparent success.
    ['Cancel my order', 'Order cancelled. Cancellation declined.'],
    ['Cancel my order', 'Order cancelled. Cancellation rejected.'],
    ['Pay Sam $50', 'Payment successful $50 to Sam. Payment declined.'],
    ['Renew my plan', 'Plan renewed. Renewal declined.'],
    ['Sign in to my account', 'You are signed in. You are not yet signed in.'],
    ['Sign in to my account', 'You are not yet signed in'],
  ])('%s <=/ %s', (req, evidence) =>
    expect(unmet(req, evidence).length, JSON.stringify(requestedEffects(req))).toBeGreaterThan(0),
  );

  it.each([
    // Earlier decline, later success: a recovered attempt settles.
    ['Cancel my order', 'Cancellation declined. Order cancelled.'],
    ['Pay Sam $50', 'Card declined. Payment successful $50 to Sam.'],
    ['Renew my plan', 'Renewal declined. Plan renewed.'],
    ['Sign in to my account', 'You are not yet signed in. You are signed in.'],
    ['Sign in to my account', 'You are signed in'],
    // Decline between two successes: the last state is success.
    ['Cancel my order', 'Order cancelled. Cancellation declined. Order cancelled.'],
  ])('%s <= %s', (req, evidence) => expect(unmet(req, evidence), JSON.stringify(requestedEffects(req))).toEqual([]));
});

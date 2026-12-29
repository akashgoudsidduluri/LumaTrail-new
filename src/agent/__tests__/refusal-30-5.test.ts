import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import { activeBranch, appendEntry, createConversation } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { EMPTY_GUARDS } from '@src/store/types';
import { AgentLoop, MODEL_CONSENT_REFUSED, STOPPED_NOTE } from '../loop';
import type { LoopOptions } from '../loop';
import { note } from '../records';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer } from '../testing/fake-layer';
import { requestedEffects } from '../completion';

// .30.5 P1-03: a terminal refusal (model consent denied) or a user Stop
// ends that goal. Its obligations must not be re-derived from history
// and judge the next, unrelated answer. Resuming takes a visible new
// user message (resend, or an explicit continue) + fresh permission.

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

type EntrySpec = { user: string } | { refusal: true } | { stopped: true };

async function run(entries: EntrySpec[], replies: unknown[], extra: Partial<LoopOptions> = {}) {
  const c = await createConversation({ mode: 'ask' });
  for (const e of entries) {
    if ('user' in e)
      await appendEntry(c.id, {
        type: 'message',
        message: { role: 'user', parts: [{ type: 'text', text: e.user }] },
      });
    else if ('refusal' in e)
      await appendEntry(c.id, { type: 'ui', kind: 'notice', data: { text: MODEL_CONSENT_REFUSED, tone: 'info' } });
    else
      await appendEntry(c.id, {
        type: 'message',
        message: { role: 'user', parts: [{ type: 'text', text: note(STOPPED_NOTE) }] },
        appOwned: { kind: 'notice' },
      });
  }
  const scripted = new ScriptedModel(replies as never);
  const loop = new AgentLoop({
    conversationId: c.id,
    runId: 'r-refusal',
    model: {
      ref: { providerId: 'fixture', model: 'fixture-model' },
      chat: scripted.chat(),
      profile: resolveProfile({ kind: 'openai-compatible', modelName: 'fixture-model' }),
      reasoning: 'none',
    },
    system: 'sys',
    tools: toolsForRun({ disabled: ['hover'], vision: false }),
    layer: new FakeLayer(),
    host: new FakeHost(),
    signal: new AbortController().signal,
    emit: () => undefined,
    turnCap: 10,
    ...extra,
  });
  const end = await loop.run();
  const branch = JSON.stringify(await activeBranch(c.id));
  return { end, loop, branch, scripted };
}

const WITHDRAW = 'Withdraw my application ORCHARD-SAMPLE';
const CAPITAL = 'What is the capital of Japan?';
const TOKYO = [{ text: 'Tokyo.' }];

describe('terminal refusal ends the goal (.30.5 P1-03)', () => {
  it('refused withdraw, then an unrelated question: the answer stands', async () => {
    const { end, loop, branch } = await run([{ user: WITHDRAW }, { refusal: true }, { user: CAPITAL }], TOKYO);
    expect(end).toMatchObject({ status: 'done', outcome: 'answered' });
    expect(branch).toContain('Tokyo.');
    expect(branch).not.toContain('Unconfirmed');
    expect(loop.obligations).toEqual([]);
  });

  it('restored obligations from the refused goal are dropped, not carried', async () => {
    const restored = requestedEffects(WITHDRAW).map(e => ({
      ...e,
      id: 'obl-0-restored',
      since: '2026-12-20T00:00:00.000Z',
    }));
    expect(restored.length).toBeGreaterThan(0);
    const { end, loop } = await run([{ user: WITHDRAW }, { refusal: true }, { user: CAPITAL }], TOKYO, {
      restore: {
        debt: [],
        guards: EMPTY_GUARDS,
        unresolved: [],
        receipts: [],
        obligations: restored as never,
        pageEvidence: [],
        settledObligations: [],
      },
    });
    expect(end.outcome).toBe('answered');
    expect(loop.obligations).toEqual([]);
    expect(loop.settledObligations).toContain('obl-0-restored');
  });

  it('explicit continue after refusal revives the goal and still needs proof', async () => {
    const { end, loop, branch } = await run(
      [{ user: WITHDRAW }, { refusal: true }, { user: 'continue' }],
      [{ text: 'Done.' }],
    );
    expect(end.outcome).toBe('partial');
    expect(branch).toContain('Unconfirmed');
    expect(loop.obligations.length).toBeGreaterThan(0);
  });

  it('resending the refused request derives a fresh obligation', async () => {
    const { end, branch } = await run([{ user: WITHDRAW }, { refusal: true }, { user: WITHDRAW }], [{ text: 'Done.' }]);
    expect(end.outcome).toBe('partial');
    expect(branch).toContain('Unconfirmed');
  });

  it('a user Stop is also a terminal boundary for the next question', async () => {
    const { end, loop, branch } = await run([{ user: WITHDRAW }, { stopped: true }, { user: CAPITAL }], TOKYO);
    expect(end).toMatchObject({ status: 'done', outcome: 'answered' });
    expect(branch).toContain('Tokyo.');
    expect(loop.obligations).toEqual([]);
  });

  it('control: without a refusal, the unproved obligation still judges the next answer', async () => {
    const { end, branch } = await run([{ user: WITHDRAW }, { user: CAPITAL }], TOKYO);
    expect(end.outcome).toBe('partial');
    expect(branch).toContain('Unconfirmed');
  });
});

describe('cancelled hand-over is final (.30.5)', () => {
  it('done(success) after a cancelled hand-over ends partial with the deterministic summary', async () => {
    const userStep = {
      ok: false,
      text: 'button «Pay» is a payment',
      error: {
        code: 'USER_STEP',
        message: 'button «Pay» is a payment',
        details: { reason: 'pay', target: 'button «Pay»', site: 'shop.example' },
      },
    };
    const layer = new FakeLayer({ click: () => userStep as never });
    const host = new FakeHost();
    host.answer = 'cancelled';
    const { end, branch } = await run(
      [{ user: 'What is on this page?' }],
      [
        { toolCalls: [{ name: 'click', input: { target: { ref: 'a1' } }, id: 'c' }] },
        { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'All finished.' }, id: 'd' }] },
      ],
      { layer, host },
    );
    expect(end.outcome).toBe('partial');
    expect(end.summary).toContain('you cancelled the hand-over step');
    expect(branch).not.toContain('All finished.');
  });
});

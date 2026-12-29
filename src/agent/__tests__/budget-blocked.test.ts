import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import type { ScriptedReply } from '@src/llm';
import { activeBranch, appendEntry, createConversation } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { AgentLoop } from '../loop';
import type { LoopOptions } from '../loop';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer, failed, ok } from '../testing/fake-layer';

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

async function setup(script: ScriptedReply[], layer = new FakeLayer(), extra: Partial<LoopOptions> = {}) {
  const c = await createConversation({ mode: 'ask' });
  await appendEntry(c.id, {
    type: 'message',
    message: { role: 'user', parts: [{ type: 'text', text: 'Do the task' }] },
  });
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
    tools: toolsForRun({ vision: false }),
    layer,
    host: new FakeHost(),
    signal: new AbortController().signal,
    emit: () => undefined,
    turnCap: 100,
    ...extra,
  });
  return { c, loop, layer, scripted };
}

async function texts(conversationId: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const e of await activeBranch(conversationId)) {
    if (e.type !== 'message' || e.message.role !== 'tool') continue;
    for (const p of e.message.parts) if (p.type === 'tool-result') out[p.toolCallId] = p.text;
  }
  return out;
}

const call = (name: string, input: unknown, id: string) => ({ name, input, id });
const donePartial = (id: string, summary: string) => ({
  toolCalls: [call('done', { outcome: 'partial', summary }, id)],
});
const page = (title: string, url = 'https://codeforces.com/problemset') => ({
  tabId: 1,
  url,
  title,
  rev: 4,
  changed: 'full' as const,
});
const cfResult = () =>
  ok(
    [
      'snapshot · tab 1 · rev 4 · 1 refs',
      'heading "Verify you are human"',
      '[a1] checkbox "Verify you are human"',
      'text "Performance & security by Cloudflare"',
    ].join('\n'),
    { page: page('Just a moment...') },
  );
const normalResult = () =>
  ok('snapshot · tab 1 · rev 5 · 2 refs\nheading "Problemset"\n[a1] link "1730A"', {
    page: page('Problemset'),
  });

describe('budget-end synthesis', () => {
  it('synthesizes a labelled partial answer when the time budget nears exhaustion', async () => {
    let now = 0;
    const layer = new FakeLayer({
      snapshot: () => {
        now = 1_235_000; // inside the 30s synthesis reserve of the scaled budget (420s x 3 segments)
        return ok('snapshot · results', { page: page('Results', 'https://shop.example/results') });
      },
    });
    const { loop, scripted } = await setup(
      [{ toolCalls: [call('snapshot', {}, 'a')] }, donePartial('s', 'The first result costs 499.')],
      layer,
      { budget: { now: () => now } },
    );
    const end = await loop.run();
    expect(end).toMatchObject({ status: 'capped', outcome: 'partial', cause: 'budget' });
    expect(end.summary).toContain('**Partial result —');
    expect(end.summary).toContain('The first result costs 499.');
    expect(end.summary).toContain('**Observed before stopping**');
    expect(end.summary).toContain('snapshot on «Results» (shop.example): ok');
    expect(end.summary).toContain('**Not verified:**');
    // The synthesis turn offers only done: no more tools can burn budget.
    expect(scripted.calls).toHaveLength(2);
    expect(scripted.calls[1].tools.map(t => t.name)).toEqual(['done']);
  });

  it('falls back to a deterministic partial answer when the wall clock is already spent', async () => {
    let now = 0;
    const layer = new FakeLayer({
      snapshot: () => {
        now = 1_300_000; // past the whole scaled budget (420s x 3 segments): a model call would overrun it
        return ok('snapshot · results', { page: page('Results', 'https://shop.example/results') });
      },
    });
    const { loop, scripted } = await setup([{ toolCalls: [call('snapshot', {}, 'a')] }], layer, {
      budget: { now: () => now },
    });
    const end = await loop.run();
    expect(end).toMatchObject({ status: 'capped', outcome: 'partial', cause: 'budget' });
    expect(end.summary).toContain('**Partial result — the run ran out of its time budget');
    expect(end.summary).toContain('snapshot on «Results» (shop.example): ok');
    expect(scripted.calls).toHaveLength(1); // no synthesis model call was attempted
  });

  it('falls back deterministically when the synthesis model call fails', async () => {
    const layer = new FakeLayer({ read: () => ok('read · ok', { page: page('Doc', 'https://example.com/doc') }) });
    const { loop } = await setup(
      [{ toolCalls: [call('read', {}, 'a')] }, { error: new Error('provider down') }],
      layer,
      { turnCap: 1, segments: { maxSegments: 1 } },
    );
    const end = await loop.run();
    expect(end).toMatchObject({ status: 'capped', outcome: 'partial' });
    expect(end.summary).toContain('**Partial result —');
    expect(end.summary).toContain('read on «Doc» (example.com): ok');
  });

  it('answers honestly that nothing was verified when the budget dies before any observation', async () => {
    let now = 0;
    const { loop, scripted } = await setup([], new FakeLayer(), {
      budget: { maxWallClockMs: 1_000, now: () => now },
    });
    now = 5_000;
    const end = await loop.run();
    expect(end).toMatchObject({ status: 'capped', outcome: 'partial', cause: 'budget' });
    expect(end.summary).toContain('nothing was verified');
    expect(scripted.calls).toHaveLength(0);
  });

  it('stops dispatching at the tool-call limit and synthesizes from observations', async () => {
    const layer = new FakeLayer({ read: () => ok('read · ok') });
    const { c, loop } = await setup(
      [
        { toolCalls: [call('read', {}, 'a'), call('read', {}, 'b'), call('read', {}, 'c')] },
        donePartial('s', 'Two reads done.'),
      ],
      layer,
      { budget: { maxToolCalls: 2 } },
    );
    const end = await loop.run();
    expect(layer.calls.filter(x => x.tool === 'read')).toHaveLength(2);
    expect((await texts(c.id)).c).toContain('run budget is spent');
    expect(end).toMatchObject({ status: 'capped', outcome: 'partial' });
    expect(end.summary).toContain('**Partial result —');
    expect(end.summary).toContain('Two reads done.');
  });
});

describe('early blocked-page detection in the loop', () => {
  it('re-observes once, then hands a Cloudflare check to the user promptly', async () => {
    const layer = new FakeLayer({
      snapshot: (_args, n) => (n < 2 ? cfResult() : normalResult()),
      ask_user: () => normalResult(),
    });
    const { c, loop } = await setup(
      [
        { toolCalls: [call('snapshot', {}, 'a')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Through.' }, 'd')] },
      ],
      layer,
    );
    const end = await loop.run();
    expect(layer.calls.map(x => x.tool)).toEqual(['snapshot', 'snapshot', 'ask_user']);
    const ask = layer.calls.find(x => x.tool === 'ask_user')!;
    expect(ask.args).toMatchObject({ tabId: 1, kind: 'takeover' });
    expect(String(ask.args.message)).toContain('codeforces.com');
    const text = (await texts(c.id)).a;
    expect(text).toContain('blocked page: this is a Cloudflare security check');
    expect(text).toContain('gave the tab back');
    expect(end.outcome).toBe('answered');
  });

  it('does not hand over again when the page is still blocked after the user step', async () => {
    const layer = new FakeLayer({
      snapshot: () => cfResult(),
      ask_user: () => cfResult(),
    });
    const { c, loop } = await setup(
      [
        { toolCalls: [call('snapshot', {}, 'a')] },
        { toolCalls: [call('snapshot', {}, 'b')] },
        donePartial('d', 'Blocked by the security check.'),
      ],
      layer,
    );
    await loop.run();
    expect(layer.calls.filter(x => x.tool === 'ask_user')).toHaveLength(1);
    const all = await texts(c.id);
    expect(all.a).toContain('still blocked afterwards');
    expect(all.b).toContain('still blocked');
    expect(all.b).toContain('Do not retry against it');
  });

  it('needs no hand-over when the block clears on the one re-observe', async () => {
    const layer = new FakeLayer({
      snapshot: (_args, n) => (n === 0 ? cfResult() : normalResult()),
    });
    const { c, loop } = await setup(
      [
        { toolCalls: [call('snapshot', {}, 'a')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Through.' }, 'd')] },
      ],
      layer,
    );
    await loop.run();
    expect(layer.calls.map(x => x.tool)).toEqual(['snapshot', 'snapshot']);
    expect((await texts(c.id)).a).toContain('cleared on re-observe');
  });

  it('hands a 503 rate-limit page over and reports a user cancel without retrying', async () => {
    const busy = () =>
      ok('heading "503"\ntext "Our servers are currently experiencing a rush hour. Please try again later."', {
        page: page('503 - Service Unavailable Error', 'https://www.amazon.in/dp/example'),
      });
    const layer = new FakeLayer({
      snapshot: () => busy(),
      ask_user: () => failed('USER_DECLINED', 'The user cancelled the step.'),
    });
    const { c, loop } = await setup(
      [{ toolCalls: [call('snapshot', {}, 'a')] }, donePartial('d', 'The site was overloaded.')],
      layer,
    );
    const end = await loop.run();
    expect(layer.calls.filter(x => x.tool === 'ask_user')).toHaveLength(1);
    expect(String(layer.calls.find(x => x.tool === 'ask_user')!.args.message)).toContain('rate-limiting');
    expect((await texts(c.id)).a).toContain('rate-limit / service-unavailable page');
    expect((await texts(c.id)).a).toContain('user cancelled');
    expect(end.outcome).toBe('partial');
  });

  it('does not flag an article mentioning captcha and Cloudflare', async () => {
    const layer = new FakeLayer({
      snapshot: () =>
        ok(
          [
            'heading "The history of the CAPTCHA"',
            'text "Just a moment, the page says, while Cloudflare checks your browser and asks you to verify you are human."',
          ].join('\n'),
          { page: page('The history of the CAPTCHA', 'https://blog.example.com/captcha') },
        ),
    });
    const { loop } = await setup(
      [
        { toolCalls: [call('snapshot', {}, 'a')] },
        { toolCalls: [call('done', { outcome: 'success', summary: 'Read it.' }, 'd')] },
      ],
      layer,
    );
    await loop.run();
    expect(layer.calls.map(x => x.tool)).toEqual(['snapshot']); // no re-observe, no hand-over
  });
});

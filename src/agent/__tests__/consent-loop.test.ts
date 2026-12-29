import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ScriptedModel, resolveProfile } from '@src/llm';
import { appendEntry, createConversation } from '@src/store/conversations';
import { closeDb } from '@src/store/db';
import { AgentLoop } from '../loop';
import type { LoopOptions } from '../loop';
import { toolsForRun } from '../tools';
import { FakeHost, FakeLayer } from '../testing/fake-layer';
import { assertModelCallInScope, createRunScope } from '../../lumatrail/run-scope';

afterEach(async () => {
  await closeDb();
  globalThis.indexedDB = new IDBFactory();
});

async function setup(extra: Partial<LoopOptions>) {
  const c = await createConversation({ mode: 'ask' });
  await appendEntry(c.id, {
    type: 'message',
    message: { role: 'user', parts: [{ type: 'text', text: 'Do the task' }] },
  });
  const scripted = new ScriptedModel([
    { toolCalls: [{ name: 'done', input: { outcome: 'success', summary: 'All done.' }, id: 'd' }] },
  ]);
  const loop = new AgentLoop({
    conversationId: c.id,
    runId: 'r1',
    model: {
      ref: { providerId: 'prov-a', model: 'model-a' },
      chat: scripted.chat(),
      profile: resolveProfile({ kind: 'openai-compatible', modelName: 'model-a' }),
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
  return { loop, scripted };
}

describe('provider consent in the loop (P1/B3)', () => {
  it('consent check runs before the model call; matching scope lets the run proceed', async () => {
    const { scope, grant } = createRunScope({
      runId: 'r1',
      task: 't',
      providerId: 'prov-a',
      model: 'model-a',
      baseUrl: 'https://a.example.com/v1',
      local: false,
      screenshotsAllowed: false,
    });
    let checks = 0;
    const seen: Array<{ categories: readonly string[]; purpose: string }> = [];
    const { loop } = await setup({
      consentCheck: async info => {
        checks++;
        seen.push({ categories: info.categories, purpose: info.purpose });
        assertModelCallInScope(scope, grant, {
          current: { providerId: 'prov-a', model: 'model-a', baseUrl: 'https://a.example.com/v1' },
          screenshots: info.screenshots,
          screenshotsCurrentlyAllowed: false,
        });
      },
    });
    const end = await loop.run();
    expect(end).toMatchObject({ status: 'done', outcome: 'answered' });
    expect(checks).toBeGreaterThan(0);
    // The check sees the final request's actual categories, not a host flag.
    expect(seen[0].purpose).toBe('turn');
    expect(seen[0].categories).toContain('goal');
    expect(seen[0].categories).toContain('messages');
  });

  it('endpoint changed mid-run: run fails before sending, model never called', async () => {
    const { scope, grant } = createRunScope({
      runId: 'r1',
      task: 't',
      providerId: 'prov-a',
      model: 'model-a',
      baseUrl: 'https://a.example.com/v1',
      local: false,
      screenshotsAllowed: false,
    });
    const { loop, scripted } = await setup({
      consentCheck: async info => {
        assertModelCallInScope(scope, grant, {
          // Configuration now points at endpoint B: refusal, no silent fallback.
          current: { providerId: 'prov-b', model: 'model-a', baseUrl: 'https://b.example.com/v1' },
          screenshots: info.screenshots,
          screenshotsCurrentlyAllowed: false,
        });
      },
    });
    const end = await loop.run();
    expect(end.status).toBe('failed');
    expect(end.reason).toContain('stopped before sending anything');
    expect(scripted.calls).toHaveLength(0);
  });
});

// .30.1 P1-1: Stop must interrupt a standalone /compact instead of
// queueing behind it until the summary has committed.
import { describe, expect, it, vi } from 'vitest';
import type { PanelCommand } from '@src/ui/protocol';

// panel-port imports analytics, which reads chrome.storage at module load.
const area = () => ({
  get: async () => ({}),
  set: async () => undefined,
  remove: async () => undefined,
  onChanged: { addListener: () => undefined },
});
vi.stubGlobal('chrome', {
  storage: { local: area(), session: area(), onChanged: { addListener: () => undefined } },
  runtime: { id: 'test', getURL: (p: string) => p },
});
const { createPanelQueue } = await import('../panel-port');

const tick = () => new Promise<void>(r => setTimeout(r, 0));

describe('panel command queue interrupts', () => {
  it('stop runs while compact is still in flight, and compact sees the abort', async () => {
    const order: string[] = [];
    const controller = new AbortController();
    let releaseCompact!: () => void;
    const compactGate = new Promise<void>(r => (releaseCompact = r));
    const enqueue = createPanelQueue(async (command: PanelCommand) => {
      if (command.type === 'compact') {
        order.push('compact:start');
        await compactGate;
        // runCompaction's commit guard: aborted => writes nothing.
        order.push(controller.signal.aborted ? 'compact:no-commit' : 'compact:committed');
      } else if (command.type === 'stop') {
        order.push('stop');
        controller.abort();
        releaseCompact();
      } else {
        order.push(command.type);
      }
    });
    enqueue({ type: 'compact', conversationId: 'c1' });
    await tick();
    enqueue({ type: 'stop', conversationId: 'c1' });
    await tick();
    await tick();
    expect(order).toEqual(['compact:start', 'stop', 'compact:no-commit']);
  });

  it('stop cancels a queued compact/continue for its conversation, keeps send and other conversations', async () => {
    const ran: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const enqueue = createPanelQueue(async (command: PanelCommand) => {
      ran.push(command.type + ('conversationId' in command ? `:${command.conversationId}` : ''));
      if (command.type === 'subscribe') await gate;
    });
    enqueue({ type: 'subscribe', tabId: 1, conversationId: 'c1' });
    enqueue({ type: 'compact', conversationId: 'c1' });
    enqueue({ type: 'continue', conversationId: 'c1' });
    enqueue({ type: 'compact', conversationId: 'c2' });
    enqueue({
      type: 'send',
      conversationId: 'c1',
      tabId: 1,
      text: 'hi',
      attachments: [],
      context: [],
      mode: 'ask',
      model: { providerId: 'p', model: 'm' },
      reasoning: 'medium',
    } as PanelCommand);
    await tick();
    enqueue({ type: 'stop', conversationId: 'c1' });
    release();
    await tick();
    await tick();
    await tick();
    expect(ran).toEqual(['subscribe:c1', 'stop:c1', 'compact:c2', 'send:c1']);
  });

  it('ordinary commands still run in order; answer jumps the queue', async () => {
    const ran: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const enqueue = createPanelQueue(async (command: PanelCommand) => {
      ran.push(command.type);
      if (command.type === 'compact') await gate;
    });
    enqueue({ type: 'compact', conversationId: 'c1' });
    enqueue({ type: 'rename', conversationId: 'c1', title: 'x' });
    await tick();
    enqueue({ type: 'answer', promptId: 'p1', answer: 'approve' });
    await tick();
    expect(ran).toEqual(['compact', 'answer']);
    release();
    await tick();
    await tick();
    expect(ran).toEqual(['compact', 'answer', 'rename']);
  });
});

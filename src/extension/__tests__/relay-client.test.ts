import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const relaySettings = vi.hoisted(() => ({
  current: {
    enabled: true,
    url: 'http://localhost:8799',
    token: 'ext-token',
    cloudConsentOrigin: '',
    cloudConsentAt: 0,
  },
}));
vi.mock('@src/store/relay', () => ({ readRelaySettings: async () => relaySettings.current }));
vi.mock('@src/store/settings', () => ({
  settingsStorage: { get: async () => null },
  DEFAULT_SETTINGS: { defaultModel: undefined, reasoning: undefined },
}));

import { resetRelaySeenForTests, stopRelayClient, syncRelayClient } from '../relay-client';

type Sink = (ev: Record<string, unknown>) => void;

function fakeRunManager() {
  const sinks = new Map<string, Set<Sink>>();
  const unsubscribes: string[] = [];
  const journal = {
    subscribe(conversationId: string, sink: Sink) {
      if (!sinks.has(conversationId)) sinks.set(conversationId, new Set());
      sinks.get(conversationId)!.add(sink);
      return () => {
        unsubscribes.push(conversationId);
        sinks.get(conversationId)?.delete(sink);
      };
    },
    emit(conversationId: string, ev: Record<string, unknown>) {
      for (const sink of [...(sinks.get(conversationId) ?? [])]) sink({ ...ev, conversationId });
    },
    count(conversationId: string) {
      return sinks.get(conversationId)?.size ?? 0;
    },
  };
  const handle = vi.fn(async (connection: { sink: Sink; conversationId: string | null }, command: { type: string }) => {
    if (command.type === 'send' && !connection.conversationId) {
      connection.conversationId = 'conv-1';
      connection.sink({ type: 'bound', conversationId: 'conv-1' });
    } else if (command.type === 'send' && connection.conversationId) {
      // Real #send lands the user message on the journal before launch.
      journal.emit(connection.conversationId, { type: 'message_end', entry: { kind: 'user', text: 'hi' } });
    }
  });
  return { journal, handle, unsubscribes };
}

const posted: Record<string, unknown>[] = [];
let pollCommands: unknown[] = [];
let pollWaiter: ((commands: unknown[]) => void) | null = null;
const pushPoll = (commands: unknown[]) => {
  if (pollWaiter) {
    const w = pollWaiter;
    pollWaiter = null;
    w(commands);
  } else pollCommands = commands;
};

beforeEach(() => {
  resetRelaySeenForTests();
  posted.length = 0;
  pollCommands = [{ type: 'chat', id: 'c1', text: 'hi', at: 1 }];
  pollWaiter = null;
  relaySettings.current = {
    enabled: true,
    url: 'http://localhost:8799',
    token: 'ext-token',
    cloudConsentOrigin: '',
    cloudConsentAt: 0,
  };
  vi.stubGlobal('chrome', { tabs: { query: async () => [{ id: 7 }] } });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { body?: string }) => {
      if (String(url).endsWith('/api/ext/poll')) {
        // Long-poll: hang until the test pushes the next batch.
        const commands = pollCommands.length
          ? pollCommands.splice(0)
          : await new Promise<unknown[]>(r => (pollWaiter = r));
        return {
          ok: true,
          status: 200,
          body: null,
          text: async () => JSON.stringify({ commands }),
          json: async () => ({ commands }),
        };
      }
      if (String(url).endsWith('/api/ext/event')) posted.push(JSON.parse(init?.body ?? '{}'));
      return { ok: true, status: 200, body: null, text: async () => '{}', json: async () => ({}) };
    }),
  );
});
afterEach(() => {
  stopRelayClient();
  vi.unstubAllGlobals();
});

const tick = () => new Promise(r => setTimeout(r, 10));

describe('relay client journal lifecycle', () => {
  it('subscribes once, forwards result+done, then unsubscribes and clears active', async () => {
    const rm = fakeRunManager();
    syncRelayClient(rm as never);
    await tick();
    expect(rm.journal.count('conv-1')).toBe(1);
    rm.journal.emit('conv-1', { type: 'message_end', entry: { kind: 'assistant', text: 'done thing' } });
    rm.journal.emit('conv-1', { type: 'agent_end', runId: 'r1' });
    await tick();
    expect(posted.filter(p => p.type === 'result')).toHaveLength(1);
    expect(posted.some(p => p.type === 'status' && p.status === 'done')).toBe(true);
    // Unsubscribed: later panel activity in the same conversation is not forwarded.
    expect(rm.journal.count('conv-1')).toBe(0);
    expect(rm.unsubscribes).toContain('conv-1');
    const before = posted.length;
    rm.journal.emit('conv-1', { type: 'message_end', entry: { kind: 'assistant', text: 'panel-only secret' } });
    await tick();
    expect(posted.length).toBe(before);
    expect(JSON.stringify(posted)).not.toContain('panel-only secret');
  });

  it('re-sync (disable) unsubscribes and stops forwarding to the old relay', async () => {
    const rm = fakeRunManager();
    syncRelayClient(rm as never);
    await tick();
    expect(rm.journal.count('conv-1')).toBe(1);
    relaySettings.current = { ...relaySettings.current, enabled: false };
    syncRelayClient(rm as never);
    await tick();
    expect(rm.journal.count('conv-1')).toBe(0);
    const before = posted.length;
    rm.journal.emit('conv-1', { type: 'message_end', entry: { kind: 'assistant', text: 'after disable' } });
    await tick();
    expect(posted.length).toBe(before);
  });

  it('dispatch throws after bound: finally unsubscribes, error posted, nothing forwarded after', async () => {
    const rm = fakeRunManager();
    rm.handle.mockImplementationOnce(async (connection: { sink: Sink; conversationId: string | null }) => {
      connection.conversationId = 'conv-1';
      connection.sink({ type: 'bound', conversationId: 'conv-1' });
      throw new Error('launch exploded');
    });
    syncRelayClient(rm as never);
    await tick();
    expect(posted.some(p => p.type === 'error' && String(p.detail).includes('failed to start'))).toBe(true);
    expect(rm.journal.count('conv-1')).toBe(0);
    expect(rm.unsubscribes).toContain('conv-1');
    const before = posted.length;
    rm.journal.emit('conv-1', { type: 'message_end', entry: { kind: 'assistant', text: 'after throw' } });
    await tick();
    expect(posted.length).toBe(before);
    // Poll loop survived the failed dispatch: a fresh command still runs
    // (follow-up in the known conversation, subscribed up front).
    pushPoll([{ type: 'chat', id: 'c2', text: 'again', at: 3 }]);
    await tick();
    expect(rm.journal.count('conv-1')).toBe(1);
    rm.journal.emit('conv-1', { type: 'agent_end', runId: 'r2' });
    await tick();
    expect(rm.journal.count('conv-1')).toBe(0);
  });

  it('dispatch returns without starting (no bound/message/queue): cleared with honest error', async () => {
    const rm = fakeRunManager();
    rm.handle.mockImplementationOnce(async () => undefined);
    syncRelayClient(rm as never);
    await tick();
    expect(posted.some(p => p.type === 'error' && String(p.detail).includes('did not start'))).toBe(true);
    expect(rm.journal.count('conv-1')).toBe(0);
    // Active command cleared: the next command dispatches normally.
    pushPoll([{ type: 'chat', id: 'c2', text: 'again', at: 3 }]);
    await tick();
    expect(rm.journal.count('conv-1')).toBe(1);
  });

  it('stop throws: finally still unsubscribes and posts an honest error', async () => {
    const rm = fakeRunManager();
    syncRelayClient(rm as never);
    await tick();
    expect(rm.journal.count('conv-1')).toBe(1);
    rm.handle.mockImplementationOnce(async () => {
      throw new Error('stop exploded');
    });
    pushPoll([{ type: 'stop', id: 's1', at: 2 }]);
    await tick();
    expect(posted.some(p => p.type === 'error' && String(p.detail).includes('failed to stop'))).toBe(true);
    expect(posted.some(p => p.type === 'status' && p.status === 'stopped')).toBe(false);
    expect(rm.journal.count('conv-1')).toBe(0);
    const before = posted.length;
    rm.journal.emit('conv-1', { type: 'message_end', entry: { kind: 'assistant', text: 'after failed stop' } });
    await tick();
    expect(posted.length).toBe(before);
  });

  it('stop command unsubscribes and clears the active command', async () => {
    const rm = fakeRunManager();
    syncRelayClient(rm as never);
    await tick();
    expect(rm.journal.count('conv-1')).toBe(1);
    pushPoll([{ type: 'stop', id: 's1', at: 2 }]);
    await tick();
    expect(rm.handle.mock.calls.some(([, c]) => (c as { type: string }).type === 'stop')).toBe(true);
    expect(posted.some(p => p.type === 'status' && p.status === 'stopped')).toBe(true);
    expect(rm.journal.count('conv-1')).toBe(0);
    const before = posted.length;
    rm.journal.emit('conv-1', { type: 'message_end', entry: { kind: 'assistant', text: 'after stop' } });
    await tick();
    expect(posted.length).toBe(before);
  });
});

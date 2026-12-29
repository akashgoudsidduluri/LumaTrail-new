// Bounded capture (.30.5 P1-04): a huge page goes straight to a bounded
// partial capture with explicit coverage, one slow role cannot sink it,
// and the node cap stops further role queries.
import { describe, expect, it } from 'vitest';
import type { CdpPort, FrameRecord, TopologyPort } from '../ports';
import type { AXNode } from '../perception/ax';
import { captureTier1, partialDetail, PARTIAL_NODE_CAP } from '../perception/capture';
import { classifyOutcome } from '../tools/act';

const frame: FrameRecord = {
  frameId: 'main',
  parentFrameId: undefined,
  sessionId: undefined,
  loaderId: 'loader',
  url: 'http://localhost/large',
  depth: 0,
  adFrame: false,
};
const topology: TopologyPort = {
  mainFrameId: () => 'main',
  frames: async () => [frame],
  onFrameEvent: () => () => undefined,
};

function axNode(backend: number, role: string, name: string): AXNode {
  return {
    nodeId: `n${backend}`,
    ignored: false,
    role: { type: 'role', value: role },
    name: { type: 'computedString', value: name },
    backendDOMNodeId: backend,
  };
}

function mockCdp(handlers: Record<string, (params?: object) => unknown>, calls: string[] = []): CdpPort {
  return {
    tabId: 1,
    on: () => () => undefined,
    send: async <T>(_session: unknown, method: string, params?: object): Promise<T> => {
      calls.push(method);
      const handler = handlers[method];
      if (!handler) throw new Error(`unexpected ${method}`);
      return handler(params) as T;
    },
  } as CdpPort;
}

const base = (nodeCount: number) => ({
  'DOM.enable': () => ({}),
  'Accessibility.enable': () => ({}),
  'Page.getLayoutMetrics': () => ({
    cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 800 },
    cssContentSize: { width: 1280, height: 42_000 },
    contentSize: { width: 1280, height: 42_000 },
  }),
  'Runtime.evaluate': () => ({ result: { value: nodeCount } }),
  'DOM.getDocument': () => ({ root: { backendNodeId: 1 } }),
  'Accessibility.getPartialAXTree': () => ({ nodes: [axNode(1, 'RootWebArea', 'Large table')] }),
});

describe('bounded partial capture', () => {
  it('huge DOM: partial capture, a timed-out role is named missed, capture still succeeds', async () => {
    const cdp = mockCdp({
      ...base(26_000),
      'Accessibility.queryAXTree': (params?: object) => {
        const role = (params as { role: string }).role;
        if (role === 'button') throw new Error('Accessibility.queryAXTree: no answer within 2500 ms');
        if (role === 'link') return { nodes: [axNode(10, 'link', 'INV-1000'), axNode(11, 'link', 'INV-1001')] };
        return { nodes: [] };
      },
    });
    const capture = await captureTier1(1, cdp, topology, { enabledSessions: new Set() });
    const main = capture.frames[0];
    expect(main.status).toBe('captured');
    expect(main.nodes).toHaveLength(3); // synthesized root + 2 links
    expect(main.partial).toContain('26,000 DOM nodes');
    expect(main.partial).toContain('2 captured');
    expect(main.partial).toContain('roles not captured: button');
    expect(main.partial).toContain('partial coverage');
    expect(main.partial).toContain('scroll and snapshot again');
    expect(capture.layout).toBeUndefined();
    expect(capture.layoutError).toContain('partial coverage');
  });

  it('node cap stops further role queries', async () => {
    const roles: string[] = [];
    const cdp = mockCdp({
      ...base(26_000),
      'Accessibility.queryAXTree': (params?: object) => {
        const role = (params as { role: string }).role;
        roles.push(role);
        return { nodes: Array.from({ length: PARTIAL_NODE_CAP + 500 }, (_, i) => axNode(100 + i, role, `x${i}`)) };
      },
    });
    const capture = await captureTier1(1, cdp, topology, { enabledSessions: new Set() });
    expect(roles).toEqual(['link']);
    expect(capture.frames[0].nodes).toHaveLength(PARTIAL_NODE_CAP + 1);
    expect(capture.frames[0].partial).toContain(`${PARTIAL_NODE_CAP}-node cap`);
  });

  it('small DOM: full AX tree path, no partial marking', async () => {
    const calls: string[] = [];
    const cdp = mockCdp(
      {
        ...base(120),
        'Accessibility.getFullAXTree': () => ({ nodes: [axNode(1, 'RootWebArea', 'Small')] }),
        'DOMSnapshot.captureSnapshot': () => ({ documents: [], strings: [] }),
      },
      calls,
    );
    const capture = await captureTier1(1, cdp, topology, { enabledSessions: new Set() });
    expect(capture.frames[0].status).toBe('captured');
    expect(capture.frames[0].partial).toBeUndefined();
    expect(calls).toContain('Accessibility.getFullAXTree');
    expect(calls).not.toContain('Accessibility.queryAXTree');
  });

  it('partialDetail states captured count, latency, missed roles and continuation', () => {
    const detail = partialDetail(
      { nodes: [], captured: 4000, missedRoles: ['heading'], capped: true, ms: 812 },
      'page too large',
    );
    expect(detail).toContain('4000 captured in 812 ms');
    expect(detail).toContain('roles not captured: heading');
    expect(detail).toContain('find/scope');
  });
});

describe('outcome classification', () => {
  it('distinguishes no-dispatch, dispatched-unconfirmed and confirmed', () => {
    expect(classifyOutcome(false, undefined)).toBe('no-dispatch');
    expect(classifyOutcome(true, undefined)).toBe('dispatched-unconfirmed');
    expect(classifyOutcome('unknown', { status: 'unmet' })).toBe('dispatched-unconfirmed');
    expect(classifyOutcome(true, { status: 'met' })).toBe('confirmed');
    // Already in the desired state: confirmed with nothing dispatched.
    expect(classifyOutcome(false, { status: 'met' })).toBe('confirmed');
  });
});

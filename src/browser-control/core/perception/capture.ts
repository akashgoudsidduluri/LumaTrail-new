// Perception tier 1 capture: Accessibility.getFullAXTree per frame, on the frame's session.
// Observation is read-only: nothing here changes the page.
import type { CdpPort, FrameRecord, SessionId, TopologyPort } from '../ports';
import type { AXNode } from './ax';
import { LAYOUT_STYLES } from './layout';
import type { RawSnapshot } from './layout';
import { roleOf, valueOf } from './ax';

/** Limits: 20 frames, depth 5, minimum 10×10 px, ad frames skipped; 10 s per capture command. */
export const FRAME_LIMITS = { maxFrames: 20, maxDepth: 5, minSize: 10 };
export const CAPTURE_COMMAND_TIMEOUT_MS = 10_000;
const MAX_FIELD_LOOKUPS = 300;

/** DOM facts about a text field, read to decide masking (input type, autocomplete, name). */
export interface FieldFacts {
  tag: string;
  type?: string;
  autocomplete?: string;
  name?: string;
  id?: string;
}

export interface FrameCapture extends FrameRecord {
  /** The owner iframe element in the parent frame's document; null for the main frame. */
  ownerBackendNodeId: number | null;
  status: 'captured' | 'skipped' | 'failed';
  reason?: string;
  /** Bounded partial capture (.30.4 P1-06): interactive roles only. */
  partial?: string;
  nodes: AXNode[];
  /** Keyed by backend node ID. */
  fields: Record<string, FieldFacts>;
}

export interface Viewport {
  scrollX: number;
  scrollY: number;
  width: number;
  height: number;
  contentWidth: number;
  contentHeight: number;
  /**
   * Device pixels per CSS pixel. The layout snapshot's bounds and scroll offsets are in device pixels; everything
   * else here is in CSS pixels. Absent in captures recorded before it was read: 1.
   */
  scale?: number;
}

/**
 * Device pixels per CSS pixel, from the two content sizes of `Page.getLayoutMetrics` (the deprecated one is in device
 * pixels). The longer side gives the better ratio.
 */
export function deviceScale(metrics: {
  contentSize?: { width: number; height: number };
  cssContentSize: { width: number; height: number };
}): number {
  const device = metrics.contentSize;
  const css = metrics.cssContentSize;
  if (!device) return 1;
  const ratio = css.height >= css.width ? device.height / css.height : device.width / css.width;
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

export interface Capture {
  tabId: number;
  url: string;
  title: string;
  frames: FrameCapture[];
  viewport: Viewport | null;
  /** Tier 2: the raw layout snapshot of each session (key: session ID, '' for the root), when it was captured. */
  layout?: Record<string, RawSnapshot>;
  /** Why tier 2 is missing, when it is. */
  layoutError?: string;
  ms: number;
}

/** Domains the layer enables once per session and never disables. */
export async function enableDomains(cdp: CdpPort, sessionId: SessionId, enabled: Set<string>): Promise<void> {
  const key = sessionId ?? '';
  if (enabled.has(key)) return;
  await Promise.all([cdp.send(sessionId, 'DOM.enable'), cdp.send(sessionId, 'Accessibility.enable')]);
  enabled.add(key);
}

const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

function attributes(list: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; list && i + 1 < list.length; i += 2) out[list[i].toLowerCase()] = list[i + 1];
  return out;
}

async function fieldFacts(cdp: CdpPort, sessionId: SessionId, nodes: AXNode[]): Promise<Record<string, FieldFacts>> {
  const targets = nodes
    // A listbox has no value, but its attributes decide whether its options are masked (outline.ts).
    .filter(
      n => !n.ignored && n.backendDOMNodeId && ((FIELD_ROLES.has(roleOf(n)) && valueOf(n)) || roleOf(n) === 'listbox'),
    )
    .slice(0, MAX_FIELD_LOOKUPS);
  const out: Record<string, FieldFacts> = {};
  // Bounded concurrency: 300 parallel describeNode calls starve the
  // capture commands beside them under load.
  for (let i = 0; i < targets.length; i += 50)
    await Promise.all(
      targets.slice(i, i + 50).map(async n => {
        try {
          const { node } = await cdp.send<{ node: { nodeName: string; attributes?: string[] } }>(
            sessionId,
            'DOM.describeNode',
            { backendNodeId: n.backendDOMNodeId },
          );
          const a = attributes(node.attributes);
          out[String(n.backendDOMNodeId)] = {
            tag: node.nodeName.toLowerCase(),
            type: a.type?.toLowerCase(),
            autocomplete: a.autocomplete?.toLowerCase(),
            name: a.name,
            id: a.id,
          };
        } catch {
          // Unknown facts: the layout snapshot's attributes are used, or the value is masked (outline.ts).
        }
      }),
    );
  return out;
}

async function viewportOf(cdp: CdpPort): Promise<Viewport | null> {
  try {
    const m = await cdp.send<{
      cssLayoutViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
      cssContentSize: { width: number; height: number };
      contentSize?: { width: number; height: number };
    }>(undefined, 'Page.getLayoutMetrics');
    return {
      scrollX: m.cssLayoutViewport.pageX,
      scrollY: m.cssLayoutViewport.pageY,
      width: m.cssLayoutViewport.clientWidth,
      height: m.cssLayoutViewport.clientHeight,
      contentWidth: m.cssContentSize.width,
      contentHeight: m.cssContentSize.height,
      scale: deviceScale(m),
    };
  } catch {
    return null;
  }
}

/** Decides which frames are captured, before any AX call. */
async function planFrames(cdp: CdpPort, frames: FrameRecord[]): Promise<FrameCapture[]> {
  const byId = new Map(frames.map(f => [f.frameId, f]));
  const planned = new Map<string, FrameCapture>();
  let captured = 0;
  for (const frame of frames) {
    const base: FrameCapture = { ...frame, ownerBackendNodeId: null, status: 'captured', nodes: [], fields: {} };
    planned.set(frame.frameId, base);
    if (!frame.parentFrameId) {
      captured++;
      continue;
    }
    const parent = planned.get(frame.parentFrameId);
    const parentRecord = byId.get(frame.parentFrameId);
    const skip = (reason: string) => Object.assign(base, { status: 'skipped', reason });
    if (!parent || !parentRecord) {
      skip('its parent frame is unknown');
      continue;
    }
    try {
      const { backendNodeId } = await cdp.send<{ backendNodeId: number }>(parentRecord.sessionId, 'DOM.getFrameOwner', {
        frameId: frame.frameId,
      });
      base.ownerBackendNodeId = backendNodeId;
    } catch {
      // The owner is not in the parent's DOM any more; the frame is going away.
    }
    if (parent.status !== 'captured') {
      skip('inside a frame that was not captured');
      continue;
    }
    if (frame.adFrame) {
      skip('ad frame (skipped by policy)');
      continue;
    }
    if (frame.depth > FRAME_LIMITS.maxDepth) {
      skip(`nested deeper than ${FRAME_LIMITS.maxDepth}`);
      continue;
    }
    if (base.ownerBackendNodeId === null) {
      skip('its iframe element is gone');
      continue;
    }
    try {
      const { model } = await cdp.send<{ model: { width: number; height: number } }>(
        parentRecord.sessionId,
        'DOM.getBoxModel',
        { backendNodeId: base.ownerBackendNodeId },
      );
      if (model.width < FRAME_LIMITS.minSize || model.height < FRAME_LIMITS.minSize) {
        skip(`smaller than ${FRAME_LIMITS.minSize}×${FRAME_LIMITS.minSize} px`);
        continue;
      }
    } catch {
      skip('not rendered');
      continue;
    }
    if (captured >= FRAME_LIMITS.maxFrames) {
      skip(`more than ${FRAME_LIMITS.maxFrames} frames`);
      continue;
    }
    captured++;
  }
  return [...planned.values()];
}

export interface CaptureState {
  /** Sessions whose domains are enabled; kept per attachment. */
  enabledSessions: Set<string>;
  /** Test hook: make the layout snapshot fail, to check the tier 1 fallback (fixture set D). */
  failLayout?: boolean;
}

/** Tier 2: DOMSnapshot.captureSnapshot per session that has a captured frame. */
async function captureLayout(
  cdp: CdpPort,
  frames: FrameCapture[],
  state: CaptureState,
): Promise<{ layout?: Record<string, RawSnapshot>; error?: string }> {
  if (state.failLayout) return { error: 'the layout snapshot failed (test hook)' };
  const sessions = [...new Set(frames.filter(f => f.status === 'captured').map(f => f.sessionId))];
  try {
    const entries = await Promise.all(
      sessions.map(async sessionId => {
        const snapshot = await cdp.send<RawSnapshot>(
          sessionId,
          'DOMSnapshot.captureSnapshot',
          { computedStyles: [...LAYOUT_STYLES], includeDOMRects: true, includePaintOrder: false },
          CAPTURE_COMMAND_TIMEOUT_MS,
        );
        return [sessionId ?? '', snapshot] as const;
      }),
    );
    return { layout: Object.fromEntries(entries) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Interactive roles kept by a bounded partial capture. */
// Primary roles first, then a retry of any that timed out, then the
// secondary roles only with time to spare (.30.5): on a huge page each
// role query scans the whole AX tree, and eleven mostly-empty queries
// must not eat the budget a timed-out link/button retry needs.
const PARTIAL_PRIMARY_ROLES = ['link', 'button', 'textbox', 'checkbox', 'heading'];
const PARTIAL_SECONDARY_ROLES = ['searchbox', 'combobox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem'];
export const PARTIAL_NODE_CAP = 4_000;
/** Total wall-clock budget for one bounded partial capture, all roles together (.30.5). */
export const PARTIAL_BUDGET_MS = 7_000;
/** No single role query may take more than this slice of the partial budget. */
const PARTIAL_ROLE_TIMEOUT_MS = 3_000;
/** Roles worth one retry after a timeout: the first query pays for Chrome building the AX tree, later ones reuse it. */
const PARTIAL_SECONDARY_TIMEOUT_MS = 800;
/**
 * DOM node count past which a full AX tree + layout snapshot is the
 * expensive path (.30.5 P1-04): measured cheaply first, then bounded
 * partial capture instead of a 10 s full-tree timeout followed by a
 * starved fallback. Height alone is a poor proxy (a tall article is
 * cheap; a 2,000-row table is not), so node count decides when known.
 */
export const HUGE_NODE_COUNT = 8_000;

export interface PartialResult {
  nodes: AXNode[];
  captured: number;
  missedRoles: string[];
  capped: boolean;
  ms: number;
}

/** Coverage wording for a bounded partial capture: what was got, what was not, and the continuation. */
export function partialDetail(result: PartialResult, why: string): string {
  const parts = [
    `${why} — interactive elements only (${result.captured} captured in ${result.ms} ms`,
    result.capped ? `, stopped at the ${PARTIAL_NODE_CAP}-node cap` : '',
    result.missedRoles.length ? `; roles not captured: ${result.missedRoles.join(', ')}` : '',
    '), partial coverage; scroll and snapshot again for other regions, or use find/scope',
  ];
  return parts.join('');
}

/**
 * Element count of the CURRENT main document; null when the browser
 * does not answer. Performance.getMetrics' Nodes is renderer-wide and
 * keeps counting a previous huge document after navigation, which
 * forced small pages into partial capture in full-suite runs
 * (.30.5 P1-04) — so count this document directly, read-only.
 */
async function domNodeCount(cdp: CdpPort, sessionId: string | undefined): Promise<number | null> {
  try {
    const { result } = await cdp.send<{ result: { value?: unknown } }>(
      sessionId,
      'Runtime.evaluate',
      { expression: "document.getElementsByTagName('*').length", returnByValue: true },
      1_000,
    );
    const nodes = result?.value;
    return typeof nodes === 'number' && Number.isFinite(nodes) ? nodes : null;
  } catch {
    return null;
  }
}

/**
 * Bounded observation (.30.4 P1-06): on a huge page (or when the full
 * AX tree times out) capture only interactive-role nodes via
 * Accessibility.queryAXTree under the document root, stitched under a
 * synthesized root. Coverage is partial and says so; refs, budget cut
 * and find keep working on what was captured. Never a silent timeout.
 */
async function capturePartial(
  cdp: CdpPort,
  frame: FrameCapture,
  deadline = Date.now() + PARTIAL_BUDGET_MS,
): Promise<PartialResult> {
  const start = performance.now();
  const remaining = () => deadline - Date.now();
  const budget = () => Math.max(1, Math.min(PARTIAL_ROLE_TIMEOUT_MS, remaining()));
  const { root } = await cdp.send<{ root: { backendNodeId: number } }>(
    frame.sessionId,
    'DOM.getDocument',
    { depth: 0 },
    budget(),
  );
  const byBackend = new Map<number, AXNode>();
  const missedRoles: string[] = [];
  const timedOutRoles: string[] = [];
  let capped = false;
  const queryRole = async (role: string, sliceMs = PARTIAL_ROLE_TIMEOUT_MS): Promise<boolean> => {
    try {
      const { nodes } = await cdp.send<{ nodes: AXNode[] }>(
        frame.sessionId,
        'Accessibility.queryAXTree',
        { backendNodeId: root.backendNodeId, role },
        Math.max(1, Math.min(sliceMs, remaining())),
      );
      for (const node of nodes) {
        if (node.ignored || !node.backendDOMNodeId) continue;
        if (!byBackend.has(node.backendDOMNodeId)) byBackend.set(node.backendDOMNodeId, node);
        if (byBackend.size >= PARTIAL_NODE_CAP) {
          capped = true;
          break;
        }
      }
      return true;
    } catch {
      return false;
    }
  };
  // Bounded per role and in total (.30.5 P1-04): one slow role query
  // (a table's 2,000 links under load) must not sink the whole capture
  // or starve the roles after it. A timed-out role is named as missed
  // and what was captured still returns as explicit partial coverage.
  for (const role of PARTIAL_PRIMARY_ROLES) {
    if (byBackend.size >= PARTIAL_NODE_CAP) {
      capped = true;
      missedRoles.push(role);
      continue;
    }
    if (remaining() < 150) {
      missedRoles.push(role);
      continue;
    }
    if (!(await queryRole(role))) timedOutRoles.push(role);
  }
  // One retry for timed-out primary roles (.30.5): the first query pays
  // for building Chrome's AX tree and can time out under load while
  // later queries answer from the built tree; by retry time the tree
  // exists. Still inside the same total budget.
  for (const role of timedOutRoles) {
    if (capped || byBackend.size >= PARTIAL_NODE_CAP || remaining() < 300) {
      missedRoles.push(role);
      continue;
    }
    if (!(await queryRole(role))) missedRoles.push(role);
  }
  for (const role of PARTIAL_SECONDARY_ROLES) {
    if (byBackend.size >= PARTIAL_NODE_CAP) {
      capped = true;
      missedRoles.push(role);
      continue;
    }
    if (remaining() < 1_200) {
      missedRoles.push(role);
      continue;
    }
    if (!(await queryRole(role, PARTIAL_SECONDARY_TIMEOUT_MS))) missedRoles.push(role);
  }
  if (!byBackend.size)
    throw new Error(
      `bounded capture got no interactive elements (roles not captured: ${missedRoles.join(', ') || 'none'})`,
    );
  const children = [...byBackend.values()]
    .sort((a, b) => (a.backendDOMNodeId ?? 0) - (b.backendDOMNodeId ?? 0))
    .map(node => ({ ...node, parentId: 'partial-root', childIds: [] as string[] }));
  let title = '';
  if (remaining() > 100) {
    try {
      const { nodes } = await cdp.send<{ nodes: AXNode[] }>(
        frame.sessionId,
        'Accessibility.getPartialAXTree',
        { backendNodeId: root.backendNodeId, fetchRelatives: false },
        Math.min(500, budget()),
      );
      const rootNode = nodes.find(n => roleOf(n) === 'RootWebArea') ?? nodes[0];
      if (typeof rootNode?.name?.value === 'string') title = rootNode.name.value;
    } catch {
      // Title is cosmetic here; the partial outline stands without it.
    }
  }
  return {
    nodes: [
      {
        nodeId: 'partial-root',
        ignored: false,
        role: { type: 'role', value: 'RootWebArea' },
        name: { type: 'computedString', value: title },
        childIds: children.map(c => c.nodeId),
        backendDOMNodeId: root.backendNodeId,
        frameId: frame.frameId,
      },
      ...children,
    ],
    captured: children.length,
    missedRoles,
    capped,
    ms: Math.round(performance.now() - start),
  };
}

export async function captureTier1(
  tabId: number,
  cdp: CdpPort,
  topology: TopologyPort,
  state: CaptureState,
): Promise<Capture> {
  const start = performance.now();
  const frames = await topology.frames();
  await Promise.all([...new Set(frames.map(f => f.sessionId))].map(s => enableDomains(cdp, s, state.enabledSessions)));
  const planned = await planFrames(cdp, frames);
  // Bounded capture (.30.3 P1-07): on a huge page the layout snapshot
  // is the expensive half and times out under load (A4). Measure first
  // (cheap), skip layout past the bound, and say coverage is partial —
  // the accessibility outline is still budget-cut with its cut notice.
  const [earlyViewport, nodeCount] = await Promise.all([viewportOf(cdp), domNodeCount(cdp, planned[0]?.sessionId)]);
  const hugeBySize =
    earlyViewport !== null &&
    (earlyViewport.contentHeight > 50_000 || earlyViewport.contentWidth * earlyViewport.contentHeight > 200_000_000);
  const huge = hugeBySize || (nodeCount !== null && nodeCount > HUGE_NODE_COUNT);
  const hugeWhy =
    nodeCount !== null && nodeCount > HUGE_NODE_COUNT
      ? `page has about ${nodeCount.toLocaleString('en')} DOM nodes, too many for a full accessibility tree`
      : 'page too large for a full accessibility tree';
  const layoutPromise = huge
    ? Promise.resolve<{ layout?: Record<string, RawSnapshot>; error?: string }>({
        error: `${hugeWhy} — layout snapshot skipped, partial coverage`,
      })
    : captureLayout(cdp, planned, state);
  await Promise.all(
    planned
      .filter(f => f.status === 'captured')
      .map(async frame => {
        const isMain = frame === planned[0];
        try {
          if (huge && isMain) {
            const partial = await capturePartial(cdp, frame);
            frame.nodes = partial.nodes;
            frame.partial = partialDetail(partial, hugeWhy);
          } else {
            const { nodes } = await cdp.send<{ nodes: AXNode[] }>(
              frame.sessionId,
              'Accessibility.getFullAXTree',
              { frameId: frame.frameId },
              CAPTURE_COMMAND_TIMEOUT_MS,
            );
            frame.nodes = nodes;
          }
          frame.fields = await fieldFacts(cdp, frame.sessionId, frame.nodes);
        } catch (error) {
          // Full-tree timeout/failure: bounded partial fallback before
          // declaring the frame failed (.30.4 P1-06).
          try {
            // The fallback gets its own bounded budget (.30.5): the old
            // shared 12 s ceiling left ~1.2 s after a 10 s full-tree
            // timeout, so the first role query timed out and the whole
            // snapshot failed. Partial capture is itself bounded and
            // returns what it got, so this cannot run away.
            const partial = await capturePartial(cdp, frame);
            frame.nodes = partial.nodes;
            frame.partial = partialDetail(
              partial,
              `full accessibility tree failed (${error instanceof Error ? error.message : String(error)})`,
            );
            frame.fields = await fieldFacts(cdp, frame.sessionId, frame.nodes);
          } catch {
            frame.status = 'failed';
            frame.reason = error instanceof Error ? error.message : String(error);
          }
        }
      }),
  );
  const viewport = earlyViewport ?? (await viewportOf(cdp));
  const layout = await layoutPromise;
  const main = planned[0];
  const root = main?.nodes.find(n => roleOf(n) === 'RootWebArea');
  return {
    tabId,
    url: main?.url ?? '',
    title: typeof root?.name?.value === 'string' ? root.name.value : '',
    frames: planned,
    viewport,
    layout: layout.layout,
    layoutError: layout.error,
    ms: Math.round(performance.now() - start),
  };
}

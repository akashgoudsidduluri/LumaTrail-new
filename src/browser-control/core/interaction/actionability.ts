// Actionability: Playwright's checks, done with CDP, with the hit test repeated up the frame chain.
// Every retry happens here, before anything is dispatched.
import { LayerError } from '../../protocol/errors';
import type { ProbeState, HitVerdict, ObscurerFacts } from '../../probe';
import type { ToolContext } from '../controller';
import { checkCancelled } from '../controller';
import type { FrameRecord } from '../ports';
import { NodeArg } from '../probe-client';
import type { ChainStep, Point, Quad } from '../geometry';
import { chainToTop, nodeAtViewportPoint, quadArea, quadCenter, sessionRoot } from '../geometry';
import type { AXNode } from '../perception/ax';
import { cleanText } from '../perception/ax';
import { assertAsShown } from './resolve';
import type { ResolvedTarget } from './resolve';
import { quote } from '../text';

/** The budget: 5 s; re-check at 0, 20, 100, 100, 500 ms, then every 500 ms. */
export const ACTIONABILITY_BUDGET_MS = 5_000;
const SCHEDULE = [0, 20, 100, 100, 500];
// Three samples over ~65 ms (.30.5 P1-05): two samples 50 ms apart can
// coincide on a wrapping/oscillating element and read as stable, while
// a longer window loses races against timer re-renders (400 ms cart row).
const STABLE_GAPS_MS = [30, 35];
const STABLE_TOLERANCE_PX = 2;

export interface Needs {
  /** Pointer actions need the hit test; text actions need an editable target. */
  pointer: boolean;
  editable?: boolean;
  budgetMs?: number;
  /**
   * For hover and scroll: a control inside the target may be at the point. The pointer only moves or turns the
   * wheel there, which activates nothing, so the rule against nested controls (made for clicks) does not apply.
   */
  overControls?: boolean;
}

export interface Actionable {
  /** Top-level viewport point: what is checked at every level is what is clicked. */
  point: Point;
  /** The same point in the target's session root viewport. */
  localPoint: Point;
  chain: ChainStep[];
  quad: Quad;
  state: ProbeState;
  /** Obscured recovery that ran before dispatch (centring / safe dismiss), naming the obscurer. */
  recovery?: string;
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const TERMINAL = new Set(['NODE_DETACHED', 'TARGET_CHANGED', 'NOT_INTERACTABLE', 'FRAME_DETACHED', 'STALE_DOCUMENT']);

export async function waitForActionable(ctx: ToolContext, target: ResolvedTarget, needs: Needs): Promise<Actionable> {
  const budget = needs.budgetMs ?? ACTIONABILITY_BUDGET_MS;
  const start = performance.now();
  let attempt = 0;
  // Obscured recovery, each stage once, all before dispatch: centre the target (sticky/fixed bars stop covering
  // it), then dismiss a non-modal overlay through its own safe close control. Modal and consent layers are never
  // bypassed or dismissed: they stay OBSCURED for the user/model to deal with explicitly.
  let centred = false;
  let dismissed = false;
  let flyoutTried = false;
  const recovery: string[] = [];
  for (;;) {
    checkCancelled(ctx);
    try {
      const actionable = await checkOnce(ctx, target, needs);
      return recovery.length ? { ...actionable, recovery: recovery.join('; ') } : actionable;
    } catch (error) {
      if (!(error instanceof LayerError) || TERMINAL.has(error.code) || nestedHit(error)) throw error;
      if (needs.pointer && error.code === 'OBSCURED' && obscuredKind(error) === 'other') {
        const facts = obscurerFactsOf(error);
        if (!facts || (facts.kind !== 'modal' && !facts.consent)) {
          if (!centred) {
            centred = true;
            await centreTarget(ctx, target).catch(() => undefined);
            recovery.push(`centred target clear of ${coveringOf(error)}`);
            continue;
          }
          if (!dismissed) {
            dismissed = true;
            const note = await dismissObscurer(ctx, target, error).catch(() => null);
            if (note) {
              recovery.push(note);
              continue;
            }
          }
          if (!flyoutTried && facts?.kind === 'fixed') {
            // Leftover cart flyout: hover out to a neutral corner, then click a hit-verified neutral point
            // (body/html/generic only, never a control). Modal/consent never reach here.
            flyoutTried = true;
            const note = await dismissFlyout(ctx, target, error).catch(() => null);
            if (note) {
              recovery.push(note);
              continue;
            }
          }
        }
      }
      const wait = SCHEDULE[Math.min(attempt + 1, SCHEDULE.length - 1)];
      if (performance.now() - start + wait > budget) throw error;
      attempt++;
      await sleep(wait);
    }
  }
}

function obscuredKind(error: LayerError): string | undefined {
  return (error.details as { kind?: string } | undefined)?.kind;
}
function obscurerFactsOf(error: LayerError): ObscurerFacts | undefined {
  return (error.details as { obscurer?: ObscurerFacts } | undefined)?.obscurer;
}
function coveringOf(error: LayerError): string {
  return (error.details as { covering?: string } | undefined)?.covering ?? 'the covering element';
}

async function centreTarget(ctx: ToolContext, target: ResolvedTarget): Promise<void> {
  const probe = ctx.tab().probe!;
  await probe.call(target.frame, target.objectId, 'scrollCenter');
  await sleep(150);
}

/**
 * Dismisses a non-modal overlay through its own safe close/no-thanks control: the control is hit-verified, then
 * clicked with real pointer input. Returns a receipt note, or null when there is no safe dismiss (modal, consent,
 * or no qualifying control) — the OBSCURED error then stands. Never a JS click, never through a modal.
 */
async function dismissObscurer(ctx: ToolContext, target: ResolvedTarget, error: LayerError): Promise<string | null> {
  const hitBackendNodeId = (error.details as { hitBackendNodeId?: number } | undefined)?.hitBackendNodeId;
  if (hitBackendNodeId === undefined) return null;
  const probe = ctx.tab().probe!;
  const { cdp } = await ctx.attach();
  const hitObject = await probe.resolve(target.frame, hitBackendNodeId);
  let dismissBackendNodeId: number | null;
  try {
    dismissBackendNodeId = await probe.callForNode(target.frame, hitObject, 'safeDismissFor');
  } finally {
    await probe.release(target.frame, hitObject);
  }
  if (dismissBackendNodeId === null) return null;
  const { quads } = await cdp.send<{ quads: Quad[] }>(target.frame.sessionId, 'DOM.getContentQuads', {
    backendNodeId: dismissBackendNodeId,
  });
  const quad = quads.find(q => quadArea(q) > 0);
  if (!quad) return null;
  const local = quadCenter(quad);
  // The dismiss control itself must be the hit at its centre, or something else would take the click.
  const hit = await nodeAtViewportPoint(cdp, target.frame.sessionId, local);
  if (!hit || hit.frameId !== target.frame.frameId) return null;
  const dismissObject = await probe.resolve(target.frame, dismissBackendNodeId);
  const hitObject2 = await probe.resolve(target.frame, hit.backendNodeId);
  try {
    const verdict = await probe.call<HitVerdict>(target.frame, dismissObject, 'hitAccepts', new NodeArg(hitObject2));
    if (!verdict.accepted) return null;
  } finally {
    await probe.release(target.frame, dismissObject);
    await probe.release(target.frame, hitObject2);
  }
  const chain = await chainToTop(cdp, target.frames, target.frame, local, root => probe.callGlobal(root, 'viewport'));
  const point = chain[chain.length - 1].point;
  ctx.tab().actionSeq++;
  await cdp.send(undefined, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await cdp.send(undefined, 'Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: point.x,
    y: point.y,
    button: 'left',
    clickCount: 1,
  });
  await cdp.send(undefined, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: point.x,
    y: point.y,
    button: 'left',
    clickCount: 1,
  });
  await sleep(300);
  return `dismissed ${coveringOf(error)} via its safe close control`;
}

/** Hover-out + neutral click for a non-modal fixed flyout with no safe close control. */
async function dismissFlyout(ctx: ToolContext, target: ResolvedTarget, error: LayerError): Promise<string | null> {
  const { cdp } = await ctx.attach();
  const probe = ctx.tab().probe!;
  const viewport = await probe
    .callGlobal<{ width: number; height: number }>(target.frame, 'viewport')
    .catch(() => null);
  if (!viewport) return null;
  const corners = [
    { x: 4, y: 4 },
    { x: Math.max(4, viewport.width - 4), y: 4 },
    { x: 4, y: Math.max(4, viewport.height - 4) },
  ];
  for (const corner of corners) {
    await cdp.send(undefined, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: corner.x, y: corner.y });
    await sleep(350);
    // Neutral click only where the hit is a plain container, never a control/link/field.
    const hit = await nodeAtViewportPoint(cdp, target.frame.sessionId, corner).catch(() => null);
    if (!hit || hit.frameId !== target.frame.frameId) continue;
    const hitObject = await probe.resolve(target.frame, hit.backendNodeId).catch(() => null);
    if (!hitObject) continue;
    try {
      const facts = await probe.call<{ tag: string; type: string }>(target.frame, hitObject, 'state').catch(() => null);
      const neutral =
        facts && ['body', 'html', 'main', 'div', 'section', 'span'].includes(facts.tag.toLowerCase()) && !facts.type;
      if (!neutral) continue;
    } finally {
      await probe.release(target.frame, hitObject);
    }
    ctx.tab().actionSeq++;
    await cdp.send(undefined, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: corner.x,
      y: corner.y,
      button: 'left',
      clickCount: 1,
    });
    await cdp.send(undefined, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: corner.x,
      y: corner.y,
      button: 'left',
      clickCount: 1,
    });
    await sleep(300);
    return `dismissed ${coveringOf(error)} via hover-out/neutral click (flyout)`;
  }
  return null;
}

/** A control inside the target is at its click point: part of the page's structure, not something to wait out. */
function nestedHit(error: LayerError): boolean {
  return error.code === 'OBSCURED' && (error.details as { kind?: string } | undefined)?.kind === 'nested';
}

async function scrollIntoView(ctx: ToolContext, target: ResolvedTarget): Promise<void> {
  const { cdp } = await ctx.attach();
  await cdp
    .send(target.frame.sessionId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: target.record.backendNodeId })
    .catch(() => undefined);
  // An out-of-process frame scrolls only its own document; bring each owner iframe into view in its parent too.
  const byId = new Map(target.frames.map(f => [f.frameId, f]));
  let root = sessionRoot(target.frames, target.frame);
  while (root.parentFrameId) {
    const parent = byId.get(root.parentFrameId);
    if (!parent) break;
    try {
      const { backendNodeId } = await cdp.send<{ backendNodeId: number }>(parent.sessionId, 'DOM.getFrameOwner', {
        frameId: root.frameId,
      });
      await cdp.send(parent.sessionId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId });
    } catch {
      // The frame is going away; the checks below report it.
    }
    root = sessionRoot(target.frames, parent);
  }
}

async function firstQuad(ctx: ToolContext, target: ResolvedTarget): Promise<Quad | null> {
  const { cdp } = await ctx.attach();
  try {
    const { quads } = await cdp.send<{ quads: Quad[] }>(target.frame.sessionId, 'DOM.getContentQuads', {
      backendNodeId: target.record.backendNodeId,
    });
    return quads.find(q => quadArea(q) > 0) ?? null;
  } catch {
    return null;
  }
}

async function checkOnce(ctx: ToolContext, target: ResolvedTarget, needs: Needs): Promise<Actionable> {
  const probe = ctx.tab().probe!;
  const name = target.description;
  const state = await probe.call<ProbeState>(target.frame, target.objectId, 'state');
  if (!state.connected) throw new LayerError('NODE_DETACHED', `${name} is no longer in the page`);
  await scrollIntoView(ctx, target);
  if (!state.enabled) throw new LayerError('DISABLED', `${name} is disabled`);
  if (needs.editable && !state.editable) throw new LayerError('NOT_EDITABLE', `${name} does not accept text`);
  let quad = state.visible ? await firstQuad(ctx, target) : null;
  // A hidden native checkbox or radio is clicked through its visible label, at a point off any link or control
  // inside the label.
  const viaLabel = !quad && needs.pointer && (state.type === 'checkbox' || state.type === 'radio');
  const pointOf = async (): Promise<{ quad: Quad; point: Point } | null> => {
    if (!viaLabel) {
      const q = await firstQuad(ctx, target);
      return q ? { quad: q, point: quadCenter(q) } : null;
    }
    return labelPoint(ctx, target);
  };
  if (!state.visible && !viaLabel) throw new LayerError('NOT_VISIBLE', `${name} is not visible`);
  const first = await pointOf();
  if (!first)
    throw new LayerError(
      'NOT_VISIBLE',
      viaLabel ? `${name} is hidden and has no label to click` : `${name} has no box on the page`,
    );
  quad = first.quad;
  let second: { quad: Quad; point: Point } | null = null;
  for (const gap of STABLE_GAPS_MS) {
    await sleep(gap);
    second = await pointOf();
    if (
      !second ||
      Math.abs(first.point.x - second.point.x) > STABLE_TOLERANCE_PX ||
      Math.abs(first.point.y - second.point.y) > STABLE_TOLERANCE_PX
    ) {
      throw new LayerError('NOT_STABLE', `${name} is moving`);
    }
  }
  const again = second!.quad;
  const b = second!.point;
  const { cdp } = await ctx.attach();
  const chain = await chainToTop(cdp, target.frames, target.frame, b, root => probe.callGlobal(root, 'viewport'));
  const top = chain[chain.length - 1].point;
  const metrics = await cdp.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>(
    undefined,
    'Page.getLayoutMetrics',
  );
  if (
    top.x < 0 ||
    top.y < 0 ||
    top.x >= metrics.cssLayoutViewport.clientWidth ||
    top.y >= metrics.cssLayoutViewport.clientHeight
  ) {
    throw new LayerError('NOT_VISIBLE', `${name} is outside the visible part of the page`);
  }
  if (needs.pointer) await hitTest(ctx, target, b, chain, !!needs.overControls);
  // The wait above can last seconds, and it scrolls: the element that is now actionable must still be the one the
  // session was shown. A node hidden when it was resolved had nothing to compare until now.
  await assertAsShown(ctx, target, { context: true });
  return { point: top, localPoint: b, chain, quad: again!, state };
}

/** The receives-events check: in the target's session, then at every process boundary up to the top. */
async function hitTest(
  ctx: ToolContext,
  target: ResolvedTarget,
  local: Point,
  chain: ChainStep[],
  overControls = false,
): Promise<void> {
  const { cdp } = await ctx.attach();
  const probe = ctx.tab().probe!;
  const sessionId = target.frame.sessionId;
  const hit = await nodeAtViewportPoint(cdp, sessionId, local);
  if (!hit) throw new LayerError('NOT_VISIBLE', `Nothing is at the click point of ${target.description}`);
  const hitFrame = target.frames.find(f => f.frameId === hit.frameId);
  if (hit.frameId === target.frame.frameId) {
    const hitObject = await probe.resolve(target.frame, hit.backendNodeId);
    try {
      const verdict = await probe.call<HitVerdict>(target.frame, target.objectId, 'hitAccepts', new NodeArg(hitObject));
      if (!verdict.accepted && !(overControls && verdict.kind === 'nested')) {
        const covering = await nameCovering(ctx, target.frame, hit.backendNodeId);
        if (verdict.kind === 'nested') {
          // A separate control inside the target (a "Pay" button inside a clickable card) would take the click,
          // and it was not what was classified.
          throw new LayerError(
            'OBSCURED',
            `The click point of ${target.description} is on ${covering}, a separate control inside it, which would take the click.`,
            {
              details: { covering, kind: verdict.kind },
              hint: 'A control inside the target is at its centre. Act on that control by its own ref if that is what you mean, or choose another element.',
            },
          );
        }
        const message =
          verdict.kind === 'ancestor'
            ? `${target.description} does not take pointer events; its container ${covering} would receive the click.`
            : `${target.description} is covered by ${covering} at its click point.`;
        const obscurer =
          verdict.kind === 'other'
            ? await probe.call<ObscurerFacts>(target.frame, hitObject, 'obscurerFacts').catch(() => undefined)
            : undefined;
        throw new LayerError('OBSCURED', message, {
          details: { covering, kind: verdict.kind, obscurer, hitBackendNodeId: hit.backendNodeId },
          hint:
            obscurer?.kind === 'modal' || obscurer?.consent
              ? 'A modal or consent layer covers the target. It is not bypassed or dismissed automatically: interact with it explicitly or hand it to the user.'
              : undefined,
        });
      }
    } finally {
      await probe.release(target.frame, hitObject);
    }
  } else {
    const covering = hitFrame
      ? await nameCovering(ctx, hitFrame, hit.backendNodeId)
      : `an element in frame ${hit.frameId}`;
    throw new LayerError('OBSCURED', `${target.description} is covered by ${covering} at its click point.`, {
      details: { covering, kind: 'other' },
    });
  }
  // Up the chain: in each parent session, the converted point must hit the owner iframe element itself.
  for (let i = 0; i < chain.length - 1; i++) {
    const owner = chain[i].owner!;
    const point = chain[i + 1].point;
    const up = await nodeAtViewportPoint(cdp, owner.sessionId, point);
    if (up && up.backendNodeId === owner.backendNodeId) continue;
    const frame = up ? target.frames.find(f => f.frameId === up.frameId) : undefined;
    const covering = up && frame ? await nameCovering(ctx, frame, up.backendNodeId) : 'nothing (outside the page)';
    const where = frame && frame.parentFrameId ? ` in frame ${quote(frame.url)}` : ' in the page';
    throw new LayerError('OBSCURED', `${target.description} is covered by ${covering}${where} at its click point.`, {
      details: { covering, kind: 'other', level: i + 1 },
    });
  }
}

/**
 * Names the element at a point for a message: the nearest element with an accessibility role and name, its ref when
 * it has one, and the element itself (tag, id, classes, text).
 */
/** The click point of a hidden checkbox or radio on its label, in the session root's viewport. */
async function labelPoint(ctx: ToolContext, target: ResolvedTarget): Promise<{ quad: Quad; point: Point } | null> {
  const probe = ctx.tab().probe!;
  const fractions = await probe.call<{ fx: number; fy: number } | null>(target.frame, target.objectId, 'labelPoint');
  if (!fractions) return null;
  const label = await probe.callForNode(target.frame, target.objectId, 'labelFor');
  if (label === null) return null;
  const { cdp } = await ctx.attach();
  const { quads } = await cdp.send<{ quads: Quad[] }>(target.frame.sessionId, 'DOM.getContentQuads', {
    backendNodeId: label,
  });
  const quad = quads.find(q => quadArea(q) > 0);
  if (!quad) return null;
  const b = quad;
  // Bilinear position inside the quad, so the point follows a transformed label too.
  const top = { x: b[0] + (b[2] - b[0]) * fractions.fx, y: b[1] + (b[3] - b[1]) * fractions.fx };
  const bottom = { x: b[6] + (b[4] - b[6]) * fractions.fx, y: b[7] + (b[5] - b[7]) * fractions.fx };
  return {
    quad,
    point: { x: top.x + (bottom.x - top.x) * fractions.fy, y: top.y + (bottom.y - top.y) * fractions.fy },
  };
}

export async function nameCovering(ctx: ToolContext, frame: FrameRecord, backendNodeId: number): Promise<string> {
  const { cdp } = await ctx.attach();
  const probe = ctx.tab().probe!;
  let element = `node ${backendNodeId}`;
  try {
    const objectId = await probe.resolve(frame, backendNodeId);
    element = await probe.call<string>(frame, objectId, 'describe');
    await probe.release(frame, objectId);
  } catch {
    // Described by its ID only.
  }
  try {
    const { nodes } = await cdp.send<{ nodes: AXNode[] }>(frame.sessionId, 'Accessibility.getPartialAXTree', {
      backendNodeId,
      fetchRelatives: true,
    });
    const byId = new Map(nodes.map(n => [n.nodeId, n]));
    let node = nodes.find(n => n.backendDOMNodeId === backendNodeId);
    while (node) {
      const role = typeof node.role?.value === 'string' ? node.role.value : '';
      const name = cleanText(typeof node.name?.value === 'string' ? node.name.value : '');
      const ref = node.backendDOMNodeId
        ? ctx.controller.registry.findLive(ctx.tab().tabId, frame.frameId, frame.loaderId, node.backendDOMNodeId)
        : undefined;
      if (role === 'RootWebArea' || role === 'WebArea') break;
      if (!node.ignored && (ref || (name && !['generic', 'none', 'StaticText', 'paragraph'].includes(role)))) {
        return `${ref ? `[${ref.ref}] ` : ''}${role}${name ? ` ${quote(name, 60)}` : ''} (${quote(element, 80)})`;
      }
      node = node.parentId ? byId.get(node.parentId) : undefined;
    }
  } catch {
    // No accessibility information; the element description stands alone.
  }
  return element;
}

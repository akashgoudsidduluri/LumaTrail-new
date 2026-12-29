// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// Pointer actions: click, hover, scroll.
// Pipeline: resolve and revalidate → actionability (all retries here) → dispatch once → receipt and page state.
import { LayerError } from '../../protocol/errors';
import type { ClickArgs, HoverArgs, ScrollArgs, Target } from '../../protocol/schemas';
import type { ActionReceipt } from '../../protocol/results';
import type { ScrollInfo } from '../../probe';
import type { ToolContext, ToolOutcome } from '../controller';
import { resolveTarget } from '../interaction/resolve';
import type { ResolvedTarget } from '../interaction/resolve';
import { waitForActionable } from '../interaction/actionability';
import { dispatchClick, dispatchHover, dispatchWheel } from '../interaction/pointer';
import { withEvidence } from '../interaction/evidence';
import { preflightNavigation } from '../interaction/preflight';
import { classifyOn, gateTarget } from '../interaction/gate';
import type { GateResult } from '../interaction/gate';
import { checkCancelled } from '../controller';
import type { DialogInfo } from '../interaction/pointer';
import { withPageState } from './navigate';
import { dialogDetail } from '../text';

/** Runs fn with a resolved target and always releases the probe's handle on it. */
export async function withTarget<T>(
  ctx: ToolContext,
  target: Target,
  fn: (t: ResolvedTarget) => Promise<T>,
  options: { reresolve?: boolean } = {},
): Promise<T> {
  const resolved = await resolveTarget(ctx, target, options);
  if (ctx.signal?.aborted) {
    await ctx.tab().probe?.release(resolved.frame, resolved.objectId);
    checkCancelled(ctx);
  }
  try {
    return await fn(resolved);
  } finally {
    await releaseTarget(ctx, resolved);
  }
}

/**
 * Releases the probe's handle on a target. A dialog the action opened blocks the renderer, and the command would
 * only be answered when the dialog closes: it is sent and not waited for, so the result is not held back.
 */
export async function releaseTarget(ctx: ToolContext, target: ResolvedTarget): Promise<void> {
  const released = ctx.tab().probe?.release(target.frame, target.objectId);
  if (!ctx.tab().dialog) await released;
}

/** Blocks every action while a modal is open on the tab. */
export function assertNoModal(ctx: ToolContext): void {
  const pending = ctx.tab().pending;
  if (pending.length) {
    throw new LayerError('MODAL_PENDING', `A ${pending[0].kind} is open on this tab: ${pending[0].detail}`);
  }
}

export function recordDialog(ctx: ToolContext, dialog: DialogInfo): string {
  const detail = dialogDetail(dialog);
  ctx.tab().pending.push({ kind: 'dialog', detail });
  return detail;
}

const FRAME_TAGS = ['iframe', 'frame', 'object', 'embed'];

/**
 * Outcome classification (.30.5 P1-05), reported separately from the
 * three receipt facts: a met postcondition is confirmed even when this
 * call dispatched nothing (already in the desired state); nothing sent
 * is no-dispatch; anything sent without a verified postcondition is
 * dispatched-unconfirmed and must be looked at before any repeat.
 */
export function classifyOutcome(
  dispatched: boolean | 'unknown',
  postcondition: ActionReceipt['postcondition'],
): NonNullable<ActionReceipt['outcome']> {
  if (postcondition?.status === 'met') return 'confirmed';
  if (dispatched === false) return 'no-dispatch';
  return 'dispatched-unconfirmed';
}

export async function click(ctx: ToolContext, args: ClickArgs): Promise<ToolOutcome> {
  assertNoModal(ctx);
  return withTarget(ctx, args.target, async first => {
    const prepare = async (target: ResolvedTarget) => {
      const actionable = await waitForActionable(ctx, target, { pointer: true, budgetMs: args.timeoutMs });
      // A click on a frame element lands on whatever the frame shows at that point, which nobody classified.
      if (FRAME_TAGS.includes(actionable.state.tag)) {
        throw new LayerError(
          'NOT_INTERACTABLE',
          `${target.description} is a frame: a click on it would land on its content. Click an element inside it by its own ref.`,
        );
      }
      // Policy layer 2: a link or submit button whose destination is not allowed is refused before dispatch.
      await preflightNavigation(ctx, target.frame, target.objectId, 'activate', target.description);
      return { target, actionable };
    };
    // Detached-target retry (.30 P1, .30.4 P1-06): a timer re-render
    // can replace the node between resolve and dispatch. Retry
    // (bounded, 5 attempts within the timeout budget), re-resolving with
    // unique unchanged identity, only when nothing was dispatched:
    // prepare-phase detachment, or a dispatch-guard refusal with
    // delivered === false and no user prompt consumed. A gate-phase
    // TARGET_CHANGED (site/identity changed while the user decided) is
    // terminal and surfaces as itself. Never replay a delivered click.
    let current = first;
    const retryDeadline = Date.now() + (args.timeoutMs ?? 10_000);
    // Desired toggle state, for the no-second-click check on retry.
    let desiredChecked: boolean | undefined = args.expect?.checked;
    if (desiredChecked === undefined && ['checkbox', 'switch', 'radio'].includes(first.record.print.role)) {
      const before = await ctx
        .tab()
        .probe?.call<{ checked?: boolean }>(first.frame, first.objectId, 'state')
        .catch(() => null);
      if (typeof before?.checked === 'boolean')
        desiredChecked = first.record.print.role === 'radio' ? true : !before.checked;
    }
    try {
      for (let attempt = 0; ; attempt++) {
        let phase: 'prepare' | 'gate' | 'dispatch' = 'prepare';
        let gate: GateResult | undefined;
        let state: Awaited<ReturnType<typeof prepare>> | undefined;
        try {
          const prepared = await prepare(current);
          // One approval is for one activation: a double or triple click on a sensitive target is refused before
          // the user is asked, since the prompt would describe one click.
          if ((args.count ?? 1) > 1 && ctx.session.confirmPolicy !== 'never') {
            const judged = await classifyOn(ctx, {
              mode: 'activate',
              frame: current.frame,
              objectId: current.objectId,
              name: current.record.print.name,
              shown: current.record.print.shown,
              role: current.record.print.role,
            });
            if (judged.category) {
              throw new LayerError(
                'INVALID_ARGUMENT',
                `${current.description} is a ${judged.category} action (${judged.reason}); it can be clicked once per call, not ${args.count} times. Nothing was dispatched.`,
              );
            }
          }
          // The confirmation gate runs after actionability; an approval revalidates and re-checks the target.
          phase = 'gate';
          ({ state, gate } = await gateTarget(
            ctx,
            prepared,
            { action: 'click', mode: 'activate', intent: args.intent },
            prepare,
          ));
          phase = 'dispatch';
          const { target, actionable } = state;
          try {
            checkCancelled(ctx);
            // The page may have changed what the target does between the check above and the gate's own classification.
            if ((args.count ?? 1) > 1 && gate.category) {
              throw new LayerError(
                'INVALID_ARGUMENT',
                `${target.description} is a ${gate.category} action (${gate.reason}); it can be clicked once per call, not ${args.count} times. Nothing was dispatched.`,
              );
            }
            // Implicit postcondition (.30.3 P1-07): a plain click on a
            // checkbox/switch/radio must flip its checked state. Driver
            // "ok" alone never proves the toggle happened (cart timer
            // re-render lost clicks silently).
            let expect = args.expect;
            if (expect?.checked === undefined && ['checkbox', 'switch', 'radio'].includes(target.record.print.role)) {
              const before = await ctx
                .tab()
                .probe!.call<{ checked?: boolean }>(target.frame, target.objectId, 'state')
                .catch(() => null);
              if (typeof before?.checked === 'boolean')
                expect = { ...expect, checked: target.record.print.role === 'radio' ? true : !before.checked };
            }
            const { outcome, evidence } = await withEvidence(ctx, target, expect, {}, () =>
              dispatchClick(ctx, target, actionable.point, {
                button: args.button,
                count: args.count,
                modifiers: args.modifiers,
                gate: gate!,
              }),
            );
            const receipt: ActionReceipt = {
              action: 'click',
              target: `[${target.record.ref}] ${target.description}`,
              mechanism: 'pointer',
              dispatched: outcome.dispatched,
              outcome: classifyOutcome(outcome.dispatched, evidence.postcondition),
              reachedTarget: outcome.reachedTarget,
              effect: evidence.effect,
              postcondition: evidence.postcondition,
              navigation: evidence.navigation,
              newTab: evidence.newTab,
              ...(evidence.downloads ? { downloads: evidence.downloads } : {}),
              ...(actionable.recovery ? { recovery: actionable.recovery } : {}),
              ...sensitivity(gate),
            };
            return withPageState(ctx, args.observe, { receipt, data: { point: actionable.point } });
          } finally {
            if (target !== first && target !== current) await releaseTarget(ctx, target);
          }
        } catch (error) {
          const isToggle = ['checkbox', 'switch', 'radio'].includes(first.record.print.role);
          const retryable =
            attempt < 20 &&
            Date.now() < retryDeadline &&
            error instanceof LayerError &&
            ['NODE_DETACHED', 'TARGET_CHANGED'].includes(error.code) &&
            (error.delivered === false ||
              // Pointer moved but no press sent on a toggle, or the
              // press landed and its release was withheld because the
              // node was replaced mid-click (no toggle completed):
              // safe to re-resolve only when the desired state is
              // known, so it is re-observed before any retry that
              // could reverse a change (.30.5 P1-05). Identity-change
              // refusals and unknown-desired-state toggles stay terminal.
              (isToggle &&
                desiredChecked !== undefined &&
                /no press was sent|release was withheld/.test(error.message))) &&
            (phase === 'prepare' || (phase === 'dispatch' && gate !== undefined && !gate.prompted));
          if (!retryable) throw error;
          if (current !== first) await releaseTarget(ctx, current);
          try {
            current = await resolveTarget(ctx, args.target);
          } catch (reresolveError) {
            // Name both failures: the original detachment and why the
            // current identity could not be re-resolved.
            throw new LayerError(
              error.code,
              `${error.message} Re-resolving the current identity also failed: ${reresolveError instanceof Error ? reresolveError.message : String(reresolveError)}`,
              { delivered: error.delivered },
            );
          }
          // No second click (.30.4 P1-06): if the re-rendered control
          // already shows the desired checked state, the toggle is
          // verified as-is — clicking again would undo it.
          if (desiredChecked !== undefined && ['checkbox', 'switch', 'radio'].includes(current.record.print.role)) {
            const nowState = await ctx
              .tab()
              .probe?.call<{ checked?: boolean }>(current.frame, current.objectId, 'state')
              .catch(() => null);
            // Desired state could not be re-observed (the node was
            // replaced again): clicking could reverse a change that
            // already landed, so do not dispatch — re-resolve and
            // re-observe on the next bounded attempt (.30.5 P1-05).
            if (typeof nowState?.checked !== 'boolean') continue;
            if (nowState.checked === desiredChecked) {
              const receipt: ActionReceipt = {
                action: 'click',
                target: `[${current.record.ref}] ${current.description}`,
                mechanism: 'pointer',
                dispatched: false,
                outcome: 'confirmed',
                effect: { verdict: 'none', signals: ['already in the desired state after re-render; no second click'] },
                postcondition: { status: 'met', detail: `checked is ${desiredChecked}` },
                ...(gate ? sensitivity(gate) : {}),
              };
              return withPageState(ctx, args.observe, { receipt, data: {} });
            }
          }
        }
      }
    } finally {
      if (current !== first) await releaseTarget(ctx, current);
    }
  });
}

/** The receipt's record of the gate. */
export function sensitivity(gate: GateResult): Pick<ActionReceipt, 'sensitive' | 'confirmedByUser' | 'allowedBy'> {
  const allowedBy = gate.allowedBy ? { allowedBy: gate.allowedBy } : {};
  return gate.category
    ? { sensitive: gate.category, confirmedByUser: gate.confirmedByUser, ...allowedBy }
    : gate.confirmedByUser
      ? { confirmedByUser: true, ...allowedBy }
      : {};
}

export async function hover(ctx: ToolContext, args: HoverArgs): Promise<ToolOutcome> {
  assertNoModal(ctx);
  return withTarget(ctx, args.target, async target => {
    const actionable = await waitForActionable(ctx, target, {
      pointer: true,
      overControls: true,
      budgetMs: args.timeoutMs,
    });
    const { outcome, evidence } = await withEvidence(ctx, target, args.expect, {}, () =>
      dispatchHover(ctx, actionable.point),
    );
    const receipt: ActionReceipt = {
      action: 'hover',
      target: `[${target.record.ref}] ${target.description}`,
      mechanism: 'pointer',
      dispatched: outcome.dispatched,
      outcome: classifyOutcome(outcome.dispatched, evidence.postcondition),
      effect: evidence.effect,
      postcondition: evidence.postcondition,
      ...(actionable.recovery ? { recovery: actionable.recovery } : {}),
    };
    return withPageState(ctx, args.observe, { receipt, data: { point: actionable.point } });
  });
}

const SCROLL_SETTLE_MS = 1_000;

async function scrollState(ctx: ToolContext, target: ResolvedTarget | null): Promise<ScrollInfo> {
  const probe = ctx.tab().probe!;
  if (target) return probe.call<ScrollInfo>(target.frame, target.objectId, 'scrollInfo');
  const frames = await (await ctx.attach()).topology.frames();
  return probe.callGlobal<ScrollInfo>(frames[0], 'scrollInfo', null);
}

/** Polls the offset until it stops changing (smooth scrolling animates), within a budget. */
async function settleScroll(ctx: ToolContext, target: ResolvedTarget | null, before: ScrollInfo): Promise<ScrollInfo> {
  const start = performance.now();
  let last = before;
  let still = 0;
  while (performance.now() - start < SCROLL_SETTLE_MS) {
    await new Promise(resolve => setTimeout(resolve, 50));
    const now = await scrollState(ctx, target);
    still = now.top === last.top && now.left === last.left ? still + 1 : 0;
    last = now;
    if (still >= 2 && (now.top !== before.top || now.left !== before.left || performance.now() - start > 300)) break;
  }
  return last;
}

export async function scroll(ctx: ToolContext, args: ScrollArgs): Promise<ToolOutcome> {
  assertNoModal(ctx);
  // Scrolling to an element: bring it into view.
  if (args.to && typeof args.to === 'object') {
    return withTarget(ctx, args.to, async target => {
      ctx.tab().actionSeq++;
      // Centre, not minimal scroll: a sticky header/footer then rarely still covers the element.
      await ctx
        .tab()
        .probe!.call(target.frame, target.objectId, 'scrollCenter')
        .catch(async () => {
          const { cdp } = await ctx.attach();
          await cdp.send(target.frame.sessionId, 'DOM.scrollIntoViewIfNeeded', {
            backendNodeId: target.record.backendNodeId,
          });
        });
      const receipt: ActionReceipt = {
        action: 'scroll',
        target: `to [${target.record.ref}] ${target.description}`,
        mechanism: 'pointer',
        dispatched: true,
        outcome: 'dispatched-unconfirmed',
        effect: { verdict: 'changed', signals: ['scrolled into view'] },
      };
      return withPageState(ctx, args.observe, { receipt });
    });
  }
  const run = async (container: ResolvedTarget | null): Promise<ToolOutcome> => {
    let point;
    if (container) {
      const needs = { pointer: true, overControls: true, budgetMs: args.timeoutMs };
      point = (await waitForActionable(ctx, container, needs)).point;
    } else {
      const { cdp } = await ctx.attach();
      const m = await cdp.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>(
        undefined,
        'Page.getLayoutMetrics',
      );
      point = { x: m.cssLayoutViewport.clientWidth / 2, y: m.cssLayoutViewport.clientHeight / 2 };
    }
    const before = await scrollState(ctx, container);
    let deltaY: number;
    let deltaX = 0;
    if (args.to === 'top') deltaY = -before.top - 1;
    else if (args.to === 'bottom') deltaY = before.height - before.top;
    else if (args.by?.px !== undefined) deltaY = args.by.px;
    else deltaY = Math.round((args.by?.pages ?? 1) * before.clientHeight * 0.9);
    if (args.to === 'top') deltaX = 0;
    let outcome = await dispatchWheel(ctx, point, deltaX, deltaY);
    let after = await settleScroll(ctx, container, before);
    // Chrome limits how far one wheel event travels. "To the top" and "to the bottom" are one action made of up to
    // five wheel events, sent until the edge is reached; this is the mechanism, not a retry after a failure.
    for (let i = 1; i < 5 && (args.to === 'top' || args.to === 'bottom'); i++) {
      const done = args.to === 'top' ? after.top <= 0 : after.top + after.clientHeight >= after.height - 1;
      if (done) break;
      const previous = after;
      outcome = await dispatchWheel(ctx, point, 0, args.to === 'top' ? -after.top - 1 : after.height - after.top);
      after = await settleScroll(ctx, container, previous);
      if (after.top === previous.top) break;
    }
    const moved = after.top - before.top;
    const atEnd = after.top + after.clientHeight >= after.height - 1;
    const atStart = after.top <= 0;
    const signals = [`offset ${Math.round(before.top)} → ${Math.round(after.top)} px`];
    if (deltaY > 0 && atEnd) signals.push('end reached');
    if (deltaY < 0 && atStart) signals.push('top reached');
    const receipt: ActionReceipt = {
      action: 'scroll',
      target: container ? `[${container.record.ref}] ${container.description}` : 'page',
      mechanism: 'pointer',
      dispatched: outcome.dispatched,
      outcome: classifyOutcome(outcome.dispatched, undefined),
      effect: { verdict: moved !== 0 ? 'changed' : 'none', signals },
    };
    return withPageState(ctx, args.observe, {
      receipt,
      data: {
        before: { top: before.top, left: before.left },
        after: { top: after.top, left: after.left },
        atEnd,
        atStart,
      },
    });
  };
  return args.target ? withTarget(ctx, args.target, run) : run(null);
}

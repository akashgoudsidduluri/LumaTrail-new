// Modified by LumaTrail (.30, 2026-12-26); see CHANGES.md, NOTICE and LICENSE (Apache-2.0).
// Resolve and revalidate a target at action time: a few CDP calls, never a snapshot.
import { LayerError } from '../../protocol/errors';
import type { Target } from '../../protocol/schemas';
import { isRefTarget, isSemanticTarget } from '../../protocol/schemas';
import type { ToolContext } from '../controller';
import type { FrameRecord } from '../ports';
import type { RefRecord } from '../refs';
import { lookupRef, shownName } from '../refs';
import { cleanText } from '../perception/ax';
import type { AXNode } from '../perception/ax';
import type { ONode } from '../perception/outline';
import type { Observation } from '../perception/observe';
import { observeTab, recentObservation } from '../tools/observe';
import { NodeArg } from '../probe-client';
import { fingerprint } from '../hash';
import { quote } from '../text';
import { stripVolatile } from '../perception/volatile';

export interface ResolvedTarget {
  record: RefRecord;
  frame: FrameRecord;
  frames: FrameRecord[];
  /** The node in the probe's world. Release it when done. */
  objectId: string;
  /** For receipts and prompts: 'button "Delete" in row "INV-1042 Acme Corp Delete"'. */
  description: string;
  /** How the target was named, for the receipt. */
  via: 'ref' | 'semantic';
}

function walk(nodes: ONode[], visit: (n: ONode, ancestors: ONode[]) => void, ancestors: ONode[] = []): void {
  for (const n of nodes) {
    visit(n, ancestors);
    walk(n.children, visit, [...ancestors, n]);
  }
}

/**
 * A record as the observation that matched it showed it: revalidation compares with that print, not with the
 * registry's, which a later capture may have replaced.
 */
function asShown(ctx: ToolContext, observation: Observation, ref: string): RefRecord {
  const record = ctx.controller.registry.get(ref)!;
  const shown = observation.shown.get(ref);
  return shown ? { ...record, ...shown } : record;
}

/**
 * The ref of the one actionable node a semantic target names; it refuses to guess. `fresh` takes a new capture instead
 * of reusing a recent one, for `wait`, which looks for a change the page made on its own.
 */
async function resolveSemantic(
  ctx: ToolContext,
  target: { role: string; name?: string; nth?: number; within?: string },
  fresh = false,
): Promise<RefRecord> {
  const observation = fresh ? await observeTab(ctx) : await recentObservation(ctx);
  const tabId = ctx.tab().tabId;
  let roots = observation.tree;
  if (target.within) {
    const within = lookupRef(ctx.controller.registry, ctx.session.known, target.within, tabId);
    let found: ONode | undefined;
    walk(roots, n => {
      if (!found && n.frameId === within.frameId && n.backendNodeId === within.backendNodeId) found = n;
    });
    if (!found) throw new LayerError('NODE_DETACHED', `Ref ${target.within} is no longer in the page`);
    roots = found.children;
  }
  const role = target.role.toLowerCase();
  const name = target.name === undefined ? undefined : cleanText(target.name);
  const matches: ONode[] = [];
  walk(roots, n => {
    if (!n.ref) return;
    if (n.role.toLowerCase() !== role && n.rawRole.toLowerCase() !== role) return;
    if (name !== undefined && n.name !== name) return;
    matches.push(n);
  });
  const label = `${target.role}${name !== undefined ? ` ${quote(name)}` : ''}`;
  if (!matches.length) throw new LayerError('NO_MATCH', `No element matches ${label}`);
  if (target.nth !== undefined) {
    const pick = matches[target.nth];
    if (!pick)
      throw new LayerError(
        'NO_MATCH',
        `Only ${matches.length} elements match ${label}; nth ${target.nth} does not exist`,
      );
    return asShown(ctx, observation, pick.ref!);
  }
  if (matches.length > 1) {
    const list = matches.slice(0, 10).map(m => `[${m.ref}] ${m.role} ${quote(m.name, 60)}`);
    throw new LayerError(
      'AMBIGUOUS_TARGET',
      `${matches.length} elements match ${label}: ${list.join(', ')}${matches.length > 10 ? ', …' : ''}`,
    );
  }
  return asShown(ctx, observation, matches[0].ref!);
}

/** 'button "Delete" in row "…"', using the last observation for the enclosing row or list item. */
export function describeTarget(ctx: ToolContext, record: RefRecord): string {
  const role = record.print.role === 'Iframe' ? 'iframe' : record.print.role;
  const name = shownName(record.print);
  let text = `${role}${name ? ` ${quote(name)}` : ''}`;
  const tree = ctx.tab().last?.observation.tree;
  if (tree) {
    walk(tree, (n, ancestors) => {
      if (n.ref !== record.ref) return;
      const row = [...ancestors]
        .reverse()
        .find(a => ['row', 'listitem', 'article', 'treeitem'].includes(a.role) && a.name);
      if (row) text += ` in ${row.role} ${quote(row.name, 60)}`;
    });
  }
  return text;
}

/**
 * Revalidation: the ref is known and was shown; its frame still has the same document; the node still resolves; and
 * Chrome's accessibility tree still gives it the role and name the agent was shown.
 */
export async function resolveTarget(
  ctx: ToolContext,
  target: Target,
  options: { fresh?: boolean; reresolve?: boolean } = {},
): Promise<ResolvedTarget> {
  const tab = ctx.tab();
  let record: RefRecord;
  let via: ResolvedTarget['via'];
  if (isRefTarget(target)) {
    record = lookupRef(ctx.controller.registry, ctx.session.known, target.ref, tab.tabId);
    via = 'ref';
  } else if (isSemanticTarget(target)) {
    record = await resolveSemantic(ctx, target, options.fresh);
    via = 'semantic';
  } else {
    const capability = 'selector' in target ? 'selector' : 'vision';
    throw new LayerError(
      'CAPABILITY_DISABLED',
      `This target form needs the "${capability}" capability, which this version does not have`,
    );
  }
  try {
    return await resolveRecord(ctx, record, via);
  } catch (error) {
    // Bounded re-resolve (.30 P1): a timer row re-renders and replaces
    // the node, possibly again while we re-observe. Same role + stable
    // (volatile-stripped) label + same nth among matches, unique, from a
    // fresh observation the session is shown; anything else fails
    // closed. All of this is before dispatch — nothing was sent.
    // Value entry never re-resolves (.30.2 LT-stale-ref): typing into a
    // replacement field the agent never saw is exactly the stale-ref
    // hazard. Click-like actions may re-resolve a re-rendered control.
    if (
      options.reresolve === false ||
      via !== 'ref' ||
      !(error instanceof LayerError) ||
      !['NODE_DETACHED', 'TARGET_CHANGED'].includes(error.code)
    )
      throw error;
    let lastError: unknown = error;
    // Fast path first: role-scoped identity query, retried a few times
    // because a timer re-render can replace the node again between the
    // query and verification. Each attempt is two CDP calls.
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = await reresolveByIdentity(ctx, record).catch(() => null);
      if (!candidate) break;
      try {
        return await resolveRecord(ctx, candidate, via);
      } catch (retryError) {
        if (!(retryError instanceof LayerError) || !['NODE_DETACHED', 'TARGET_CHANGED'].includes(retryError.code))
          throw retryError;
        lastError = retryError;
      }
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const fresh = await observeTab(ctx).catch(() => null);
      if (!fresh) throw lastError;
      const wantRole = record.print.role.toLowerCase();
      const wantName = stripVolatile(record.print.name);
      const matches: ONode[] = [];
      walk(fresh.tree, n => {
        if (
          n.ref &&
          n.frameId === record.frameId &&
          n.rawRole.toLowerCase() === wantRole &&
          stripVolatile(n.rawName ?? n.name) === wantName
        )
          matches.push(n);
      });
      const pick =
        record.print.nth !== null && matches.length > 1
          ? matches[record.print.nth]
          : matches.length === 1
            ? matches[0]
            : undefined;
      if (!pick?.ref || pick.backendNodeId === record.backendNodeId) throw lastError;
      try {
        return await resolveRecord(ctx, asShown(ctx, fresh, pick.ref), via);
      } catch (retryError) {
        if (!(retryError instanceof LayerError) || !['NODE_DETACHED', 'TARGET_CHANGED'].includes(retryError.code))
          throw retryError;
        lastError = retryError;
      }
    }
    throw lastError;
  }
}

/**
 * Fast identity re-resolve (.30.5 P1-05): one role-scoped AX query in the
 * target's frame, matched on role + volatile-stripped name + nth, unique
 * or nothing. A control re-rendered on a timer (cart checkbox replaced
 * every 400 ms) is stale again by the time a full observation returns;
 * this query answers in milliseconds, so the replacement is verified
 * while it is still the live node. The record keeps the shown print and
 * record context, so resolveRecord revalidates identity and row content
 * exactly as for the original node. Null when the identity is not
 * unambiguous — the caller falls back to a fresh observation, then
 * fails closed. AX-sourced refs only: a layout ref's identity is its
 * tag/text digest, which a role query cannot prove.
 */
async function reresolveByIdentity(ctx: ToolContext, record: RefRecord): Promise<RefRecord | null> {
  if (record.source !== 'ax') return null;
  const attachment = await ctx.attach();
  const frames = await attachment.topology.frames();
  const frame = frames.find(f => f.frameId === record.frameId);
  if (!frame || frame.loaderId !== record.loaderId) return null;
  const { root } = await attachment.cdp.send<{ root: { backendNodeId: number } }>(
    frame.sessionId,
    'DOM.getDocument',
    { depth: 0 },
    2_000,
  );
  const { nodes } = await attachment.cdp.send<{ nodes: AXNode[] }>(
    frame.sessionId,
    'Accessibility.queryAXTree',
    { backendNodeId: root.backendNodeId, role: record.print.role },
    2_000,
  );
  const wantName = stripVolatile(record.print.name);
  const matches = nodes.filter(
    n =>
      !n.ignored &&
      n.backendDOMNodeId &&
      typeof n.role?.value === 'string' &&
      n.role.value.toLowerCase() === record.print.role.toLowerCase() &&
      stripVolatile(cleanText(typeof n.name?.value === 'string' ? n.name.value : '')) === wantName,
  );
  const pick =
    record.print.nth !== null && matches.length > 1
      ? matches[record.print.nth]
      : matches.length === 1
        ? matches[0]
        : undefined;
  if (!pick?.backendDOMNodeId || pick.backendDOMNodeId === record.backendNodeId) return null;
  return ctx.controller.registry.assign(
    {
      tabId: record.tabId,
      sessionId: frame.sessionId,
      frameId: record.frameId,
      loaderId: record.loaderId,
      backendNodeId: pick.backendDOMNodeId,
    },
    'ax',
    record.print,
  );
}

/** Resolves and revalidates a known record (also used again after the user approved an action). */
export async function resolveRecord(
  ctx: ToolContext,
  record: RefRecord,
  via: ResolvedTarget['via'],
): Promise<ResolvedTarget> {
  const tab = ctx.tab();
  const attachment = await ctx.attach();
  const frames = await attachment.topology.frames();
  ctx.controller.registry.reconcile(tab.tabId, frames);
  // The record may be the session's view (lookupRef); staleness lives on the registry's record.
  if (ctx.controller.registry.get(record.ref)?.stale) {
    // Reported with its reason (STALE_DOCUMENT, FRAME_DETACHED, DEBUGGER_DETACHED).
    lookupRef(ctx.controller.registry, ctx.session.known, record.ref, tab.tabId);
  }
  const frame = frames.find(f => f.frameId === record.frameId);
  if (!frame) throw new LayerError('FRAME_DETACHED', `The frame of ${record.ref} is gone`);
  if (frame.loaderId !== record.loaderId) {
    throw new LayerError('STALE_DOCUMENT', `The frame of ${record.ref} has loaded a new document`);
  }
  const probe = tab.probe!;
  const objectId = await probe.resolve(frame, record.backendNodeId);
  try {
    await revalidate(ctx, frame, record, objectId);
    await checkRecordContext(ctx, frame, record, objectId);
  } catch (error) {
    await probe.release(frame, objectId);
    throw error;
  }
  return { record, frame, frames, objectId, description: describeTarget(ctx, record), via };
}

/**
 * The record context: the target must still sit inside the row it was shown in, and the row must hold the same content.
 * A virtualized list that reuses a row for another record keeps the button's role and name; only the row's content
 * tells the records apart.
 */
async function checkRecordContext(
  ctx: ToolContext,
  frame: FrameRecord,
  record: RefRecord,
  objectId: string,
): Promise<void> {
  const context = record.print.context;
  if (!context) return;
  const probe = ctx.tab().probe!;
  let container: string;
  try {
    container = await probe.resolve(frame, context.backendNodeId);
  } catch {
    throw new LayerError('TARGET_CHANGED', `The row that held ${record.ref} is gone. Nothing was dispatched.`);
  }
  try {
    const found = await probe.call<{ inside: boolean; text: string; shown: string }>(
      frame,
      container,
      'contextOf',
      new NodeArg(objectId),
    );
    if (!found.inside)
      throw new LayerError(
        'TARGET_CHANGED',
        `${record.ref} is no longer inside the row it was shown in. Nothing was dispatched.`,
      );
    // The digest stays internal: it includes what selects and textareas hold, which can be secrets. The message quotes
    // the row's text without them.
    if (fingerprint(found.text) !== context.digest) {
      const now = found.shown ? ` (${quote(found.shown)})` : '';
      throw new LayerError(
        'TARGET_CHANGED',
        `The row of ${record.ref} now holds different content${now}; it may be another record. Nothing was dispatched.`,
      );
    }
  } finally {
    await probe.release(frame, container);
  }
}

/** Why Chrome leaves a node out of the accessibility tree, in words (the names of CDP's `ignoredReasons`). */
const IGNORED_REASONS: Record<string, string> = {
  ariaHiddenElement: 'aria-hidden',
  ariaHiddenSubtree: 'inside an aria-hidden element',
  presentationalRole: 'a presentational role',
  inertElement: 'inert',
  inertSubtree: 'inside an inert element',
  notRendered: 'not rendered',
  notVisible: 'not visible',
};

export type AxIdentity = { role: string; name: string } | { hidden: string };

/**
 * What Chrome's accessibility tree calls a node now: its role and name, or why it gives none. A node hidden from
 * accessibility (aria-hidden) can still be seen and clicked, so a caller must never read "no name" as "no change".
 */
export async function axIdentity(ctx: ToolContext, frame: FrameRecord, backendNodeId: number): Promise<AxIdentity> {
  const attachment = await ctx.attach();
  const { nodes } = await attachment.cdp.send<{ nodes: AXNode[] }>(frame.sessionId, 'Accessibility.getPartialAXTree', {
    backendNodeId,
    fetchRelatives: false,
  });
  const node = nodes.find(n => n.backendDOMNodeId === backendNodeId);
  if (!node) return { hidden: 'it has no accessibility node' };
  if (node.ignored) {
    const reasons = (node.ignoredReasons ?? []).map(r => IGNORED_REASONS[r.name]).filter(Boolean);
    return { hidden: reasons.length ? [...new Set(reasons)].join(', ') : 'ignored' };
  }
  return {
    role: typeof node.role?.value === 'string' ? node.role.value : '',
    name: cleanText(typeof node.name?.value === 'string' ? node.name.value : ''),
  };
}

const NAME_ATTRIBUTES = ['aria-label', 'aria-labelledby', 'title'];

/** The name sources (`nameSources`) that differ, as they are now: attributes and label text, never a value. */
export function changedSources(was: string, now: string): string {
  const a = was.split('\u001f');
  const b = now.split('\u001f');
  const out = NAME_ATTRIBUTES.flatMap((name, i) => (a[i] === b[i] ? [] : [`${name} ${b[i] ? quote(b[i]) : '(none)'}`]));
  const wasLabels = a.slice(NAME_ATTRIBUTES.length).join('\u001f');
  const labels = b.slice(NAME_ATTRIBUTES.length);
  if (wasLabels !== labels.join('\u001f'))
    out.push(labels.length ? `label ${labels.map(l => quote(l)).join(', ')}` : 'no label');
  return out.join(', ') || 'its labels';
}

/**
 * Step 4: compare with what the agent was shown, using the source that produced the observation.
 *
 * A node Chrome leaves out of the accessibility tree has no role and name to compare. When the target is first
 * resolved that is left to actionability, which waits for a hidden element and says why it cannot be used. `strict`
 * is for the moments input is about to be sent to an element that can take it: there, a node that cannot be compared
 * is a changed node (hiding a button from accessibility does not stop a click on it).
 */
async function revalidate(
  ctx: ToolContext,
  frame: FrameRecord,
  record: RefRecord,
  objectId: string,
  strict = false,
): Promise<void> {
  if (record.source === 'layout') {
    // Refs found by layout signals: the tag, the text digest and the other sources of the name (aria-label, title,
    // a field's labels), with one definition on both sides. The gate classifies the name shown, so every source it can
    // come from must be unchanged.
    const probe = ctx.tab().probe!;
    const [state, digest, names] = await Promise.all([
      probe.call<{ tag: string }>(frame, objectId, 'state'),
      probe.call<string>(frame, objectId, 'textDigest'),
      record.print.names === undefined ? undefined : probe.call<string>(frame, objectId, 'nameSources'),
    ]);
    // The digests are compared, never quoted: they include what selects and textareas hold.
    if (state.tag !== record.print.tag || digest !== record.print.text) {
      const was = record.print.name ? `${record.print.tag} ${quote(record.print.name)}` : record.print.tag;
      throw new LayerError(
        'TARGET_CHANGED',
        `${record.ref} was ${was}${state.tag !== record.print.tag ? ` and is now ${state.tag}` : ', and its text has changed'}. Nothing was dispatched.`,
      );
    }
    if (names !== record.print.names) {
      throw new LayerError(
        'TARGET_CHANGED',
        `${record.ref} was ${record.print.tag} ${quote(record.print.name)}, and what its name comes from has changed: now ${changedSources(record.print.names!, names!)}. Nothing was dispatched.`,
      );
    }
    return;
  }
  let live: AxIdentity;
  try {
    live = await axIdentity(ctx, frame, record.backendNodeId);
  } catch (error) {
    throw new LayerError(
      'NODE_DETACHED',
      `${record.ref} is no longer in the page (${error instanceof Error ? error.message : error})`,
    );
  }
  const what = (r: string, n: string) => (n ? `${r} ${quote(n)}` : `an unnamed ${r}`);
  if ('hidden' in live) {
    // A node taken out of the document is reported the same way; say
    // that instead, strict or not (.30.5): resolving a detached node
    // as if live made every later check fail on a stale identity
    // instead of re-resolving the current one.
    const state = await ctx.tab().probe!.call<{ connected: boolean }>(frame, objectId, 'state');
    if (!state.connected) {
      throw new LayerError('NODE_DETACHED', `${record.ref} is no longer in the page. Nothing was dispatched.`);
    }
    if (!strict) return;
    throw new LayerError(
      'TARGET_CHANGED',
      `${record.ref} was ${what(record.print.role, shownName(record.print))} and is now left out of the accessibility tree (${live.hidden}), so it cannot be compared with what was shown. Nothing was dispatched.`,
    );
  }
  // Any change counts, a name that appears on an unnamed element included: the gate classifies the name shown. The
  // comparison is with Chrome's name at capture, exactly, also when it was printed with a masked value replaced.
  if (live.role !== record.print.role || stripVolatile(live.name) !== stripVolatile(record.print.name)) {
    // The live name is quoted as Chrome gives it; a value the tab's observations mask is replaced in it by the
    // result filter, like everywhere else.
    throw new LayerError(
      'TARGET_CHANGED',
      `${record.ref} was ${what(record.print.role, shownName(record.print))} and is now ${what(live.role, live.name)}. Nothing was dispatched.`,
    );
  }
}

/**
 * The target is still what the session was shown, checked at a moment input is about to reach it: after the wait for
 * actionability, which can last seconds and scrolls, and after the page's handlers ran on the layer's own input (the
 * pointer moving over the target, the press). `context` adds the record context, which scrolling a virtualized list or
 * a hover handler can change.
 */
export async function assertAsShown(
  ctx: ToolContext,
  target: ResolvedTarget,
  options: { context: boolean },
): Promise<void> {
  await revalidate(ctx, target.frame, target.record, target.objectId, true);
  if (options.context) await checkRecordContext(ctx, target.frame, target.record, target.objectId);
}

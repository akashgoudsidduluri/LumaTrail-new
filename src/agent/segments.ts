// Segmented run budget (BUG-01): a long task runs in bounded segments
// (30 working turns each, at most 3 segments / 90 working turns) instead of
// dying at the first 30-turn cap. At each segment boundary the loop writes a
// progress checkpoint and auto-continues ONLY when the segment made real
// progress — a new page, new evidence, or a state change. A segment with no
// progress is a stall: the run stops and synthesizes a partial answer from
// what was observed. The final synthesis turn is always reserved, tool and
// wall-clock caps scale with the segment count, and every dimension keeps a
// hard bound, so there is no infinite loop. Pure: unit-tested directly.

/** Hard bounds. Nothing a setting or caller asks for goes past these. */
export const SEGMENT_HARD_BOUNDS = {
  /** Working turns in one segment. */
  segmentTurns: 30,
  /** Segments in one run (90 working turns at the bound). */
  maxSegments: 3,
  /** Tool calls per segment (240 at the bound). */
  segmentToolCalls: 80,
  /** Active-work wall clock per segment (21 minutes at the bound). */
  segmentWallMs: 420_000,
} as const;

export interface SegmentOptions {
  /** Segments allowed in this run. Defaults to 3, clamped to 1..3. */
  maxSegments?: number;
  /** Tool calls per segment when no explicit total is given. */
  segmentToolCalls?: number;
  /** Active-work milliseconds per segment when no explicit total is given. */
  segmentWallMs?: number;
}

export interface SegmentPlan {
  segmentTurns: number;
  maxSegments: number;
  /** Total working turns across all segments (synthesis reserve excluded). */
  totalWorkingTurns: number;
  segmentToolCalls: number;
  segmentWallMs: number;
  /** Whether tool/time totals scale per segment (false = explicit total cap). */
  toolCallsScale: boolean;
  wallScales: boolean;
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return hi;
  return Math.min(hi, Math.max(lo, Math.floor(value)));
}

/**
 * The plan for one run. `turnCap` is the segment size (the user's setting,
 * at most 30). An explicit total tool/time budget stays a total hard cap and
 * does not scale; the defaults scale per segment within the hard bounds.
 */
export function resolveSegmentPlan(input: {
  turnCap: number;
  segments?: SegmentOptions;
  explicitToolCalls?: number;
  explicitWallMs?: number;
}): SegmentPlan {
  const segmentTurns = clamp(input.turnCap, 1, SEGMENT_HARD_BOUNDS.segmentTurns);
  const maxSegments = clamp(
    input.segments?.maxSegments ?? SEGMENT_HARD_BOUNDS.maxSegments,
    1,
    SEGMENT_HARD_BOUNDS.maxSegments,
  );
  const segmentToolCalls = clamp(
    input.segments?.segmentToolCalls ?? SEGMENT_HARD_BOUNDS.segmentToolCalls,
    1,
    SEGMENT_HARD_BOUNDS.segmentToolCalls,
  );
  const segmentWallMs = clamp(
    input.segments?.segmentWallMs ?? SEGMENT_HARD_BOUNDS.segmentWallMs,
    1_000,
    SEGMENT_HARD_BOUNDS.segmentWallMs,
  );
  return {
    segmentTurns,
    maxSegments,
    totalWorkingTurns: segmentTurns * maxSegments,
    segmentToolCalls,
    segmentWallMs,
    toolCallsScale: input.explicitToolCalls === undefined,
    wallScales: input.explicitWallMs === undefined,
  };
}

export type CheckpointReason = 'turns' | 'tools' | 'time';

/**
 * Whether the current segment has reached its boundary. Only scaled
 * dimensions have segment boundaries; an explicit total cap is final.
 * The last segment has no checkpoint: its end is the synthesis reserve.
 */
export function checkpointDue(
  plan: SegmentPlan,
  segment: number,
  used: { turns: number; toolCalls: number; elapsedMs: number },
): CheckpointReason | null {
  if (segment >= plan.maxSegments) return null;
  if (used.turns >= plan.segmentTurns * segment) return 'turns';
  if (plan.toolCallsScale && used.toolCalls >= plan.segmentToolCalls * segment) return 'tools';
  if (plan.wallScales && used.elapsedMs >= plan.segmentWallMs * segment) return 'time';
  return null;
}

export interface ProgressCounts {
  newPages: number;
  newEvidence: number;
  stateChanges: number;
  toolSuccesses: number;
  toolFailures: number;
}

const ZERO: ProgressCounts = { newPages: 0, newEvidence: 0, stateChanges: 0, toolSuccesses: 0, toolFailures: 0 };

/** Tools whose successful result is evidence the model can cite. */
const EVIDENCE_TOOLS = new Set(['snapshot', 'read', 'find', 'screenshot', 'read_attachment']);

/**
 * A fingerprint of an observation's text for "is this new evidence".
 * Revision numbers and clock/countdown times are normalised away, so a
 * re-snapshot of the same page with a ticking timer is not progress;
 * prices and other numbers stay, so a changed price is.
 */
export function evidenceFingerprint(text: string): string {
  const norm = text
    .replace(/\brev \d+/gi, 'rev #')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '#:#')
    .replace(/\s+/g, ' ')
    .trim();
  let hash = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    hash ^= norm.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${norm.length}:${(hash >>> 0).toString(16)}`;
}

export interface ProgressObservation {
  tool: string;
  ok: boolean;
  /** Page URL the result carried, when it carried one. */
  url?: string;
  tabId?: number;
  rev?: number;
  /** Receipt effect verdict, when the call had a receipt. */
  effect?: string;
  /** The result text the model saw (for the evidence fingerprint). */
  text?: string;
}

/**
 * Counts progress per segment. A tool success on its own is not progress:
 * re-reading the identical page succeeds every time and is exactly the
 * stall this exists to catch. Success counts when it brings a new page,
 * new evidence, or a state change.
 */
export class ProgressTracker {
  #counts: ProgressCounts = { ...ZERO };
  #baseline: ProgressCounts = { ...ZERO };
  #seenPages = new Set<string>();
  #seenEvidence = new Set<string>();
  #lastByTab = new Map<number, { url?: string; rev?: number }>();

  observe(o: ProgressObservation): void {
    if (o.ok) this.#counts.toolSuccesses++;
    else this.#counts.toolFailures++;
    if (!o.ok) return;
    if (o.url && !this.#seenPages.has(o.url)) {
      this.#seenPages.add(o.url);
      this.#counts.newPages++;
    }
    if (EVIDENCE_TOOLS.has(o.tool) && o.text) {
      const fp = evidenceFingerprint(o.text);
      if (!this.#seenEvidence.has(fp)) {
        this.#seenEvidence.add(fp);
        this.#counts.newEvidence++;
      }
    }
    let changed = o.effect === 'changed';
    if (o.tabId !== undefined && (o.url !== undefined || o.rev !== undefined)) {
      const last = this.#lastByTab.get(o.tabId);
      if (
        last &&
        ((o.url !== undefined && last.url !== undefined && o.url !== last.url) ||
          (o.rev !== undefined && last.rev !== undefined && o.rev > last.rev))
      ) {
        changed = true;
      }
      this.#lastByTab.set(o.tabId, { url: o.url ?? last?.url, rev: o.rev ?? last?.rev });
    }
    if (changed) this.#counts.stateChanges++;
  }

  /** Progress made in the current segment (since the last checkpoint). */
  segmentDelta(): ProgressCounts {
    const d = { ...ZERO };
    for (const k of Object.keys(ZERO) as Array<keyof ProgressCounts>) d[k] = this.#counts[k] - this.#baseline[k];
    return d;
  }

  /** Start counting the next segment. Seen pages/evidence stay seen. */
  beginSegment(): void {
    this.#baseline = { ...this.#counts };
  }

  get totals(): ProgressCounts {
    return { ...this.#counts };
  }
}

/** Whether a segment's progress earns another segment. */
export function madeProgress(delta: ProgressCounts): boolean {
  return delta.newPages + delta.newEvidence + delta.stateChanges > 0;
}

export function describeProgress(delta: ProgressCounts): string {
  return (
    `${delta.newPages} new page${delta.newPages === 1 ? '' : 's'}, ` +
    `${delta.newEvidence} new evidence, ${delta.stateChanges} state change${delta.stateChanges === 1 ? '' : 's'}, ` +
    `${delta.toolSuccesses} tool success${delta.toolSuccesses === 1 ? '' : 'es'}, ` +
    `${delta.toolFailures} failure${delta.toolFailures === 1 ? '' : 's'}`
  );
}

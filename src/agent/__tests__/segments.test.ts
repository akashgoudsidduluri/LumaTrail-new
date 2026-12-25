import { describe, expect, it } from 'vitest';
import {
  checkpointDue,
  evidenceFingerprint,
  madeProgress,
  ProgressTracker,
  resolveSegmentPlan,
  SEGMENT_HARD_BOUNDS,
} from '../segments';

describe('segment plan hard bounds', () => {
  it('defaults to 30-turn segments, 3 segments, 90 working turns', () => {
    const plan = resolveSegmentPlan({ turnCap: 30 });
    expect(plan).toMatchObject({ segmentTurns: 30, maxSegments: 3, totalWorkingTurns: 90 });
    expect(plan.segmentToolCalls * plan.maxSegments).toBe(240);
    expect(plan.segmentWallMs * plan.maxSegments).toBe(1_260_000);
  });

  it('clamps anything past the hard bounds; no infinite loop is configurable', () => {
    const plan = resolveSegmentPlan({
      turnCap: 500,
      segments: { maxSegments: 99, segmentToolCalls: 10_000, segmentWallMs: 99_000_000 },
    });
    expect(plan.segmentTurns).toBe(SEGMENT_HARD_BOUNDS.segmentTurns);
    expect(plan.maxSegments).toBe(SEGMENT_HARD_BOUNDS.maxSegments);
    expect(plan.segmentToolCalls).toBe(SEGMENT_HARD_BOUNDS.segmentToolCalls);
    expect(plan.segmentWallMs).toBe(SEGMENT_HARD_BOUNDS.segmentWallMs);
    expect(plan.totalWorkingTurns).toBe(90);
  });

  it('a smaller user turn cap is a smaller segment; explicit totals do not scale', () => {
    const plan = resolveSegmentPlan({ turnCap: 10, explicitToolCalls: 2, explicitWallMs: 1_000 });
    expect(plan).toMatchObject({ segmentTurns: 10, totalWorkingTurns: 30, toolCallsScale: false, wallScales: false });
  });
});

describe('checkpoint boundaries', () => {
  const plan = resolveSegmentPlan({ turnCap: 30 });
  it('is due at each segment boundary except the last segment', () => {
    expect(checkpointDue(plan, 1, { turns: 29, toolCalls: 0, elapsedMs: 0 })).toBeNull();
    expect(checkpointDue(plan, 1, { turns: 30, toolCalls: 0, elapsedMs: 0 })).toBe('turns');
    expect(checkpointDue(plan, 2, { turns: 60, toolCalls: 0, elapsedMs: 0 })).toBe('turns');
    expect(checkpointDue(plan, 3, { turns: 90, toolCalls: 0, elapsedMs: 0 })).toBeNull();
  });
  it('tool and time boundaries scale per segment', () => {
    expect(checkpointDue(plan, 1, { turns: 1, toolCalls: 80, elapsedMs: 0 })).toBe('tools');
    expect(checkpointDue(plan, 1, { turns: 1, toolCalls: 0, elapsedMs: 420_000 })).toBe('time');
    const explicit = resolveSegmentPlan({ turnCap: 30, explicitToolCalls: 2, explicitWallMs: 1_000 });
    expect(checkpointDue(explicit, 1, { turns: 1, toolCalls: 80, elapsedMs: 420_000 })).toBeNull();
  });
});

describe('progress detection', () => {
  it('new pages, new evidence and state changes are progress; identical re-reads are not', () => {
    const t = new ProgressTracker();
    t.observe({ tool: 'read', ok: true, url: 'https://a.example/', tabId: 1, rev: 1, text: 'price ₹100' });
    expect(madeProgress(t.segmentDelta())).toBe(true);
    t.beginSegment();
    // Same page, same text (timer/rev churn normalised): success, no progress.
    t.observe({ tool: 'read', ok: true, url: 'https://a.example/', tabId: 1, rev: 1, text: 'price ₹100' });
    const delta = t.segmentDelta();
    expect(delta.toolSuccesses).toBe(1);
    expect(madeProgress(delta)).toBe(false);
    // A changed price is new evidence.
    t.observe({ tool: 'read', ok: true, url: 'https://a.example/', tabId: 1, rev: 1, text: 'price ₹90' });
    expect(madeProgress(t.segmentDelta())).toBe(true);
  });

  it('a changed receipt effect is progress even on the same page', () => {
    const t = new ProgressTracker();
    t.observe({ tool: 'click', ok: true, url: 'https://a.example/cart', tabId: 1, rev: 1, effect: 'changed' });
    expect(t.segmentDelta().stateChanges).toBe(1);
    expect(madeProgress(t.segmentDelta())).toBe(true);
  });

  it('failures alone are not progress', () => {
    const t = new ProgressTracker();
    t.observe({ tool: 'read', ok: false, url: 'https://a.example/' });
    expect(madeProgress(t.segmentDelta())).toBe(false);
  });

  it('evidence fingerprints ignore rev and countdown churn, keep prices', () => {
    expect(evidenceFingerprint('rev 4 · ends 02:14:33 · ₹949')).toBe(
      evidenceFingerprint('rev 9 · ends 02:13:01 · ₹949'),
    );
    expect(evidenceFingerprint('₹949')).not.toBe(evidenceFingerprint('₹724'));
  });
});

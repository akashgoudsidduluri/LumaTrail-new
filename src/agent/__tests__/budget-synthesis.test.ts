import { describe, expect, it } from 'vitest';
import { deterministicPartialSummary, labelPartialSummary, observedAppendix } from '../budget-synthesis';
import type { PartialSummaryInput } from '../budget-synthesis';

const input: PartialSummaryInput = {
  reason: 'the run ran out of its time budget (240s of 240s used)',
  observations: [
    { tool: 'navigate', ok: true, title: 'Results', site: 'shop.example' },
    { tool: 'read', ok: true, title: 'Results', site: 'shop.example' },
    { tool: 'click', ok: false, detail: 'NOT_VISIBLE' },
  ],
  unverified: ['click button «Buy» on tab 1: not verified.'],
  turns: 12,
  toolCalls: 30,
};

describe('deterministicPartialSummary', () => {
  it('labels the answer partial and separates observed from not verified', () => {
    const summary = deterministicPartialSummary(input);
    expect(summary).toContain('**Partial result — the run ran out of its time budget');
    expect(summary).toContain('12 turns and 30 tool calls');
    expect(summary).toContain('**Observed before stopping**');
    expect(summary).toContain('read on «Results» (shop.example): ok');
    expect(summary).toContain('click: failed — NOT_VISIBLE');
    expect(summary).toContain('**Not verified:**');
    expect(summary).toContain('click button «Buy» on tab 1: not verified.');
    expect(summary).toContain('Whether the task as a whole is complete');
  });

  it('says honestly that nothing was verified when there are no observations', () => {
    const summary = deterministicPartialSummary({ ...input, observations: [], unverified: [], turns: 0, toolCalls: 0 });
    expect(summary).toContain('nothing was verified — no tool result was seen');
    expect(summary).toContain('**Not verified:**');
  });

  it('caps the listed observations and counts the earlier ones', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ tool: `read${i}`, ok: true }));
    const appendix = observedAppendix({ ...input, observations: many });
    expect(appendix).toContain('…and 4 earlier steps');
    expect(appendix).not.toContain('read0');
    expect(appendix).toContain('read11');
  });
});

describe('labelPartialSummary', () => {
  it('prepends the partial label and appends the appendix when the model omitted both', () => {
    const summary = labelPartialSummary('The cheapest result was the second one.', input);
    expect(summary.startsWith('**Partial result —')).toBe(true);
    expect(summary).toContain('The cheapest result was the second one.');
    expect(summary).toContain('**Observed before stopping**');
    expect(summary).toContain('**Not verified:**');
  });

  it('keeps the model summary as-is when it already labels and separates', () => {
    const own = '**Partial result.**\n\nVerified: the price. Not verified: delivery.';
    expect(labelPartialSummary(own, input)).toBe(own);
  });
});

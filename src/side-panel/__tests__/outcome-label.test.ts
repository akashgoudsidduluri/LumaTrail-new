import { describe, expect, it } from 'vitest';
import { outcomeLabelKey } from '../outcome-label';
import { INITIAL, reduce } from '../state';
import en from '@src/ui/locales/en.json';

describe('outcome labels (.31 P2-01)', () => {
  it('partial never announces Done', () => {
    expect(outcomeLabelKey('done', 'partial')).toBe('status.unconfirmed');
    expect(en[outcomeLabelKey('done', 'partial')]).toBe('Unconfirmed');
    expect(outcomeLabelKey('done', undefined)).toBe('status.unconfirmed');
    expect(outcomeLabelKey('failed', 'failed')).toBe('status.unconfirmed');
    expect(outcomeLabelKey('interrupted')).toBe('status.unconfirmed');
  });
  it('Answer / Verified / Needs you / Stopped', () => {
    expect(en[outcomeLabelKey('done', 'answered')]).toBe('Answer');
    expect(en[outcomeLabelKey('done', 'success')]).toBe('Verified');
    expect(en[outcomeLabelKey('awaiting_user')]).toBe('Needs you');
    expect(en[outcomeLabelKey('stopped')]).toBe('Stopped');
    expect(en[outcomeLabelKey('capped')]).toBe('Stopped');
  });
  it('panel state carries outcome from run_status and snapshot', () => {
    const s = reduce(INITIAL, { type: 'run_status', status: 'done', outcome: 'partial' } as never);
    expect(s.outcome).toBe('partial');
    expect(outcomeLabelKey(s.status, s.outcome)).toBe('status.unconfirmed');
    const running = reduce(s, { type: 'run_status', status: 'running' } as never);
    expect(running.outcome).toBeUndefined();
  });
});

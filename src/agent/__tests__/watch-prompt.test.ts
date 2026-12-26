import { describe, expect, it } from 'vitest';
import { agentSystemPrompt } from '../prompt';
import { WATCH_TOOL } from '../watch-tools';
import { WATCH_CONDITION_KINDS } from '@src/lumatrail/watch';

describe('watch prompt + schema match the implemented engine', () => {
  it('prompt guidance appears with the watch tool, absent without it', () => {
    const withWatch = agentSystemPrompt({ tools: ['watch'] });
    expect(withWatch).toContain('never send user to Settings');
    expect(withWatch).toContain('never assume price');
    expect(withWatch).toContain('omit url=active tab');
    expect(agentSystemPrompt({ tools: ['snapshot'] })).not.toContain('chat watches');
  });
  it('schema advertises only implemented enums, with bounds fields', () => {
    const props = (WATCH_TOOL.parameters as { properties: Record<string, { enum?: string[] }> }).properties;
    expect(props.action.enum).toEqual(['create', 'list', 'update', 'pause', 'resume', 'delete', 'check']);
    expect(props.conditionKind.enum).toEqual([...WATCH_CONDITION_KINDS]);
    // Single-value fields (page/static/notify) are omitted, not advertised.
    expect(props.sourceKind).toBeUndefined();
    expect(props.render).toBeUndefined();
    expect(props.onTrigger).toBeUndefined();
    for (const field of [
      'intervalMinutes',
      'lifetimeDays',
      'maxRuns',
      'extract',
      'selector',
      'conditions',
      'count',
      'windowHours',
    ])
      expect(props[field], field).toBeDefined();
    const serialized = JSON.stringify(WATCH_TOOL.parameters);
    for (const unbuilt of ['email', 'clock', 'browser', 'agent', '"open"']) expect(serialized).not.toContain(unbuilt);
  });
});

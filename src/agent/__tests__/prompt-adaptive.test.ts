// Adaptive-control guidance in the agent prompt (spec §3 adaptive-choice table): the model chooses from live
// evidence; permission, secret and verification rules stay in code.
import { describe, expect, it } from 'vitest';
import { agentSystemPrompt } from '../prompt';

describe('adaptive control prompt guidance', () => {
  const prompt = agentSystemPrompt({ tools: ['snapshot', 'click', 'scroll', 'ask_user', 'done'] });

  it('covers virtual dropdowns: expand, observe, choose in the popup, verify value and closed state', () => {
    expect(prompt).toContain('dropdown or combobox that opens a popup list');
    expect(prompt).toContain('verify the control shows the chosen value and the popup has closed');
  });

  it('covers long/virtualized lists: bounded scroll, dedupe stable records, partial coverage', () => {
    expect(prompt).toContain('bounded increments');
    expect(prompt).toContain('deduplicate records by their stable text');
    expect(prompt).toContain('never present the rendered window as the whole list');
  });

  it('covers canvas/unlabeled widgets: no position guessing, screenshot only if permitted, else ask_user', () => {
    expect(prompt).toContain('Canvas regions and controls with no accessible name');
    expect(prompt).toContain('Do not guess what they do or click by position');
    expect(prompt).toContain('ask_user, kind "takeover"');
  });
});

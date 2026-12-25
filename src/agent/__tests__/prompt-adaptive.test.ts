// Adaptive-control guidance in the agent prompt (spec §3 adaptive-choice table): the model chooses from live
// evidence; permission, secret and verification rules stay in code.
import { describe, expect, it } from 'vitest';
import { agentSystemPrompt } from '../prompt';

describe('adaptive control prompt guidance', () => {
  const prompt = agentSystemPrompt({ tools: ['snapshot', 'click', 'scroll', 'ask_user', 'done'] });

  it('covers virtual dropdowns: expand, observe, choose in the popup, verify value and closed state', () => {
    expect(prompt).toContain('Dropdowns: expand, observe');
    expect(prompt).toContain('verify value + popup closed');
  });

  it('covers long/virtualized lists: bounded scroll, dedupe stable records, partial coverage', () => {
    expect(prompt).toContain('Scroll bounded');
    expect(prompt).toContain('deduplicate');
    expect(prompt).toContain('report partial coverage honestly');
  });

  it('covers canvas/unlabeled widgets: no position guessing, screenshot only if permitted, else ask_user', () => {
    expect(prompt).toContain('Canvas/unlabeled controls');
    expect(prompt).toContain('never guess/click by position');
    expect(prompt).toContain('ask_user takeover');
  });
});

describe('profile name in the system prompt', () => {
  it('is present only when the caller passes it (grant includes profile)', () => {
    expect(agentSystemPrompt({ tools: [], profileName: 'Akash' })).toContain(
      "The user's name / preferred address is Akash.",
    );
    expect(agentSystemPrompt({ tools: [] })).not.toContain('preferred address');
    expect(agentSystemPrompt({ tools: [], profileName: '  ' })).not.toContain('preferred address');
  });
});

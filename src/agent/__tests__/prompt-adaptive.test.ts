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

describe('compact small-window profile (.24)', () => {
  it('fixed prompt+tools fit a 12,288-token window hard limit with room for Hi', async () => {
    const { toolsForRun } = await import('../tools');
    const { agentSystemPrompt } = await import('../prompt');
    const tools = toolsForRun({ vision: false, compact: true });
    const system = agentSystemPrompt({ tools: tools.map(t => t.name), compact: true });
    const fixedChars = system.length + JSON.stringify(tools.map(t => [t.name, t.description, t.parameters])).length;
    // hardLimit(12288) = 12288 - 3072 = 9216 tokens ≈ 36,864 chars at 4/token.
    expect(fixedChars).toBeLessThan(30_000);
    expect(tools.map(t => t.name)).toContain('snapshot');
    expect(tools.map(t => t.name)).not.toContain('watch');
    expect(tools.map(t => t.name)).not.toContain('gmail_search');
  });
});

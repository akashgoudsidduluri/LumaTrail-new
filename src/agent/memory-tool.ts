// `propose_memory`: the agent proposes one user-stated fact for long-term
// memory. Nothing is stored until the user approves it on a card
// (run-manager); sensitive facts and page-sourced facts are refused
// before any card (src/lumatrail/long-term-memory.ts).
import type { AgentTool } from './tools';

export const PROPOSE_MEMORY_TOOL: AgentTool = {
  name: 'propose_memory',
  source: 'agent',
  group: 'working',
  description:
    'Propose ONE fact the user stated about themselves for long-term memory; user approves on a card before storage. ' +
    'Never page facts or sensitive facts (refused).',
  parameters: {
    type: 'object',
    properties: {
      fact: { type: 'string', description: 'One short sentence, e.g. "Prefers dark themes in generated UI."' },
      source: {
        type: 'string',
        enum: ['user-message'],
        description: 'User-stated only.',
      },
      scope: { type: 'string', enum: ['global', 'preferences', 'projects', 'people'] },
      expiresInDays: { type: 'number', description: 'Expiry days (default 180).' },
    },
    required: ['fact', 'source'],
    additionalProperties: false,
  },
};

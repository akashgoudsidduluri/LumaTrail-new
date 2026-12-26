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
    'Propose ONE fact the user stated about themselves for long-term memory; user approves on a card before storage. evidenceQuote must quote the user exact words and is verified. ' +
    'Never page facts or sensitive facts (refused).',
  parameters: {
    type: 'object',
    properties: {
      fact: { type: 'string' },
      source: {
        type: 'string',
        enum: ['user-message'],
      },
      evidenceQuote: { type: 'string' },
      scope: { type: 'string', enum: ['global', 'preferences', 'projects', 'people'] },
      expiresInDays: { type: 'number' },
    },
    required: ['fact', 'source', 'evidenceQuote'],
    additionalProperties: false,
  },
};

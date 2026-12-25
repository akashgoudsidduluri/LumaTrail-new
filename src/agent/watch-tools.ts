// Chat-first watches: user asks in natural language ("watch this price
// below 6000", "pause my watch"), model calls this, creation needs the
// confirm card in panel (run-manager). One tool to keep 16k list lean.
import type { AgentTool } from './tools';

export const WATCH_TOOL: AgentTool = {
  name: 'watch',
  source: 'agent',
  group: 'working',
  description: 'Chat watches: create/list/pause/resume/delete; omit url=current tab.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['create', 'list', 'pause', 'resume', 'delete'] },
      idOrName: { type: 'string' },
      name: { type: 'string' },
      url: { type: 'string' },
      conditionKind: { type: 'string', enum: ['price-below', 'text-contains', 'text-changes'] },
      threshold: { type: 'number' },
      text: { type: 'string' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

export const WATCH_TOOLS = [WATCH_TOOL];

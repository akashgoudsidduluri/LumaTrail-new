// `calendar_freebusy`: Google Calendar busy/free only. Result carries busy
// blocks, never titles/attendees/notes. Requires the consent card's
// calendar box; unconfigured/unconnected states are honest errors.
import type { AgentTool } from './tools';

export const CALENDAR_FREEBUSY_TOOL: AgentTool = {
  name: 'calendar_freebusy',
  source: 'agent',
  group: 'working',
  description: 'Calendar busy/free only.',
  parameters: {
    type: 'object',
    properties: {
      start: { type: 'string' },
      end: { type: 'string' },
    },
    required: ['start', 'end'],
    additionalProperties: false,
  },
};

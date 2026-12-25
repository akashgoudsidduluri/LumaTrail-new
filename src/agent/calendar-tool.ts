// `calendar_freebusy`: Google Calendar busy/free only. Result carries busy
// blocks, never titles/attendees/notes. Requires the consent card's
// calendar box; unconfigured/unconnected states are honest errors.
import type { AgentTool } from './tools';

export const CALENDAR_FREEBUSY_TOOL: AgentTool = {
  name: 'calendar_freebusy',
  source: 'agent',
  group: 'working',
  description: 'Google Calendar busy/free between ISO times (max 31d); busy blocks only.',
  parameters: {
    type: 'object',
    properties: {
      start: { type: 'string', description: 'ISO start' },
      end: { type: 'string', description: 'ISO end' },
    },
    required: ['start', 'end'],
    additionalProperties: false,
  },
};

// Chat-first generic watches (.21 EPIC 1): user asks in natural language
// ("watch this price below 6000", "tell me when the terms change", "pause
// my watch"), model calls this; create/update/delete/pause need the confirm
// card in panel (run-manager) and manual check is rate-limited. Only implemented capabilities are advertised (page
// source, static fetch, notify — the only values, so no enum fields for
// them; that also keeps the 16k tool budget). No email/clock/agent enums.
import { WATCH_CONDITION_KINDS } from '@src/lumatrail/watch';
import type { AgentTool } from './tools';

const CONDITION_KINDS = [...WATCH_CONDITION_KINDS];
const EXTRACTS = ['auto', 'price', 'number', 'text', 'list', 'value', 'http-status'];

export const WATCH_TOOL: AgentTool = {
  name: 'watch',
  source: 'agent',
  group: 'working',
  description:
    'Watches in chat: create/list/update/pause/resume/delete/check. Omit url=active tab. ' +
    'Never assume price without price words; price-below needs currency (ISO, e.g. INR) — ask user if unstated, never assume. No condition = ask. Bounds 15m-7d/1-30d/1-500. Public pages only (private/local refused).',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['create', 'list', 'update', 'pause', 'resume', 'delete', 'check'] },
      idOrName: { type: 'string' },
      name: { type: 'string' },
      url: { type: 'string' },
      extract: { type: 'string', enum: EXTRACTS },
      selector: { type: 'string' },
      conditionKind: { type: 'string', enum: CONDITION_KINDS },
      threshold: { type: 'number' },
      currency: { type: 'string' },
      text: { type: 'string' },
      count: { type: 'number' },
      conditions: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            conditionKind: { type: 'string' },
            threshold: { type: 'number' },
            currency: { type: 'string' },
            text: { type: 'string' },
            count: { type: 'number' },
            extract: { type: 'string' },
            selector: { type: 'string' },
          },
          required: ['conditionKind'],
          additionalProperties: false,
        },
      },
      windowHours: { type: 'number' },
      intervalMinutes: { type: 'number' },
      lifetimeDays: { type: 'number' },
      maxRuns: { type: 'number' },
    },
    required: ['action'],
    additionalProperties: false,
  },
};

export const WATCH_TOOLS = [WATCH_TOOL];

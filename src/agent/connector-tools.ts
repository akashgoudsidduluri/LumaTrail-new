import type { AgentTool } from './tools';
const t = (name: string, description: string, props: Record<string, unknown>, required: string[]): AgentTool => ({
  name,
  source: 'agent',
  group: 'working',
  description,
  parameters: { type: 'object', properties: props, required, additionalProperties: false },
});
export const CONNECTOR_TOOLS: AgentTool[] = [
  t(
    'gmail_search',
    'Gmail search, metadata results only (subject/from/date/snippet, bodies never fetched); gmail consent.',
    { query: { type: 'string' } },
    ['query'],
  ),
  t('drive_search', 'Drive metadata search; drive consent.', { query: { type: 'string' } }, ['query']),
  t('drive_read', 'Read Drive file id; drive consent.', { fileId: { type: 'string' } }, ['fileId']),
  t('github_repo', 'GitHub repo+README; github consent.', { owner: { type: 'string' }, repo: { type: 'string' } }, [
    'owner',
    'repo',
  ]),
];

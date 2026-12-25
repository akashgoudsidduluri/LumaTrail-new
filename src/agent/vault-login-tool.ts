// `vault_login` / `vault_logout`: the model asks the extension to sign in
// or out on a tab using a vault login. Credentials never enter the model
// context — the extension fills them directly after the user's approval
// (or automatically only when that login's permission is "auto"), and the
// model receives a status only. OTP/CAPTCHA remain the user's step.
import type { AgentTool } from './tools';

export const VAULT_LOGIN_TOOL: AgentTool = {
  name: 'vault_login',
  source: 'agent',
  group: 'working',
  description: 'Sign in with a saved vault login for this exact site; extension fills it, you never see it.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number' },
    },
    additionalProperties: false,
  },
};

export const VAULT_LOGOUT_TOOL: AgentTool = {
  name: 'vault_logout',
  source: 'agent',
  group: 'working',
  description: 'Sign out on a tab after user approval; verifies signed-out state.',
  parameters: {
    type: 'object',
    properties: {
      tabId: { type: 'number' },
    },
    additionalProperties: false,
  },
};

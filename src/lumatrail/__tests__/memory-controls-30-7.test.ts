// .30.7 P0-01/P2-02: captured page content is not user writing, and a
// principal switch is detectable from the sync-config change alone
// (the signal Settings remounts on — no focus, no key count).
import { describe, expect, it } from 'vitest';
import { stripCapturedContent, userFactsFromEntries } from '../memory-controls';
import { principalSwitch } from '@src/store/principal';

describe('captured content labelling', () => {
  it('strips page-content blocks and app notes from user text', () => {
    const text =
      'Project Amber notes\n[LumaTrail note: the user selected this text on the page]\n<<<page-content abc site=example.com>>>\nSecret page words\n<<<end-page-content abc>>>';
    const cleaned = stripCapturedContent(text);
    expect(cleaned).toContain('Project Amber notes');
    expect(cleaned).not.toContain('Secret page words');
    expect(cleaned).not.toContain('page-content');
  });
  it('excludes attached parts from user facts', () => {
    const facts = userFactsFromEntries([
      {
        type: 'message',
        message: {
          role: 'user',
          parts: [
            { type: 'text', text: 'my own words' },
            { type: 'text', text: 'captured page text', attached: { kind: 'outline' } },
          ],
        },
      },
    ]);
    expect(facts).toEqual(['my own words']);
  });
});

describe('principal switch signal', () => {
  const cfg = (email: string, id: string) => ({
    token: 't',
    serverUrl: 'https://sync.example',
    email,
    tokenServerUrl: 'https://sync.example',
    tokenEmail: email,
    principalId: id,
    tokenPrincipalId: id,
  });
  it('A to B, sign-out and sign-in are switches; same account is not', () => {
    expect(principalSwitch(cfg('a@example.test', 'acct-a-1234'), cfg('b@example.test', 'acct-b-1234'))).toBe(true);
    expect(principalSwitch(cfg('a@example.test', 'acct-a-1234'), undefined)).toBe(true);
    expect(principalSwitch(undefined, cfg('b@example.test', 'acct-b-1234'))).toBe(true);
    expect(principalSwitch(cfg('a@example.test', 'acct-a-1234'), cfg('a@example.test', 'acct-a-1234'))).toBe(false);
  });
});

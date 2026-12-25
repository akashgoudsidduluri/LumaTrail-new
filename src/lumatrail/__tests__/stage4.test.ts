import { describe, expect, it } from 'vitest';
import {
  activeMemoryFacts,
  checkMemoryProposal,
  exportMemoryFacts,
  memoryPromptBlock,
  newMemoryFact,
  sensitiveMemoryCategory,
} from '../long-term-memory';
import { connectorById, connectorGrantCovers, connectorState } from '../connectors';
import { buildConsentProposal, rememberedGrantCovers, validateRememberedGrant } from '../provider-consent';
import type { ProviderGrant } from '../provider-consent';

const NOW = 1_800_000_000_000;

describe('long-term memory proposals', () => {
  it('accepts a user-stated preference with scope and bounded expiry', () => {
    const check = checkMemoryProposal({ fact: 'Prefers dark themes.', source: 'user-message', scope: 'preferences' });
    expect(check.ok).toBe(true);
    if (check.ok) {
      const fact = newMemoryFact(check, { now: NOW, conversationId: 'c1' });
      expect(fact.expiresAt).toBeGreaterThan(NOW);
      expect(fact.source).toBe('user-message');
      expect(memoryPromptBlock([fact])).toContain('Prefers dark themes.');
    }
  });

  it('refuses page-sourced facts: page content is never auto-memorized', () => {
    const check = checkMemoryProposal({ fact: 'The site says the user likes X.', source: 'page' });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toContain('never memorized');
  });

  it.each([
    ['My password is hunter2', 'credential'],
    ['My OTP is 482910', 'one-time-code'],
    ['Credit card number on file', 'payment'],
    ['Aadhaar number is with me', 'government-id'],
    ['Diagnosed with diabetes', 'health'],
    ['Salary is 50000', 'finances'],
    ['Mail me at a@example.com', 'personal-identifier'],
  ])('refuses sensitive fact %s', (fact, category) => {
    expect(sensitiveMemoryCategory(fact)).toBe(category);
    expect(checkMemoryProposal({ fact, source: 'user-message' }).ok).toBe(false);
  });

  it('drops expired, sensitive and malformed stored facts on read', () => {
    const good = newMemoryFact(
      { text: 'Works on LumaTrail.', source: 'user-entered', scope: 'projects', ttlMs: 86_400_000 },
      { now: NOW },
    );
    const expired = { ...good, id: 'old', expiresAt: NOW - 1 };
    const sensitive = { ...good, id: 'bad', text: 'My password is x' };
    const facts = activeMemoryFacts([good, expired, sensitive, null, { id: 3 }], NOW);
    expect(facts.map(f => f.id)).toEqual([good.id]);
    expect(exportMemoryFacts(facts, 'build-test')).toContain('Works on LumaTrail.');
  });
});

describe('connector registry', () => {
  it('calendar is availability-only and disabled without an OAuth client; gmail/drive/github available BYO', () => {
    const calendar = connectorById('calendar')!;
    expect(calendar.scopes).toEqual(['https://www.googleapis.com/auth/calendar.freebusy']);
    expect(calendar.state).toBe('available'); // bring-your-own client; unconfigured until user adds one
    expect(connectorState(calendar, false)).toBe('disabled-no-oauth-client');
    expect(connectorById('gmail')!.state).toBe('available');
    expect(connectorById('drive')!.state).toBe('available');
    expect(connectorById('github')!.state).toBe('available');
    expect(connectorState(calendar, true)).toBe('available');
  });

  it('grants cover only the exact connector and exact scopes, unexpired', () => {
    const grant = {
      connectorId: 'calendar' as const,
      scopes: ['https://www.googleapis.com/auth/calendar.freebusy'],
      decidedAt: NOW,
      expiresAt: NOW + 86_400_000,
    };
    expect(connectorGrantCovers(grant, 'calendar', ['https://www.googleapis.com/auth/calendar.freebusy'], NOW)).toBe(true);
    expect(connectorGrantCovers(grant, 'gmail', ['https://www.googleapis.com/auth/gmail.metadata'], NOW)).toBe(false);
    expect(connectorGrantCovers(grant, 'calendar', ['https://www.googleapis.com/auth/calendar.freebusy', 'calendar.events'], NOW)).toBe(
      false,
    );
    expect(connectorGrantCovers({ ...grant, expiresAt: NOW - 1 }, 'calendar', grant.scopes, NOW)).toBe(false);
    expect(connectorGrantCovers(null, 'calendar', grant.scopes, NOW)).toBe(false);
  });
});

describe('memory consent category', () => {
  const proposal = (present: string[]) =>
    buildConsentProposal({
      providerId: 'p1',
      providerName: 'P',
      kind: 'openai-compatible',
      model: 'm1',
      baseUrl: 'https://api.example.com/v1',
      present: present as never,
    });

  it('memory is offered only when approved facts are present', () => {
    expect(proposal([]).optional).not.toContain('memory');
    expect(proposal(['memory']).optional).toContain('memory');
    expect(proposal(['memory']).present).toContain('memory');
  });

  it('a remembered grant without memory re-asks when facts appear; with memory it covers', () => {
    const base: ProviderGrant = {
      providerId: 'p1',
      model: 'm1',
      origin: 'https://api.example.com',
      endpoint: 'openai-compatible https://api.example.com/v1',
      dataClasses: ['goal', 'messages', 'observations', 'tool-errors'],
      screenshotsAllowed: false,
      decidedAt: NOW,
      expiresAt: NOW + 86_400_000,
      remembered: true,
    };
    expect(rememberedGrantCovers(base, proposal(['memory']), { now: NOW })).toBe(false);
    const withMemory = { ...base, dataClasses: [...base.dataClasses, 'memory' as const] };
    expect(rememberedGrantCovers(withMemory, proposal(['memory']), { now: NOW })).toBe(true);
    expect(validateRememberedGrant(withMemory, NOW)?.dataClasses).toContain('memory');
  });
});

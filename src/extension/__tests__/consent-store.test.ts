import { describe, expect, it } from 'vitest';
import { createRememberedConsentStore } from '../consent-store';
import {
  buildConsentProposal,
  ConsentGate,
  REMEMBERED_CONSENT_MS,
  validateRememberedGrant,
} from '@src/lumatrail/provider-consent';
import { REMEMBERED_CONSENT_KEY } from '@src/store/consent';

function fakeStorage(initial: Record<string, unknown> = {}) {
  const data = { ...initial };
  return {
    data,
    get: async (key: string) => ({ [key]: data[key] }),
    set: async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    },
  };
}

const NOW = 1_800_000_000_000;
function proposal(extra: object = {}) {
  return buildConsentProposal({
    providerId: 'prov-a',
    providerName: 'Provider A',
    kind: 'openai-compatible',
    model: 'model-a',
    baseUrl: 'https://a.example.com/v1',
    present: [],
    screenshotsOffered: true,
    ...extra,
  });
}
function rememberedGrant(extra: object = {}, decision: object = {}) {
  const gate = new ConsentGate();
  return gate.decide(
    proposal(extra),
    { outcome: 'allow', categories: [], screenshots: false, remember: true, ...decision },
    NOW,
  )!;
}

describe('remembered consent store (30-day expiry, compromise)', () => {
  it('decide(remember) expires in 30 days; per-run stays 30 minutes', () => {
    const grant = rememberedGrant();
    expect(grant.remembered).toBe(true);
    expect(grant.expiresAt).toBe(NOW + REMEMBERED_CONSENT_MS);
    const gate = new ConsentGate();
    const runGrant = gate.decide(proposal(), { outcome: 'allow', categories: [], screenshots: false }, NOW)!;
    expect(runGrant.remembered).toBe(false);
    expect(runGrant.expiresAt - runGrant.decidedAt).toBe(30 * 60_000);
  });

  it('saved grant covers a matching later proposal; changed binding does not', async () => {
    const store = createRememberedConsentStore(fakeStorage());
    await store.save(rememberedGrant());
    expect(await store.find(proposal(), { now: NOW + 60_000 })).not.toBeNull();
    // Provider, model, destination, endpoint path changes all ask again.
    expect(await store.find(proposal({ providerId: 'prov-b' }), { now: NOW })).toBeNull();
    expect(await store.find(proposal({ model: 'model-z' }), { now: NOW })).toBeNull();
    expect(await store.find(proposal({ baseUrl: 'https://b.example.com/v1' }), { now: NOW })).toBeNull();
    expect(await store.find(proposal({ baseUrl: 'https://a.example.com/other' }), { now: NOW })).toBeNull();
    expect(await store.find(proposal({ kind: 'ollama' }), { now: NOW })).toBeNull();
  });

  it('finite expiry: covers within 30 days, re-asks after; legacy no-expiry migrates', async () => {
    const storage = fakeStorage();
    const store = createRememberedConsentStore(storage);
    await store.save(rememberedGrant());
    const day29 = NOW + 29 * 24 * 60 * 60_000;
    const day31 = NOW + 31 * 24 * 60 * 60_000;
    expect(await store.find(proposal(), { now: day29 })).not.toBeNull();
    expect(await store.find(proposal(), { now: day31 })).toBeNull();
    expect(await store.list(day31)).toHaveLength(0);
    // Legacy expiresAt:0 record migrates to decidedAt+30d, never indefinite.
    const legacy = { ...rememberedGrant(), expiresAt: 0, dataClasses: [...rememberedGrant().dataClasses] };
    expect(validateRememberedGrant(legacy, day29)?.expiresAt).toBe(NOW + REMEMBERED_CONSENT_MS);
    expect(validateRememberedGrant(legacy, day31)).toBeNull();
  });

  it('revoke deletes the grant; the next proposal asks again', async () => {
    const store = createRememberedConsentStore(fakeStorage());
    const grant = rememberedGrant();
    await store.save(grant);
    await store.revoke(grant);
    expect(await store.find(proposal(), { now: NOW })).toBeNull();
    await store.save(grant);
    await store.revokeAll();
    expect(await store.list(NOW)).toEqual([]);
  });

  it('scope: unchecked categories stay excluded; present attachments ask again', async () => {
    const store = createRememberedConsentStore(fakeStorage());
    await store.save(rememberedGrant());
    // Prior history present but not granted: excluded, no card, no widening.
    expect(await store.find(proposal({ present: ['prior-history'] }), { now: NOW })).not.toBeNull();
    // Attachments explicitly present but not granted: fresh card.
    expect(await store.find(proposal({ present: ['attachments'] }), { now: NOW })).toBeNull();
    // requirePresent (compaction / mid-run widening): any uncovered asks.
    expect(await store.find(proposal({ present: ['prior-history'] }), { now: NOW, requirePresent: true })).toBeNull();
    expect(await store.find(proposal({ present: ['screenshots'] }), { now: NOW, requirePresent: true })).toBeNull();
  });

  it('checked boxes are part of the binding and remembered exactly', async () => {
    const store = createRememberedConsentStore(fakeStorage());
    await store.save(rememberedGrant({}, { categories: ['prior-history', 'attachments'], screenshots: true }));
    const found = await store.find(proposal({ present: ['prior-history', 'attachments', 'screenshots'] }), {
      now: NOW,
      requirePresent: true,
    });
    expect(found?.dataClasses).toContain('prior-history');
    expect(found?.dataClasses).toContain('attachments');
    expect(found?.screenshotsAllowed).toBe(true);
  });

  it('malformed or tampered stored records are dropped, never trusted', async () => {
    const good = { ...rememberedGrant(), dataClasses: [...rememberedGrant().dataClasses] };
    const storage = fakeStorage({
      [REMEMBERED_CONSENT_KEY]: [
        good,
        { ...good, remembered: false },
        { ...good, expiresAt: NOW - 1000 },
        { ...good, origin: 'https://evil.example.com' },
        { ...good, dataClasses: ['goal'] },
        { ...good, dataClasses: [...good.dataClasses, 'memory', 'bogus'] },
        'junk',
        null,
      ],
    });
    const store = createRememberedConsentStore(storage);
    const grants = await store.list(NOW);
    // The memory+bogus record is invalid as a whole; only the good one stays.
    expect(grants).toHaveLength(1);
    expect(validateRememberedGrant({ ...good, decidedAt: NOW + 1000 }, NOW)).toBeNull();
  });

  it('adopt seeds a fresh gate within 30 days, refuses after expiry', () => {
    const grant = rememberedGrant();
    const gate = new ConsentGate();
    expect(gate.adopt(grant, NOW + 1000)).toBe(true);
    expect(gate.state).toBe('approved');
    const expired = new ConsentGate();
    expect(expired.adopt(grant, NOW + REMEMBERED_CONSENT_MS + 1)).toBe(false);
    expect(expired.state).toBe('undecided');
    const perRun = new ConsentGate().decide(proposal(), { outcome: 'allow', categories: [], screenshots: false }, NOW)!;
    expect(new ConsentGate().adopt(perRun, NOW)).toBe(false);
  });

  it('saving replaces the same binding instead of stacking grants', async () => {
    const store = createRememberedConsentStore(fakeStorage());
    await store.save(rememberedGrant());
    await store.save(rememberedGrant({}, { categories: ['attachments'] }));
    const grants = await store.list(NOW);
    expect(grants).toHaveLength(1);
    expect(grants[0].dataClasses).toContain('attachments');
  });
});

it('connector access is one run only even if a view asks to remember it (.28 A2)', async () => {
  for (const category of ['gmail', 'drive', 'github', 'calendar']) {
    const grant = rememberedGrant({ present: [category] }, { categories: [category] });
    expect(grant.dataClasses).toContain(category);
    expect(grant.remembered).toBe(false);
    expect(grant.expiresAt - NOW).toBe(30 * 60_000);
    const storage = fakeStorage({ [REMEMBERED_CONSENT_KEY]: [{ ...grant, remembered: true }] });
    const store = createRememberedConsentStore(storage);
    await store.save(grant);
    expect(await store.list(NOW)).toEqual([]);
    expect(storage.data[REMEMBERED_CONSENT_KEY]).toEqual([]);
  }
});

it('disconnected connectors are not offered; unchecked categories are not granted (.28 A2)', () => {
  expect(proposal().optional).not.toContain('gmail');
  expect(proposal().optional).not.toContain('drive');
  expect(proposal().optional).not.toContain('github');
  expect(proposal().optional).not.toContain('calendar');
  const p = proposal({ present: ['gmail', 'drive', 'github', 'calendar', 'memory'] });
  expect(p.optional).toEqual(expect.arrayContaining(['gmail', 'drive', 'github', 'calendar', 'memory']));
  const gate = new ConsentGate();
  const grant = gate.decide(p, { outcome: 'allow', categories: ['memory'], screenshots: false, remember: true }, NOW)!;
  for (const c of ['gmail', 'drive', 'github', 'calendar', 'attachments', 'prior-history'])
    expect(grant.dataClasses).not.toContain(c);
  expect(grant.dataClasses).toContain('memory');
  // A category never offered cannot be granted even if a view sends it.
  const gate2 = new ConsentGate();
  const grant2 = gate2.decide(
    proposal(),
    { outcome: 'allow', categories: ['gmail', 'unknown' as never], screenshots: false },
    NOW,
  )!;
  expect(grant2.dataClasses).not.toContain('gmail');
});

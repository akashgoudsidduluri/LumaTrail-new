import { describe, expect, it } from 'vitest';
import { createRememberedConsentStore } from '../consent-store';
import {
  buildConsentProposal,
  ConsentGate,
  NO_EXPIRY,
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

describe('remembered consent store (no time expiry)', () => {
  it('decide(remember) has no expiry; per-run stays 30 minutes', () => {
    const grant = rememberedGrant();
    expect(grant.remembered).toBe(true);
    expect(grant.expiresAt).toBe(NO_EXPIRY);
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

  it('no time expiry: grant still covers years later, until revoked or changed', async () => {
    const storage = fakeStorage();
    const store = createRememberedConsentStore(storage);
    await store.save(rememberedGrant());
    const yearsLater = NOW + 5 * 365 * 24 * 60 * 60_000;
    expect(await store.find(proposal(), { now: yearsLater })).not.toBeNull();
    expect(await store.list(yearsLater)).toHaveLength(1);
    // Binding change still asks again, however old the grant is.
    expect(await store.find(proposal({ model: 'model-z' }), { now: yearsLater })).toBeNull();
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
    expect(
      await store.find(proposal({ present: ['prior-history'] }), { now: NOW, requirePresent: true }),
    ).toBeNull();
    expect(
      await store.find(proposal({ present: ['screenshots'] }), { now: NOW, requirePresent: true }),
    ).toBeNull();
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

  it('adopt seeds a fresh gate from a remembered grant at any later time', () => {
    const grant = rememberedGrant();
    const gate = new ConsentGate();
    expect(gate.adopt(grant, NOW + 1000)).toBe(true);
    expect(gate.state).toBe('approved');
    const yearsLater = new ConsentGate();
    expect(yearsLater.adopt(grant, NOW + 5 * 365 * 24 * 60 * 60_000)).toBe(true);
    expect(yearsLater.state).toBe('approved');
    const perRun = new ConsentGate().decide(
      proposal(),
      { outcome: 'allow', categories: [], screenshots: false },
      NOW,
    )!;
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

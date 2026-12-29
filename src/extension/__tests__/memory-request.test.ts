import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// .31 P1-08: clean local profile, first manually added fact.
// Reads never mint; explicit prepare-write initializes ownership
// before binding; a stale local-only add is still rejected; B blank.
const data: Record<string, unknown> = {};
const area = (bag: Record<string, unknown>) => ({
  get: vi.fn(async (keys: string | string[] | null) => {
    if (keys === null) return { ...bag };
    const list = Array.isArray(keys) ? keys : [keys];
    return Object.fromEntries(list.filter(k => k in bag).map(k => [k, structuredClone(bag[k])]));
  }),
  set: vi.fn(async (items: Record<string, unknown>) => void Object.assign(bag, structuredClone(items))),
  remove: vi.fn(async (keys: string | string[]) => {
    for (const k of Array.isArray(keys) ? keys : [keys]) delete bag[k];
  }),
  clear: vi.fn(async () => {
    for (const k of Object.keys(bag)) delete bag[k];
  }),
  onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
});

import type * as HandlerModule from '../memory-request';
import type * as PrincipalModule from '@src/store/principal';
type Handler = typeof HandlerModule;
type Principal = typeof PrincipalModule;
let handle: Handler['handleMemoryRequest'];
let forget: Principal['forgetLocalPrincipalCache'];
let display: Principal['principalDisplayName'];
let isInit: Principal['isLocalInitialization'];

const syncConfig = (accountId: string, email: string) => ({
  token: 'synthetic-token',
  serverUrl: 'https://sync.example.com',
  email,
  tokenServerUrl: 'https://sync.example.com',
  tokenEmail: email,
  tokenPrincipalId: accountId,
  principalId: accountId,
});

beforeAll(async () => {
  vi.stubGlobal('chrome', {
    storage: { local: area(data), session: area({}) },
    runtime: { getURL: (p: string) => p, id: 'test-extension' },
  });
  ({ handleMemoryRequest: handle } = await import('../memory-request'));
  const principal = await import('@src/store/principal');
  forget = principal.forgetLocalPrincipalCache;
  display = principal.principalDisplayName;
  isInit = principal.isLocalInitialization;
});
beforeEach(() => {
  for (const k of Object.keys(data)) delete data[k];
  forget();
});

describe('first local fact (.31 P1-08)', () => {
  it('list is side-effect-free; prepare-write mints; bound add saves exactly one', async () => {
    const listed = await handle({ op: 'list' });
    expect(listed.workspace).toBe('local-only');
    expect(listed.facts).toEqual([]);
    expect(data['lt.localPrincipal.v1']).toBeUndefined();

    const prepared = await handle({ op: 'prepare-write' });
    expect(prepared.workspace).toMatch(/^local:/);
    expect(data['lt.localPrincipal.v1']).toBeTruthy();
    expect(isInit(listed.workspace as string, prepared.workspace as string)).toBe(true);

    const added = await handle({
      op: 'add',
      generation: prepared.generation as string,
      workspace: prepared.workspace as string,
      text: 'I enjoy reading about trees',
      scope: 'global',
    });
    expect(added.ok).toBe(true);
    const after = await handle({ op: 'list' });
    expect(after.workspace).toBe(prepared.workspace);
    expect((after.facts as Array<{ text: string }>).map(f => f.text)).toEqual(['I enjoy reading about trees']);
  });

  it('stale local-only binding is still rejected (no silent rebind)', async () => {
    const listed = await handle({ op: 'list' });
    await expect(
      handle({
        op: 'add',
        generation: listed.generation as string,
        workspace: 'local-only',
        text: 'I enjoy reading about trees',
        scope: 'global',
      }),
    ).rejects.toThrow(/different workspace|out of date/i);
    const after = await handle({ op: 'list' });
    expect(after.facts).toEqual([]);
  });

  it('account B sees blank after A/local facts; labels hide raw ids', async () => {
    const prepared = await handle({ op: 'prepare-write' });
    await handle({
      op: 'add',
      generation: prepared.generation as string,
      workspace: prepared.workspace as string,
      text: 'local secret fact',
      scope: 'global',
    });
    data['lt.sync.v1'] = syncConfig('acct-b-12345678', 'b@example.com');
    const bList = await handle({ op: 'list' });
    expect(bList.workspace).toContain('acct:acct-b-12345678');
    expect(bList.facts).toEqual([]);
    expect(isInit(prepared.workspace as string, bList.workspace as string)).toBe(false);
    expect(display(prepared.workspace as string)).not.toMatch(/[0-9a-f]{8}-[0-9a-f-]{20,}/);
    expect(display(bList.workspace as string)).toBe('your signed-in account');
    // Logout back to local: fact still there, exactly once.
    delete data['lt.sync.v1'];
    const back = await handle({ op: 'list' });
    expect((back.facts as unknown[]).length).toBe(1);
  });
});

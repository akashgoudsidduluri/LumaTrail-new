import { describe, expect, it } from 'vitest';
import {
  decryptSyncBlob,
  encryptSyncBlob,
  makeBackup,
  parseBackup,
  parseCategoryPlaintext,
  tombstone,
  validateSyncEnvelope,
} from '../sync';

describe('E2E sync envelopes (synthetic)', () => {
  it('round-trip; ciphertext hides plaintext; wrong passphrase fails', async () => {
    const env = await encryptSyncBlob({
      category: 'memory',
      version: 1,
      deviceId: 'd1',
      passphrase: 'synthetic-passphrase',
      plaintext: 'SECRET FACT',
    });
    expect(JSON.stringify(env)).not.toContain('SECRET FACT');
    expect(await decryptSyncBlob(env, 'synthetic-passphrase')).toBe('SECRET FACT');
    await expect(decryptSyncBlob(env, 'wrong-passphrase')).rejects.toThrow(/wrong passphrase/);
  });
  it('category replay fails (AAD binding)', async () => {
    const env = await encryptSyncBlob({
      category: 'memory',
      version: 1,
      deviceId: 'd1',
      passphrase: 'synthetic-passphrase',
      plaintext: 'x',
    });
    await expect(decryptSyncBlob({ ...env, category: 'settings' }, 'synthetic-passphrase')).rejects.toThrow();
  });
  it('backup parse + tombstone', async () => {
    const env = await encryptSyncBlob({
      category: 'settings',
      version: 2,
      deviceId: 'd1',
      passphrase: 'synthetic-passphrase',
      plaintext: '{}',
    });
    expect(parseBackup(makeBackup([env])).blobs).toHaveLength(1);
    expect(() => parseBackup('{"kind":"other"}')).toThrow();
    await expect(decryptSyncBlob(tombstone('memory', 3, 'd1'), 'synthetic-passphrase')).rejects.toThrow(/Tombstone/);
  });
  it('short passphrase refused', async () => {
    await expect(
      encryptSyncBlob({ category: 'memory', version: 1, deviceId: 'd', passphrase: 'short', plaintext: 'x' }),
    ).rejects.toThrow(/10/);
  });
  it('cross-category replay refused by expected category even with valid AAD', async () => {
    const env = await encryptSyncBlob({
      category: 'history',
      version: 5,
      deviceId: 'd1',
      passphrase: 'synthetic-passphrase',
      plaintext: '{}',
    });
    // Server returns the (valid) history envelope for a settings pull.
    await expect(decryptSyncBlob(env, 'synthetic-passphrase', 'settings')).rejects.toThrow(/category mismatch/);
    expect(() => validateSyncEnvelope(env, 'vault')).toThrow(/cross-category replay/);
    expect(await decryptSyncBlob(env, 'synthetic-passphrase', 'history')).toBe('{}');
  });
  it('envelope schema: junk fields, bad salt/iv/version/tombstone refused', async () => {
    const env = await encryptSyncBlob({
      category: 'memory',
      version: 1,
      deviceId: 'd1',
      passphrase: 'synthetic-passphrase',
      plaintext: 'x',
    });
    expect(() => validateSyncEnvelope({ ...env, extra: 1 })).toThrow(/unknown field/);
    expect(() => validateSyncEnvelope({ ...env, salt: 'c2FsdA==' })).toThrow(/salt/);
    expect(() => validateSyncEnvelope({ ...env, iv: 'aXY=' })).toThrow(/iv/);
    expect(() => validateSyncEnvelope({ ...env, version: 0 })).toThrow(/version/);
    expect(() => validateSyncEnvelope({ ...env, version: 1.5 })).toThrow(/version/);
    expect(() => validateSyncEnvelope({ ...tombstone('memory', 2, 'd1'), ciphertext: env.ciphertext })).toThrow(
      /tombstone/,
    );
    expect(() => parseBackup(makeBackup([env, env]))).toThrow(/duplicate/);
  });
  it('history plaintext allowlist: arbitrary storage keys refused', () => {
    // Legacy shape parses as an explicitly-empty history (0 conversations),
    // so import can report that honestly instead of claiming success.
    expect(parseCategoryPlaintext('history', JSON.stringify({ 'nb.conversations': [] })).data).toMatchObject({
      kind: 'lumatrail-history',
      v: 2,
      conversations: [],
      legacyKeys: 1,
    });
    for (const key of ['lt.sync.v1', 'lt.vault.v1', 'nb.settings', 'nb.conversationEvil', '__proto__'])
      expect(() => parseCategoryPlaintext('history', JSON.stringify({ [key]: { token: 'x' } }))).toThrow(/history/);
    expect(() => parseCategoryPlaintext('history', '[]')).toThrow(/history/);
  });
  it('settings plaintext allowlist: safety switches cannot be synced in', () => {
    const parsed = parseCategoryPlaintext(
      'settings',
      JSON.stringify({
        profileName: 'A',
        theme: 'dark',
        allowRemoteScreenshots: true,
        defaultMode: 'auto',
        analyticsPing: true,
      }),
    );
    expect(parsed.data).toEqual({ profileName: 'A', theme: 'dark' });
    expect(() => parseCategoryPlaintext('settings', JSON.stringify({ theme: 'neon' }))).toThrow(/theme/);
    expect(() => parseCategoryPlaintext('settings', JSON.stringify({ profileName: 42 }))).toThrow(/profileName/);
    expect(() => parseCategoryPlaintext('settings', '[]')).toThrow(/settings/);
  });
  it('memory/vault plaintext schema: cross-category shapes refused', () => {
    expect(() => parseCategoryPlaintext('memory', JSON.stringify({ profileName: 'x' }))).toThrow(/memory/);
    expect(() => parseCategoryPlaintext('memory', JSON.stringify([{ id: '1', text: 'x' }]))).toThrow(/memory/);
    expect(parseCategoryPlaintext('memory', '[]').data).toEqual([]);
    expect(() => parseCategoryPlaintext('vault', '[]')).toThrow(/vault/);
    expect(() =>
      parseCategoryPlaintext(
        'vault',
        JSON.stringify({
          v: 1,
          kdf: 'PBKDF2-SHA-256',
          iterations: 1000,
          salt: 'AAAAAAAAAAAAAAAAAAAAAA==',
          iv: 'AAAAAAAAAAAAAAAA',
          ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAA=',
          entryNames: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      ),
    ).toThrow(/vault/); // weak KDF iterations refused
  });
});

describe('history conflict merge (.25 E)', () => {
  const conv = (leafId: string | null, updatedAt: string) => ({
    id: 'c1',
    title: 'T',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt,
    leafId,
    mode: 'ask',
    tabs: [],
    status: 'idle',
  });
  const entry = (id: string, parentId: string | null) => ({
    id,
    parentId,
    conversationId: 'c1',
    type: 'message',
    at: '2026-01-01T00:00:00Z',
    message: { role: 'user', parts: [{ type: 'text', text: id }] },
  });
  const hist = (conversations: unknown[], entries: unknown[], blobs: unknown[] = []) =>
    JSON.stringify({ kind: 'lumatrail-history', v: 2, conversations, entries, blobs });
  const parse = (t: string) => {
    const r = parseCategoryPlaintext('history', t);
    if (r.category !== 'history') throw new Error('x');
    return r.data;
  };
  it('stale reimport preserves newer local branch and counts conflicts', async () => {
    const { planHistoryMerge } = await import('../sync');
    const local = {
      conversations: [conv('e2', '2026-01-03T00:00:00Z')],
      entries: [entry('e1', null), entry('e2', 'e1')],
      blobs: [],
    };
    const incoming = parse(hist([conv('e1', '2026-01-02T00:00:00Z')], [entry('e1', null)]));
    const plan = planHistoryMerge(local, incoming);
    expect(plan.writeConversations).toEqual([]);
    expect(plan.conflicts).toBe(1);
    expect(plan.unchanged).toBe(1);
    expect(plan.added).toBe(0);
  });
  it('duplicate import reports unchanged, not restored again', async () => {
    const { planHistoryMerge } = await import('../sync');
    const rows = { conversations: [conv('e1', '2026-01-02T00:00:00Z')], entries: [entry('e1', null)], blobs: [] };
    const plan = planHistoryMerge(rows, parse(hist(rows.conversations, rows.entries)));
    expect(plan).toMatchObject({ added: 0, unchanged: 2, conflicts: 0 });
  });
  it('rejects cross-conversation parent, cycle, foreign leaf, missing attachment', () => {
    const c2 = { ...conv(null, '2026-01-02T00:00:00Z'), id: 'c2' };
    expect(() =>
      parse(
        hist(
          [conv('e1', '2026-01-02T00:00:00Z'), c2],
          [entry('e1', null), { ...entry('e2', 'e1'), conversationId: 'c2' }],
        ),
      ),
    ).toThrow(/another conversation/);
    expect(() => parse(hist([conv('e1', '2026-01-02T00:00:00Z')], [entry('e1', 'e2'), entry('e2', 'e1')]))).toThrow(
      /cycle/,
    );
    expect(() => parse(hist([conv('e9', '2026-01-02T00:00:00Z')], [entry('e1', null)]))).toThrow(/leaf is missing/);
    const withAtt = {
      ...entry('e1', null),
      message: {
        role: 'user',
        parts: [{ type: 'attachment', id: 'b1', name: 'a.txt', mimeType: 'text/plain', size: 1 }],
      },
    };
    expect(() => parse(hist([conv('e1', '2026-01-02T00:00:00Z')], [withAtt]))).toThrow(/attachment missing/);
  });
});

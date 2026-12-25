import { describe, expect, it } from 'vitest';
import { decryptSyncBlob, encryptSyncBlob, makeBackup, parseBackup, tombstone } from '../sync';

describe('E2E sync envelopes (synthetic)', () => {
  it('round-trip; ciphertext hides plaintext; wrong passphrase fails', async () => {
    const env = await encryptSyncBlob({ category: 'memory', version: 1, deviceId: 'd1', passphrase: 'synthetic-passphrase', plaintext: 'SECRET FACT' });
    expect(JSON.stringify(env)).not.toContain('SECRET FACT');
    expect(await decryptSyncBlob(env, 'synthetic-passphrase')).toBe('SECRET FACT');
    await expect(decryptSyncBlob(env, 'wrong-passphrase')).rejects.toThrow(/wrong passphrase/);
  });
  it('category replay fails (AAD binding)', async () => {
    const env = await encryptSyncBlob({ category: 'memory', version: 1, deviceId: 'd1', passphrase: 'synthetic-passphrase', plaintext: 'x' });
    await expect(decryptSyncBlob({ ...env, category: 'settings' }, 'synthetic-passphrase')).rejects.toThrow();
  });
  it('backup parse + tombstone', async () => {
    const env = await encryptSyncBlob({ category: 'settings', version: 2, deviceId: 'd1', passphrase: 'synthetic-passphrase', plaintext: '{}' });
    expect(parseBackup(makeBackup([env])).blobs).toHaveLength(1);
    expect(() => parseBackup('{"kind":"other"}')).toThrow();
    await expect(decryptSyncBlob(tombstone('memory', 3, 'd1'), 'synthetic-passphrase')).rejects.toThrow(/Tombstone/);
  });
  it('short passphrase refused', async () => {
    await expect(encryptSyncBlob({ category: 'memory', version: 1, deviceId: 'd', passphrase: 'short', plaintext: 'x' })).rejects.toThrow(/10/);
  });
});

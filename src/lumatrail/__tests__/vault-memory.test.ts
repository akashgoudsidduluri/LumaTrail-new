import { describe, expect, it, vi } from 'vitest';
import {
  VaultLockedError,
  VaultSession,
  VaultUnlockError,
  decryptVault,
  encryptVault,
  scrubVaultValues,
} from '../vault';
import { exportMemoryRedacted, summarizeConversation, userFactsFromEntries } from '../memory-controls';

const FAST = 1_000; // test-only KDF cost; production default is 600k
const SYNTHETIC = 'synthetic-secret-canary-123';

describe('experimental vault', () => {
  it('round-trips and ciphertext contains no plaintext', async () => {
    const record = await encryptVault(
      'correct horse battery',
      { 'provider:x:apiKey': SYNTHETIC },
      { iterations: FAST },
    );
    expect(record.ciphertext).not.toContain(SYNTHETIC);
    expect(JSON.stringify(record)).not.toContain(SYNTHETIC);
    expect(record.entryNames).toEqual(['provider:x:apiKey']);
    await expect(decryptVault(record, 'correct horse battery')).resolves.toEqual({
      'provider:x:apiKey': SYNTHETIC,
    });
  });
  it('wrong passphrase fails', async () => {
    const record = await encryptVault('right-passphrase', { a: SYNTHETIC }, { iterations: FAST });
    await expect(decryptVault(record, 'wrong-passphrase')).rejects.toBeInstanceOf(VaultUnlockError);
  });
  it('tampered ciphertext fails (AES-GCM auth)', async () => {
    const record = await encryptVault('right-passphrase', { a: SYNTHETIC }, { iterations: FAST });
    const tampered = { ...record, ciphertext: record.ciphertext.replace(/.$/, c => (c === 'A' ? 'B' : 'A')) };
    await expect(decryptVault(tampered, 'right-passphrase')).rejects.toBeInstanceOf(VaultUnlockError);
  });
  it('session locks on timeout and on demand; locked access throws', async () => {
    vi.useFakeTimers();
    try {
      const session = new VaultSession(1_000);
      const record = await session.create('passphrase-1', { a: SYNTHETIC }, FAST);
      expect(session.get('a')).toBe(SYNTHETIC);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(session.unlocked).toBe(false);
      expect(() => session.get('a')).toThrow(VaultLockedError);
      await session.unlock(record, 'passphrase-1');
      session.lock();
      expect(session.unlocked).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it('put/remove re-encrypt; scrub removes values from model-bound text', async () => {
    const session = new VaultSession();
    await session.create('passphrase-1', {}, FAST);
    const record = await session.put('k', SYNTHETIC);
    expect(JSON.stringify(record)).not.toContain(SYNTHETIC);
    const scrubbed = scrubVaultValues(`leak ${SYNTHETIC} leak`, session.entriesSnapshot());
    expect(scrubbed).toEqual({ text: 'leak [redacted:vault] leak', scrubbed: 1 });
    const afterRemove = await session.remove('k');
    await expect(decryptVault(afterRemove, 'passphrase-1')).resolves.toEqual({});
    session.lock();
  });
});

describe('memory controls', () => {
  const entries = [
    {
      type: 'message',
      message: { role: 'user', parts: [{ type: 'text', text: 'this is Akash, mail a@example.com' }] },
    },
    {
      type: 'message',
      appOwned: { kind: 'notice' },
      message: { role: 'user', parts: [{ type: 'text', text: 'notice' }] },
    },
    { type: 'message', message: { role: 'assistant', parts: [{ type: 'text', text: 'hi' }] } },
  ];
  it('facts are user-written only', () => {
    expect(userFactsFromEntries(entries)).toEqual(['this is Akash, mail a@example.com']);
    const summary = summarizeConversation({ id: '1', title: 'T', updatedAt: '2026-12-25' }, entries);
    expect(summary.entryCount).toBe(3);
  });
  it('export redacts email and vault values', () => {
    const md = exportMemoryRedacted({
      profileName: 'Akash',
      customInstructions: `key is ${SYNTHETIC}`,
      conversations: [summarizeConversation({ id: '1', title: 'T', updatedAt: '2026-12-25' }, entries)],
      vaultEntries: { k: SYNTHETIC },
      buildId: 'test-build',
    });
    expect(md).not.toContain(SYNTHETIC);
    expect(md).not.toContain('a@example.com');
    expect(md).toContain('[redacted:vault]');
    expect(md).toContain('test-build');
  });
});

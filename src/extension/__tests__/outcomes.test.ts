import { describe, expect, it } from 'vitest';
import { createOutcomeStore } from '../outcomes';

function fakeStorage() {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(key: string) {
      return { [key]: data.get(key) };
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) data.set(k, JSON.parse(JSON.stringify(v)));
    },
  };
}

const begin = {
  idempotencyKey: 'approval-token-1',
  category: 'submit',
  action: 'click',
  origin: 'http://localhost:8787',
  contentDigest: 'a'.repeat(64),
};

describe('durable outcome journal host (exactly-once)', () => {
  it('persists a minimal pending record before dispatch and refuses duplicate idempotency keys', async () => {
    const storage = fakeStorage();
    const store = createOutcomeStore(storage);
    const first = await store.port.begin(begin);
    expect(first.duplicate).toBe(false);
    const persisted = JSON.stringify([...storage.data.values()]);
    expect(persisted).toContain('"status":"pending"');
    expect(persisted).not.toContain('Send message');
    const second = await store.port.begin(begin);
    expect(second).toMatchObject({ duplicate: true, writeId: first.writeId });
  });

  it('a fresh store over the same storage restores pending as uncertain and reconciles by receipt', async () => {
    const storage = fakeStorage();
    const before = createOutcomeStore(storage);
    const { writeId } = await before.port.begin(begin);
    await before.port.finish(writeId, 'uncertain');

    const after = createOutcomeStore(storage);
    expect(await after.list()).toMatchObject([{ writeId, status: 'uncertain' }]);
    expect(await after.reconcile(writeId, 'unknown')).toBe('still-uncertain');
    expect(await after.reconcile(writeId, 'delivered')).toBe('verified');
    expect((await after.list())[0].status).toBe('verified');
  });

  it('pending left by a dead worker becomes uncertain on load, never replayable', async () => {
    const storage = fakeStorage();
    const before = createOutcomeStore(storage);
    const { writeId } = await before.port.begin(begin);
    const after = createOutcomeStore(storage);
    expect(await after.list()).toMatchObject([{ writeId, status: 'uncertain' }]);
    expect((await after.port.begin(begin)).duplicate).toBe(true);
  });
});

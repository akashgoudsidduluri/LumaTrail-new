// Long-term memory facts in chrome.storage.local (Stage 4). Only
// user-approved facts are written here (approval card or Settings entry);
// reads strictly validate and prune expired/sensitive/malformed records.
import { activeMemoryFacts, MEMORY_MAX_FACTS } from '@src/lumatrail/long-term-memory';
import type { MemoryFact } from '@src/lumatrail/long-term-memory';

export const LONG_TERM_MEMORY_KEY = 'lt.longTermMemory.v1';

export async function listMemoryFacts(now: number = Date.now()): Promise<MemoryFact[]> {
  const stored = (await chrome.storage.local.get(LONG_TERM_MEMORY_KEY))[LONG_TERM_MEMORY_KEY];
  const facts = activeMemoryFacts(stored, now);
  if (Array.isArray(stored) && facts.length !== stored.length) await writeMemoryFacts(facts);
  return facts;
}

export async function writeMemoryFacts(facts: readonly MemoryFact[]): Promise<void> {
  await chrome.storage.local.set({ [LONG_TERM_MEMORY_KEY]: facts.slice(-MEMORY_MAX_FACTS).map(f => ({ ...f })) });
}

export async function addMemoryFact(fact: MemoryFact): Promise<MemoryFact[]> {
  const facts = (await listMemoryFacts()).filter(f => f.id !== fact.id && f.text !== fact.text);
  facts.push(fact);
  const kept = facts.slice(-MEMORY_MAX_FACTS);
  await writeMemoryFacts(kept);
  return kept;
}

export async function eraseMemoryFact(id: string): Promise<MemoryFact[]> {
  const facts = (await listMemoryFacts()).filter(f => f.id !== id);
  await writeMemoryFacts(facts);
  return facts;
}

export async function eraseAllMemoryFacts(): Promise<void> {
  await chrome.storage.local.remove(LONG_TERM_MEMORY_KEY);
}

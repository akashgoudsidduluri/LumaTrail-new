import { describe, expect, it } from 'vitest';
import { isContextOverflow } from '@src/llm/overflow';
import { friendlyProviderError } from '@src/llm/errors';
import { isFallbackEligible } from '../model-fallback';
import { checkMemoryProposal, findEvidenceEntry } from '../long-term-memory';
import { hasExplicitWatchIntent, watchIntentRefusal } from '../watch-intent';

const err = (message: string) => new Error(message);

describe('.27 live failures', () => {
  it('free prompt cap is overflow (compaction recovery runs)', () => {
    expect(
      isContextOverflow(err('This prompt is longer than the free tier allows {"code":"err_free_prompt_cap"}')),
    ).toBe(true);
  });
  it('friendly errors hide raw provider JSON/wallet', () => {
    const msg = friendlyProviderError(err('out of Antseed credits wallet 0xabc {"code":"insufficient_deposits"}'));
    expect(msg).toContain('out of credits');
    expect(msg).not.toContain('0xabc');
    expect(friendlyProviderError(err('err_free_prompt_cap'))).toContain('free prompt cap');
  });
  it('fallback eligible on 400 free-cap and credits messages', () => {
    expect(isFallbackEligible({ status: 400, message: 'free prompt cap' })).toBe(true);
    expect(isFallbackEligible({ status: 400, message: 'out of credits' })).toBe(true);
    expect(isFallbackEligible({ status: 400, message: 'bad request' })).toBe(false);
  });
  it('short name memory: whole-message quote binds, substring does not', () => {
    const msgs = [
      { entryId: 'e1', text: 'who am i' },
      { entryId: 'e2', text: 'akash' },
      { entryId: 'e3', text: 'my friend akash said hi' },
    ];
    expect(findEvidenceEntry('akash', msgs)).toBe('e2');
    expect(
      checkMemoryProposal({ fact: "User's name is Akash.", source: 'user-message', evidenceQuote: 'akash' }).ok,
    ).toBe(true);
  });
});

describe('.27 watch tool-choice guard', () => {
  it('refuses watch inferred from shopping/continue', () => {
    expect(watchIntentRefusal('find earbuds under 1500, add best to cart\ncontinue', 'create')).toContain('refused');
    expect(watchIntentRefusal('continue', 'update')).toContain('refused');
  });
  it('allows explicit watch/monitor/alert, list always', () => {
    expect(hasExplicitWatchIntent('watch this price below 6000')).toBe(true);
    expect(watchIntentRefusal('alert me when price drops', 'create')).toBeNull();
    expect(watchIntentRefusal('continue', 'list')).toBeNull();
  });
});

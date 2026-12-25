import { describe, expect, it } from 'vitest';
import { buildBrief, checkBrief, CREATE_BRIEF_TOOL } from '../document-tool';
import { allTools, kindOf } from '../tools';

const good = {
  filename: 'privacy-brief.md',
  title: 'Browser agent privacy',
  sections: [
    {
      heading: 'Techniques',
      claims: [
        { text: 'Alpha masks secrets on device.', sourceIds: ['S1'] },
        { text: 'Beta asks before sending.', sourceIds: ['S2'] },
        { text: 'Both trade convenience for control.', sourceIds: ['S1', 'S2'] },
      ],
    },
    { heading: 'Limitation', claims: [{ text: 'Masking can miss novel formats.', sourceIds: ['S1'] }] },
  ],
  sources: [
    {
      id: 'S1',
      title: 'Alpha paper',
      url: 'https://example.invalid/alpha?utm_source=news&id=7',
      excerpt: 'We mask secrets on device before any model call.',
    },
    {
      id: 'S2',
      title: 'Beta docs',
      url: 'https://example.invalid/beta?fbclid=abc',
      excerpt: 'The agent asks before sending page content.',
    },
  ],
};

describe('create_brief tool wiring', () => {
  it('is offered to the agent as a state (file) tool', () => {
    expect(allTools().map(t => t.name)).toContain('create_brief');
    expect(kindOf('create_brief', {})).toBe('state');
    expect(CREATE_BRIEF_TOOL.group).toBe('files');
  });

  it('validates and generates a cited brief with tracking parameters removed', () => {
    const check = checkBrief(good);
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    const doc = buildBrief(check, {
      generatedAt: '2026-12-25T12:00:00Z',
      model: 'deepseek-v4.1-flash',
      provider: 'antseed-proxy',
    });
    expect(doc.markdown).toContain('# Browser agent privacy');
    expect(doc.markdown).toContain('- Alpha masks secrets on device. [1]');
    expect(doc.markdown).toContain('- Both trade convenience for control. [1][2]');
    expect(doc.markdown).toContain('[https://example.invalid/alpha?id=7](<https://example.invalid/alpha?id=7>)');
    expect(doc.markdown).not.toContain('utm_source');
    expect(doc.markdown).not.toContain('fbclid');
    expect(doc.markdown).toContain('> We mask secrets on device before any model call.');
    expect(doc.markdown).toContain('deepseek-v4.1-flash');
    expect(doc.stats).toMatchObject({ sources: 2, citedSources: 2, claims: 4, sourcedClaims: 4, unverifiedClaims: 0 });
  });

  it('rejects calls the model can fix: bad filename, unknown citation, missing excerpt, no sources', () => {
    expect(checkBrief({ ...good, filename: 'brief.txt' })).toMatchObject({ ok: false });
    const unknown = structuredClone(good);
    unknown.sections[0]!.claims[0]!.sourceIds = ['S9'];
    expect(checkBrief(unknown)).toMatchObject({ ok: false, reason: expect.stringContaining('unknown source') });
    const noExcerpt = structuredClone(good);
    noExcerpt.sources[0]!.excerpt = '  ';
    expect(checkBrief(noExcerpt)).toMatchObject({ ok: false, reason: expect.stringContaining('excerpt') });
    expect(checkBrief({ ...good, sources: [] })).toMatchObject({ ok: false });
    const unsourced = structuredClone(good);
    for (const section of unsourced.sections) for (const claim of section.claims) claim.sourceIds = [];
    expect(checkBrief(unsourced)).toMatchObject({ ok: false, reason: expect.stringContaining('no claim cites') });
  });

  it('labels a partly unsourced brief instead of inventing citations', () => {
    const mixed = structuredClone(good);
    mixed.sections[1]!.claims[0]!.sourceIds = [];
    const check = checkBrief(mixed);
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    const doc = buildBrief(check, { generatedAt: '2026-12-25T12:00:00Z' });
    expect(doc.markdown).toContain('- Masking can miss novel formats. **[Unverified]**');
    expect(doc.stats.unverifiedClaims).toBe(1);
  });
});

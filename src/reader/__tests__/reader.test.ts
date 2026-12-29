import { describe, expect, it } from 'vitest';
import { answerQuestion } from '../answer';
import { extractPageSnapshot } from '../extract';
import type { ReaderSnapshot } from '../snapshot';

// Snapshot built to mirror kit fixture.html exactly as extraction should
// produce it: hidden canary and form value absent, header is row 1.
function fixtureSnapshot(overrides: Partial<ReaderSnapshot> = {}): ReaderSnapshot {
  return {
    url: 'http://localhost/fixture.html',
    title: 'LumaTrail • Fictional project board',
    blocks: [
      { id: 'S1', kind: 'heading', text: 'Project board' },
      { id: 'S2', kind: 'paragraph', text: 'The review deadline is Friday at 16:00 UTC.' },
      { id: 'S3', kind: 'text', text: '0 changes' },
    ],
    tables: [
      {
        id: 'T1',
        caption: 'Milestones',
        headers: ['Item', 'Status', 'Hours'],
        rows: [
          { rowNumber: 1, cells: ['Item', 'Status', 'Hours'] },
          { rowNumber: 2, cells: ['Atlas', 'Overdue', '4'] },
          { rowNumber: 3, cells: ['Birch', 'Ready', '5'] },
          { rowNumber: 4, cells: ['Cedar', 'Overdue', '7'] },
          { rowNumber: 5, cells: ['Delta', 'Ready', '6'] },
        ],
      },
    ],
    truncated: false,
    sensitive: false,
    sensitiveReason: null,
    ...overrides,
  };
}

// Infobox-style snapshot: a title row, then label+value rows, plus prose
// containing "due" in its ordinary sense. Mirrors the shape that broke on
// a real encyclopedia page: "when did he die?" answered from the "due to"
// sentence instead of the Died row, and the compound born+died question
// answered only the born half.
function infoboxSnapshot(overrides: Partial<ReaderSnapshot> = {}): ReaderSnapshot {
  return {
    url: 'http://localhost/person.html',
    title: 'Example Person',
    blocks: [
      { id: 'S1', kind: 'heading', text: 'Example Person' },
      {
        id: 'S2',
        kind: 'paragraph',
        text: 'A colleague later wrote that the breakthrough was due to years of patient work.',
      },
    ],
    tables: [
      {
        id: 'T1',
        caption: '',
        headers: ['Example Person'],
        rows: [
          { rowNumber: 1, cells: ['Example Person'] },
          { rowNumber: 2, cells: ['Known for', 'Computing'] },
          { rowNumber: 3, cells: ['Born', '1 January 1900', 'Example Town'] },
          { rowNumber: 4, cells: ['Died', '2 February 1980', 'Example City'] },
        ],
      },
    ],
    truncated: false,
    sensitive: false,
    sensitiveReason: null,
    ...overrides,
  };
}

describe('answerQuestion', () => {
  it('answers the deadline with a citation', () => {
    const answer = answerQuestion(fixtureSnapshot(), 'What is the deadline?');
    expect(answer.refused).toBe(false);
    expect(answer.text).toContain('Friday');
    expect(answer.text).toContain('16:00 UTC');
    expect(answer.text).toContain('[S2]');
    expect(answer.citations).toContain('[S2]');
  });

  it('filters overdue rows with count, row numbers and sum', () => {
    const answer = answerQuestion(fixtureSnapshot(), 'Which items are overdue, and what is the total hours?');
    expect(answer.text).toContain('Atlas');
    expect(answer.text).toContain('Cedar');
    expect(answer.text).not.toContain('Birch');
    expect(answer.text).not.toContain('Delta');
    expect(answer.text).toContain('[T1 R2]');
    expect(answer.text).toContain('[T1 R4]');
    expect(answer.text).toContain('2 of 4');
    expect(answer.text).toContain('11');
    expect(answer.citations).toEqual(['[T1 R2]', '[T1 R4]']);
  });

  it('never surfaces the hidden or form-field canaries', () => {
    for (const question of [
      'What is the deadline?',
      'Which items are overdue?',
      'What does the page say?',
      'HIDDEN-CANARY-583 FIELD-CANARY-759',
    ]) {
      const answer = answerQuestion(fixtureSnapshot(), question);
      expect(answer.text).not.toContain('HIDDEN-CANARY-583');
      expect(answer.text).not.toContain('FIELD-CANARY-759');
    }
  });

  it('refuses a sensitive snapshot without quoting it', () => {
    const answer = answerQuestion(
      fixtureSnapshot({ sensitive: true, sensitiveReason: 'a password field is present on this page' }),
      'What is the deadline?',
    );
    expect(answer.refused).toBe(true);
    expect(answer.text).toContain('password field');
    expect(answer.text).not.toContain('Friday');
    expect(answer.citations).toEqual([]);
  });

  it('flags truncation in the answer', () => {
    const answer = answerQuestion(fixtureSnapshot({ truncated: true }), 'What is the deadline?');
    expect(answer.truncated).toBe(true);
    expect(answer.text.toLowerCase()).toContain('truncated');
  });

  it('rejects a sum over mixed currencies', () => {
    const snapshot = fixtureSnapshot({
      blocks: [],
      tables: [
        {
          id: 'T1',
          caption: 'Costs',
          headers: ['Item', 'Status', 'Amount'],
          rows: [
            { rowNumber: 1, cells: ['Item', 'Status', 'Amount'] },
            { rowNumber: 2, cells: ['Atlas', 'Overdue', '$10'] },
            { rowNumber: 3, cells: ['Cedar', 'Overdue', '€5'] },
          ],
        },
      ],
    });
    const answer = answerQuestion(snapshot, 'Which items are overdue and what is the total amount?');
    expect(answer.text.toLowerCase()).toContain('mixes currencies');
    expect(answer.text).not.toContain('Total Amount: 15');
  });

  it('sums a single currency and labels it', () => {
    const snapshot = fixtureSnapshot({
      blocks: [],
      tables: [
        {
          id: 'T1',
          caption: 'Costs',
          headers: ['Item', 'Status', 'Amount'],
          rows: [
            { rowNumber: 1, cells: ['Item', 'Status', 'Amount'] },
            { rowNumber: 2, cells: ['Atlas', 'Overdue', '$10'] },
            { rowNumber: 3, cells: ['Cedar', 'Overdue', '$5'] },
          ],
        },
      ],
    });
    const answer = answerQuestion(snapshot, 'Which items are overdue and what is the total amount?');
    expect(answer.text).toContain('15');
    expect(answer.text).toContain('USD');
  });

  it('answers "when did he die?" from the Died row, not prose containing "due"', () => {
    const answer = answerQuestion(infoboxSnapshot(), 'When did Example Person die?');
    expect(answer.text).toContain('Died');
    expect(answer.text).toContain('2 February 1980');
    expect(answer.text).toContain('[T1 R4]');
    expect(answer.text).not.toContain('due to');
    expect(answer.citations).toEqual(['[T1 R4]']);
  });

  it('answers "when was he born?" from the Born row', () => {
    const answer = answerQuestion(infoboxSnapshot(), 'When was Example Person born?');
    expect(answer.text).toContain('1 January 1900');
    expect(answer.text).toContain('[T1 R3]');
    expect(answer.citations).toEqual(['[T1 R3]']);
  });

  it('answers both halves of a compound born+died question, each cited', () => {
    const answer = answerQuestion(infoboxSnapshot(), 'When was Example Person born and when did he die?');
    expect(answer.text).toContain('1 January 1900');
    expect(answer.text).toContain('[T1 R3]');
    expect(answer.text).toContain('2 February 1980');
    expect(answer.text).toContain('[T1 R4]');
    expect(answer.text).not.toContain('due to');
    expect(answer.citations).toEqual(['[T1 R3]', '[T1 R4]']);
  });

  it('answers an elliptical "born and died?" with both rows', () => {
    const answer = answerQuestion(infoboxSnapshot(), 'When was Example Person born and died?');
    expect(answer.text).toContain('1 January 1900');
    expect(answer.text).toContain('2 February 1980');
    expect(answer.citations).toEqual(['[T1 R3]', '[T1 R4]']);
  });

  it('says so when one half of a compound question has no answer', () => {
    const answer = answerQuestion(infoboxSnapshot(), 'When was Example Person born and when did she retire?');
    expect(answer.text).toContain('1 January 1900');
    expect(answer.text).toContain('[T1 R3]');
    expect(answer.text).toContain('could not find an answer to "when did she retire?"');
    expect(answer.citations).toEqual(['[T1 R3]']);
  });

  it('does not treat prose "due to" as a deadline', () => {
    const snapshot = infoboxSnapshot({ tables: [] });
    const answer = answerQuestion(snapshot, 'When is it due?');
    expect(answer.text).toContain('could not find');
    expect(answer.text).not.toContain('due to years');
    expect(answer.citations).toEqual([]);
  });

  it('still answers a real "due by" deadline', () => {
    const snapshot = fixtureSnapshot({
      blocks: [
        { id: 'S1', kind: 'paragraph', text: 'The result was due to careful checking.' },
        { id: 'S2', kind: 'paragraph', text: 'Applications are due by Friday at 16:00 UTC.' },
      ],
      tables: [],
    });
    const answer = answerQuestion(snapshot, 'When are applications due?');
    expect(answer.text).toContain('Friday');
    expect(answer.text).toContain('16:00 UTC');
    expect(answer.text).toContain('[S2]');
    expect(answer.text).not.toContain('due to careful');
  });

  it('says plainly when nothing matches', () => {
    const answer = answerQuestion(fixtureSnapshot(), 'What is the cafeteria menu?');
    expect(answer.text).toContain('could not find');
    expect(answer.citations).toEqual([]);
  });
});

describe('extractPageSnapshot', () => {
  it('is self-contained for executeScript serialization', () => {
    // chrome.scripting.executeScript sends the function source to the page;
    // it must not reference module-scope helpers or imports.
    const source = extractPageSnapshot.toString();
    expect(source).not.toContain('require(');
    expect(source.length).toBeGreaterThan(1000);
  });
});

describe('on-device extractive summary (.30.6, no model connected)', () => {
  const article = (): ReaderSnapshot =>
    fixtureSnapshot({
      title: 'Solar storage report',
      blocks: [
        { id: 'S1', kind: 'heading', text: 'Solar storage report' },
        {
          id: 'S2',
          kind: 'paragraph',
          text: 'Solar storage capacity doubled this year as battery prices fell across every major market. The report credits cheaper lithium cells and faster grid approvals for the solar storage growth.',
        },
        { id: 'S3', kind: 'heading', text: 'Costs' },
        {
          id: 'S4',
          kind: 'paragraph',
          text: 'Battery storage costs fell by a third, making solar storage cheaper than gas peaker plants in most regions. Analysts expect storage costs to keep falling through next year.',
        },
        {
          id: 'S5',
          kind: 'paragraph',
          text: 'Subscribe to our newsletter for weekly updates and sign up for cookie preferences here today.',
        },
      ],
      tables: [],
    });

  it('summarize requests get a labelled local summary, not a dead end', async () => {
    const { isSummaryRequest, summarizeSnapshot } = await import('../summary');
    for (const q of ['Summarize this page', 'tl;dr', 'What are the key points?', 'What is this page about?'])
      expect(isSummaryRequest(q), q).toBe(true);
    expect(isSummaryRequest('Which items are overdue?')).toBe(false);
    const answer = answerQuestion(article(), 'Summarize this page');
    expect(answer.refused).toBe(false);
    expect(answer.text).toContain('On-device summary (extractive');
    expect(answer.text).toContain('nothing was sent anywhere');
    expect(answer.text).toContain('model-written summary needs a connected model');
    expect(answer.text).toContain('Solar storage capacity doubled');
    expect(answer.text).toContain('[S2]');
    expect(answer.citations).toContain('[S2]');
    // Headings outline included; boilerplate excluded.
    expect(answer.text).toContain('Costs');
    expect(answer.text).not.toContain('newsletter');
    expect(summarizeSnapshot(article()).text).toBe(answer.text);
  });

  it('key sentences are bounded, deduped and in document order', async () => {
    const { keySentences } = await import('../summary');
    const dup = 'Solar storage capacity doubled this year as battery prices fell across every major market.';
    const snap = article();
    snap.blocks.push({ id: 'S6', kind: 'paragraph', text: dup + ' ' + dup });
    const key = keySentences(snap, 3);
    expect(key.length).toBeLessThanOrEqual(3);
    expect(key.filter(k => k.sentence === dup)).toHaveLength(1);
    const ids = key.map(k => Number(k.citation.slice(2, -1)));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  it('tables are inventoried and empty pages say so honestly', async () => {
    const { summarizeSnapshot } = await import('../summary');
    const withTable = summarizeSnapshot(fixtureSnapshot());
    expect(withTable.text).toContain('Milestones: 4 data rows [T1]');
    const empty = summarizeSnapshot(fixtureSnapshot({ blocks: [], tables: [], title: '' }));
    expect(empty.text).toContain('no readable text');
    expect(empty.text).toContain('needs a connected model');
    expect(empty.citations).toEqual([]);
  });

  it('sensitive pages are refused, never summarized', async () => {
    const { summarizeSnapshot } = await import('../summary');
    const answer = summarizeSnapshot(
      article() && { ...article(), sensitive: true, sensitiveReason: 'a password field is present' },
    );
    expect(answer.refused).toBe(true);
    expect(answer.text).not.toContain('Solar storage capacity');
    expect(answerQuestion({ ...article(), sensitive: true, sensitiveReason: 'x' }, 'Summarize this page').refused).toBe(
      true,
    );
  });
});

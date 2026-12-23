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
    const answer = answerQuestion(
      fixtureSnapshot(),
      'Which items are overdue, and what is the total hours?',
    );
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

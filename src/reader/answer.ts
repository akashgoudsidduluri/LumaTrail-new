import type { ReaderAnswer, ReaderSnapshot, ReaderTable, ReaderTableRow } from './snapshot';
import { isSummaryRequest, summarizeSnapshot } from './summary';

// Local, deterministic answering over a snapshot. No model, no network:
// labelled table rows (infobox-style Born/Died/...), table filtering with
// counts and validated numeric sums, deadline extraction, and keyword/excerpt
// search. Compound questions are split and each half answered on its own.
// Every claim carries a citation: [S1] for a text block, [T1 R2] for a table
// row (header counts as row 1).

const STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'is',
  'are',
  'was',
  'were',
  'what',
  'which',
  'who',
  'when',
  'where',
  'why',
  'how',
  'many',
  'much',
  'do',
  'does',
  'did',
  'of',
  'in',
  'on',
  'at',
  'to',
  'for',
  'and',
  'or',
  'me',
  'tell',
  'show',
  'list',
  'give',
  'please',
  'this',
  'that',
  'it',
  'its',
  'there',
  'any',
  'all',
  'with',
  'from',
  'by',
  'he',
  'she',
  'his',
  'her',
  'hers',
  'him',
  'they',
  'them',
  'their',
]);

const CURRENCY_SYMBOLS: Record<string, string> = {
  $: 'USD',
  '€': 'EUR',
  '£': 'GBP',
  '₹': 'INR',
  '¥': 'JPY',
};
const CURRENCY_CODES = ['USD', 'EUR', 'GBP', 'INR', 'JPY', 'AUD', 'CAD'];

interface ParsedNumber {
  value: number;
  currency: string | null;
}

/** Parse a cell as a number, keeping its currency if it has one. */
function parseNumber(cell: string): ParsedNumber | null {
  let text = cell.trim();
  if (!text) return null;
  let currency: string | null = null;
  for (const [symbol, code] of Object.entries(CURRENCY_SYMBOLS)) {
    if (text.includes(symbol)) {
      currency = code;
      text = text.split(symbol).join(' ');
    }
  }
  for (const code of CURRENCY_CODES) {
    if (new RegExp('\\b' + code + '\\b', 'i').test(text)) {
      currency = code;
      text = text.replace(new RegExp('\\b' + code + '\\b', 'gi'), ' ');
    }
  }
  // Allow a trailing unit word (e.g. "4 hours") but nothing else numeric-ish.
  text = text.trim().replace(/,/g, '');
  const match = text.match(/^(-?\d+(?:\.\d+)?)\s*(?:[a-z%]+)?$/i);
  if (!match || !match[1]) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? { value, currency } : null;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

function questionTerms(question: string): string[] {
  return Array.from(
    new Set(
      question
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(term => term.length > 1 && !STOPWORDS.has(term)),
    ),
  );
}

function dataRows(table: ReaderTable): ReaderTableRow[] {
  // The header row is row 1 when the table has headers; it is not data.
  return table.headers.length > 0 ? table.rows.filter(row => row.rowNumber > 1) : table.rows;
}

function rowCitation(table: ReaderTable, row: ReaderTableRow): string {
  return '[' + table.id + ' R' + row.rowNumber + ']';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Question verbs that name a labelled (infobox-style) row without using the
// row's own word: "when did he die?" asks for the "Died" row, "when was she
// born?" for "Born". Matching only the literal label misses those, and the
// question then falls through to prose matchers that can answer wrongly.
const LABEL_INTENTS: { name: string; question: RegExp; labels: string[] }[] = [
  {
    name: 'birth',
    question: /\b(born|birth|birthplace|date of birth)\b/,
    labels: ['born', 'birth', 'date of birth', 'birth date', 'birthplace', 'place of birth'],
  },
  {
    name: 'death',
    question: /\b(die|died|death|deceased|passed away)\b/,
    labels: ['died', 'death', 'date of death', 'death date', 'place of death'],
  },
  {
    name: 'founding',
    question: /\b(founded|established|formation)\b/,
    labels: ['founded', 'established', 'formation', 'formed'],
  },
  {
    name: 'release',
    question: /\b(released|release)\b/,
    labels: ['released', 'release', 'release date'],
  },
  {
    name: 'headquarters',
    question: /\b(headquarters|head office)\b/,
    labels: ['headquarters', 'head office'],
  },
];

function normalizeLabel(cell: string): string {
  return cell
    .trim()
    .toLowerCase()
    .replace(/[:\s]+$/, '');
}

/** A row that reads as label + value(s), e.g. an infobox Born/Died row. */
function isLabelledRow(row: ReaderTableRow): boolean {
  const label = (row.cells[0] ?? '').trim();
  if (row.cells.length < 2 || !label || label.length > 60) return false;
  if (label.split(/\s+/).length > 5) return false;
  if (parseNumber(label) !== null) return false;
  return row.cells.slice(1).some(cell => cell.trim() !== '');
}

/**
 * Answer from labelled rows the question names, directly ("what is the
 * Born row?") or by intent ("when did he die?" -> Died row). Several
 * matches are all returned, so an elliptical "born and died?" gets both.
 * Labelled rows outrank prose matchers: the row is the page's own
 * structured answer to exactly this question.
 */
function answerFromLabelledRows(
  snapshot: ReaderSnapshot,
  question: string,
): { text: string; citations: string[] } | null {
  const questionLower = question.toLowerCase();
  const matched: { table: ReaderTable; row: ReaderTableRow }[] = [];
  const seen = new Set<string>();
  const add = (table: ReaderTable, row: ReaderTableRow): void => {
    const key = table.id + ' R' + row.rowNumber;
    if (seen.has(key) || matched.length >= 5) return;
    seen.add(key);
    matched.push({ table, row });
  };

  // Direct: the question uses the row's label as a whole phrase.
  for (const table of snapshot.tables) {
    for (const row of dataRows(table)) {
      if (!isLabelledRow(row)) continue;
      const label = normalizeLabel(row.cells[0] ?? '');
      if (label.length < 2) continue;
      const pattern = new RegExp('(^|[^a-z0-9])' + escapeRegExp(label) + '([^a-z0-9]|$)');
      if (pattern.test(questionLower)) add(table, row);
    }
  }

  // Intent: the question's verb maps to a label it never literally uses.
  const triggered = LABEL_INTENTS.filter(intent => intent.question.test(questionLower));
  const missing: string[] = [];
  for (const intent of triggered) {
    let found = false;
    for (const table of snapshot.tables) {
      for (const row of dataRows(table)) {
        if (!isLabelledRow(row)) continue;
        if (intent.labels.includes(normalizeLabel(row.cells[0] ?? ''))) {
          add(table, row);
          found = true;
          break;
        }
      }
      if (found) break;
    }
    if (!found) missing.push(intent.name);
  }

  if (matched.length === 0) return null;
  const lines = matched.map(({ table, row }) => '- ' + row.cells.join(' | ') + ' ' + rowCitation(table, row));
  // Only call out a missing half when the question asked for several
  // labelled facts at once; a single missing label falls through to the
  // prose matchers instead of being declared unanswerable here.
  if (triggered.length > 1) {
    for (const name of missing) {
      lines.push('I could not find ' + name + ' information in the visible text I read on this page.');
    }
  }
  return {
    text: lines.join('\n'),
    citations: matched.map(({ table, row }) => rowCitation(table, row)),
  };
}

/**
 * Find a status/value filter in the question: a cell value (e.g. "Overdue")
 * that the question names. Returns the column and matched value, if any.
 */
function findFilter(table: ReaderTable, questionLower: string): { column: number; value: string } | null {
  const rows = dataRows(table);
  const columnCount = Math.max(0, ...rows.map(row => row.cells.length));
  let best: { column: number; value: string; hits: number } | null = null;
  for (let column = 0; column < columnCount; column++) {
    const values = new Map<string, number>();
    for (const row of rows) {
      const cell = (row.cells[column] ?? '').trim();
      if (cell && parseNumber(cell) === null) {
        values.set(cell, (values.get(cell) ?? 0) + 1);
      }
    }
    for (const [value, hits] of values) {
      const needle = value.toLowerCase();
      // Whole-word match so "ready" does not fire inside another word.
      const pattern = new RegExp('(^|[^a-z0-9])' + needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z0-9]|$)');
      if (pattern.test(questionLower) && hits < rows.length) {
        if (!best || hits > best.hits) best = { column, value, hits };
      }
    }
  }
  return best ? { column: best.column, value: best.value } : null;
}

function sumColumn(table: ReaderTable, rows: ReaderTableRow[], column: number): { text: string } | { error: string } {
  const currencies = new Set<string>();
  let sum = 0;
  for (const row of rows) {
    const parsed = parseNumber(row.cells[column] ?? '');
    if (!parsed) {
      return {
        error:
          'I could not sum "' + (table.headers[column] ?? 'column ' + (column + 1)) + '": a value is not a number.',
      };
    }
    if (parsed.currency) currencies.add(parsed.currency);
    sum += parsed.value;
  }
  if (currencies.size > 1) {
    return {
      error:
        'I will not sum "' +
        (table.headers[column] ?? 'column ' + (column + 1)) +
        '": it mixes currencies (' +
        Array.from(currencies).sort().join(', ') +
        ').',
    };
  }
  const currency = currencies.size === 1 ? ' ' + Array.from(currencies)[0] : '';
  const label = table.headers[column] ? 'Total ' + table.headers[column] : 'Total';
  return { text: label + ': ' + formatNumber(sum) + currency + '.' };
}

function answerFromTable(snapshot: ReaderSnapshot, question: string): { text: string; citations: string[] } | null {
  const questionLower = question.toLowerCase();
  const wantsSum = /\b(total|sum|add|combined|altogether)\b/.test(questionLower);
  const wantsCount = /\b(how many|count|number of)\b/.test(questionLower);

  for (const table of snapshot.tables) {
    const rows = dataRows(table);
    if (rows.length === 0) continue;
    const filter = findFilter(table, questionLower);
    if (!filter && !wantsSum && !wantsCount) continue;
    // A bare total/count question only binds to a table it plausibly names:
    // a header word, the caption, or a filter value must appear.
    if (!filter) {
      const named =
        table.headers.some(header => header && questionLower.includes(header.toLowerCase())) ||
        (table.caption && questionLower.includes(table.caption.toLowerCase()));
      if (!named && snapshot.tables.length > 1) continue;
    }

    const matched = filter
      ? rows.filter(row => (row.cells[filter.column] ?? '').trim().toLowerCase() === filter.value.toLowerCase())
      : rows;
    const citations = matched.map(row => rowCitation(table, row));
    const lines: string[] = [];

    const headerName = filter ? table.headers[filter.column] : undefined;
    const subject = filter
      ? headerName
        ? headerName + ' = ' + filter.value
        : filter.value
      : table.caption || 'table ' + table.id;
    lines.push(matched.length + ' of ' + rows.length + ' rows match ' + subject + '.');
    for (const row of matched) {
      lines.push('- ' + row.cells.join(' | ') + ' ' + rowCitation(table, row));
    }

    if (wantsSum || filter) {
      // Sum every fully-numeric column other than the filter column and a
      // leading label column; report mixed currency instead of a number.
      const columnCount = Math.max(0, ...rows.map(row => row.cells.length));
      for (let column = 0; column < columnCount; column++) {
        if (filter && column === filter.column) continue;
        const numeric = matched.length > 0 && matched.every(row => parseNumber(row.cells[column] ?? '') !== null);
        if (!numeric) continue;
        const result = sumColumn(table, matched, column);
        lines.push('text' in result ? result.text : result.error);
      }
    }
    return { text: lines.join('\n'), citations };
  }
  return null;
}

// A deadline sentence needs deadline context, not just a trigger word:
// "the result was due to years of work" is prose, not a due date. "due"
// only counts with a following time ("due by Friday", "due 16:00"), and
// closes/ends/expires likewise need a time after them. The word
// "deadline" (or "due date" / "closing date" / "submit by") is context
// enough on its own.
const TEMPORAL =
  '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|' +
  'january|february|march|april|may|june|july|august|september|october|november|december|' +
  'today|tomorrow|tonight|noon|midnight|end of (?:the )?(?:day|week|month)|\\d)';
const BEFORE_TEMPORAL = '\\s+(?:(?:by|on|at|before|in)\\s+)?(?:the\\s+|next\\s+|this\\s+)?';

function isDeadlineSentence(sentence: string): boolean {
  const text = sentence.toLowerCase();
  if (/\b(deadline|due date|closing date|submit by)\b/.test(text)) return true;
  if (new RegExp('\\bdue' + BEFORE_TEMPORAL + TEMPORAL).test(text)) return true;
  if (new RegExp('\\b(closes|closing|ends|ending|expires|expiring)' + BEFORE_TEMPORAL + TEMPORAL).test(text)) {
    return true;
  }
  if (
    new RegExp(
      '\\b(submit|submission|apply|applications?|registration|register|entries)\\b[^.!?]{0,60}?\\b(by|before)' +
        BEFORE_TEMPORAL +
        TEMPORAL,
    ).test(text)
  ) {
    return true;
  }
  return false;
}

const DEADLINE_TERMS = new Set([
  'deadline',
  'due',
  'closing',
  'closes',
  'close',
  'submit',
  'submission',
  'expires',
  'expire',
  'expiry',
]);

/** Only a question that asks about a deadline gets the deadline answer;
 * a bare "when ...?" is not one ("when did he die?" must not land here). */
function isDeadlineQuestion(question: string): boolean {
  return /\b(deadline|due|closing|closes|close|submit|submission|expires?|expiry|ends?|ending)\b/i.test(question);
}

function answerDeadline(snapshot: ReaderSnapshot, question: string): { text: string; citations: string[] } | null {
  // Score deadline sentences by overlap with the question's own terms, so
  // "when is the review deadline?" prefers the review sentence over an
  // unrelated deadline elsewhere on the page. Earliest wins ties.
  const terms = questionTerms(question).filter(term => !DEADLINE_TERMS.has(term));
  let best: { score: number; sentence: string; blockId: string } | null = null;
  for (const block of snapshot.blocks) {
    for (const sentence of block.text.split(/(?<=[.!?])\s+/)) {
      if (!isDeadlineSentence(sentence)) continue;
      const lower = sentence.toLowerCase();
      const score = terms.filter(term => lower.includes(term)).length;
      if (!best || score > best.score) best = { score, sentence: sentence.trim(), blockId: block.id };
    }
  }
  if (!best) return null;
  return {
    text: 'The page says: "' + best.sentence + '" [' + best.blockId + ']',
    citations: ['[' + best.blockId + ']'],
  };
}

function answerByKeywords(snapshot: ReaderSnapshot, question: string): { text: string; citations: string[] } | null {
  const terms = questionTerms(question);
  if (terms.length === 0) return null;
  const scored: { score: number; text: string; citation: string }[] = [];
  for (const block of snapshot.blocks) {
    const lower = block.text.toLowerCase();
    const score = terms.filter(term => lower.includes(term)).length;
    if (score > 0) scored.push({ score, text: block.text, citation: '[' + block.id + ']' });
  }
  for (const table of snapshot.tables) {
    for (const row of dataRows(table)) {
      const joined = row.cells.join(' | ');
      const lower = joined.toLowerCase();
      const score = terms.filter(term => lower.includes(term)).length;
      if (score > 0) scored.push({ score, text: joined, citation: rowCitation(table, row) });
    }
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 5);
  return {
    text: top.map(hit => '- ' + hit.text + ' ' + hit.citation).join('\n'),
    citations: top.map(hit => hit.citation),
  };
}

/**
 * Split a compound question into its sub-questions: "When was X born and
 * when did he die?", "..., where did she live?", or two questions in one
 * message. A clause only counts as a sub-question when it starts with an
 * interrogative, so "which items are overdue and ready?" stays whole.
 */
function splitCompoundQuestion(question: string): string[] | null {
  const trimmed = question.trim();
  let parts: string[];
  if ((trimmed.match(/\?/g) ?? []).length > 1) {
    parts = trimmed.split('?');
  } else {
    parts = trimmed.split(
      /\s*(?:,|;)\s*(?=(?:when|what|who|where|why|how|which)\b)|\s+and\s+(?=(?:when|what|who|where|why|how|which)\b)/i,
    );
  }
  parts = parts.map(part => part.trim().replace(/[?.\s]+$/, '')).filter(part => part.split(/\s+/).length >= 2);
  return parts.length > 1 ? parts : null;
}

/**
 * A trailing sum/count clause that only names a table column ("...and
 * what is the total hours?") depends on the filter in the first clause;
 * answering it alone would sum every row. Such a question stays whole so
 * the table answer applies the filter. A clause with its own subject
 * terms ("...and how many hours did he work?") is independent.
 */
function hasDependentTableClause(snapshot: ReaderSnapshot, parts: string[]): boolean {
  const earlier = parts.slice(0, -1).join(' ').toLowerCase();
  const last = (parts[parts.length - 1] ?? '').toLowerCase();
  if (!/\b(total|sum|add|combined|altogether|how many|count|number of)\b/.test(last)) return false;
  const columnWords = new Set<string>();
  for (const table of snapshot.tables) {
    for (const header of [...table.headers, table.caption]) {
      for (const word of header.toLowerCase().split(/[^a-z0-9]+/)) {
        if (word) columnWords.add(word);
      }
    }
  }
  const ownTerms = questionTerms(last).filter(
    term =>
      !['total', 'sum', 'add', 'combined', 'altogether', 'count', 'number'].includes(term) &&
      !columnWords.has(term) &&
      !earlier.includes(term),
  );
  return ownTerms.length === 0;
}

/** Answer one (sub-)question, or null when nothing on the page matches. */
function answerSingle(snapshot: ReaderSnapshot, question: string): { text: string; citations: string[] } | null {
  const wantsSum = /\b(total|sum|add|combined|altogether)\b/i.test(question);
  const tableAnswer = answerFromTable(snapshot, question);
  // A sum needs the table computation; otherwise a labelled row the
  // question names is the most specific answer and outranks both the
  // table filter and any prose matcher.
  if (wantsSum && tableAnswer) return tableAnswer;
  const labelledAnswer = answerFromLabelledRows(snapshot, question);
  if (labelledAnswer) return labelledAnswer;
  if (tableAnswer) return tableAnswer;
  if (isDeadlineQuestion(question)) {
    const deadlineAnswer = answerDeadline(snapshot, question);
    if (deadlineAnswer) return deadlineAnswer;
    // No deadline sentence: do not let keyword search match the trigger
    // word alone ("due" in "due to ...") and present prose as the answer.
    // Other subject terms may still find a relevant excerpt.
    const subjectTerms = questionTerms(question).filter(term => !DEADLINE_TERMS.has(term));
    if (subjectTerms.length === 0) return null;
  }
  return answerByKeywords(snapshot, question);
}

export function answerQuestion(snapshot: ReaderSnapshot, question: string): ReaderAnswer {
  const truncatedNote = snapshot.truncated
    ? '\nNote: this page was truncated to fit the reader limits, so the answer may be incomplete.'
    : '';

  if (snapshot.sensitive) {
    return {
      text:
        'I will not read this page: ' +
        (snapshot.sensitiveReason ?? 'a sensitive field is present') +
        '. Nothing from it was kept. End the session or move to another page.',
      citations: [],
      refused: true,
      truncated: snapshot.truncated,
    };
  }

  const trimmed = question.trim();
  // "Summarize this page" works with no model connected (.30.6): an
  // extractive on-device summary instead of a dead end. A compound
  // question that merely mentions a summary still goes through the
  // normal path below.
  if (isSummaryRequest(trimmed) && !splitCompoundQuestion(trimmed)) return summarizeSnapshot(snapshot);
  if (!trimmed) {
    return {
      text: 'Ask a question about the visible text on this page.' + truncatedNote,
      citations: [],
      refused: false,
      truncated: snapshot.truncated,
    };
  }

  // Compound questions are answered half by half, each with its own
  // citation; a half with no match is said plainly instead of silently
  // dropping it (the old single-answer path returned only the first half).
  let chosen: { text: string; citations: string[] } | null = null;
  const parts = splitCompoundQuestion(trimmed);
  if (parts && !hasDependentTableClause(snapshot, parts)) {
    const answers = parts.map(part => answerSingle(snapshot, part));
    if (answers.some(answer => answer !== null)) {
      const lines: string[] = [];
      const citations: string[] = [];
      parts.forEach((part, index) => {
        const answer = answers[index];
        if (!answer) {
          lines.push('I could not find an answer to "' + part + '?" in the visible text I read on this page.');
          return;
        }
        if (!lines.includes(answer.text)) lines.push(answer.text);
        for (const citation of answer.citations) {
          if (!citations.includes(citation)) citations.push(citation);
        }
      });
      chosen = { text: lines.join('\n'), citations };
    }
  } else {
    chosen = answerSingle(snapshot, trimmed);
  }

  if (!chosen) {
    return {
      text: 'I could not find that in the visible text I read on this page.' + truncatedNote,
      citations: [],
      refused: false,
      truncated: snapshot.truncated,
    };
  }
  return {
    text: chosen.text + truncatedNote,
    citations: chosen.citations,
    refused: false,
    truncated: snapshot.truncated,
  };
}

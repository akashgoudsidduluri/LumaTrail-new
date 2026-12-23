import type { ReaderAnswer, ReaderSnapshot, ReaderTable, ReaderTableRow } from './snapshot';

// Local, deterministic answering over a snapshot. No model, no network:
// keyword/excerpt search, deadline extraction, and table filtering with
// counts and validated numeric sums. Every claim carries a citation:
// [S1] for a text block, [T1 R2] for a table row (header counts as row 1).

const STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'what', 'which', 'who', 'when',
  'where', 'why', 'how', 'many', 'much', 'do', 'does', 'did', 'of', 'in', 'on',
  'at', 'to', 'for', 'and', 'or', 'me', 'tell', 'show', 'list', 'give', 'please',
  'this', 'that', 'it', 'its', 'there', 'any', 'all', 'with', 'from', 'by',
]);

const CURRENCY_SYMBOLS: Record<string, string> = {
  $: 'USD', '€': 'EUR', '£': 'GBP', '₹': 'INR', '¥': 'JPY',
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
  return Array.from(new Set(
    question.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 1 && !STOPWORDS.has(term)),
  ));
}

function dataRows(table: ReaderTable): ReaderTableRow[] {
  // The header row is row 1 when the table has headers; it is not data.
  return table.headers.length > 0 ? table.rows.filter((row) => row.rowNumber > 1) : table.rows;
}

function rowCitation(table: ReaderTable, row: ReaderTableRow): string {
  return '[' + table.id + ' R' + row.rowNumber + ']';
}

/**
 * Find a status/value filter in the question: a cell value (e.g. "Overdue")
 * that the question names. Returns the column and matched value, if any.
 */
function findFilter(table: ReaderTable, questionLower: string): { column: number; value: string } | null {
  const rows = dataRows(table);
  const columnCount = Math.max(0, ...rows.map((row) => row.cells.length));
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

function sumColumn(
  table: ReaderTable,
  rows: ReaderTableRow[],
  column: number,
): { text: string } | { error: string } {
  const currencies = new Set<string>();
  let sum = 0;
  for (const row of rows) {
    const parsed = parseNumber(row.cells[column] ?? '');
    if (!parsed) {
      return { error: 'I could not sum "' + (table.headers[column] ?? 'column ' + (column + 1)) + '": a value is not a number.' };
    }
    if (parsed.currency) currencies.add(parsed.currency);
    sum += parsed.value;
  }
  if (currencies.size > 1) {
    return {
      error: 'I will not sum "' + (table.headers[column] ?? 'column ' + (column + 1)) +
        '": it mixes currencies (' + Array.from(currencies).sort().join(', ') + ').',
    };
  }
  const currency = currencies.size === 1 ? ' ' + Array.from(currencies)[0] : '';
  const label = table.headers[column] ? 'Total ' + table.headers[column] : 'Total';
  return { text: label + ': ' + formatNumber(sum) + currency + '.' };
}

function answerFromTable(
  snapshot: ReaderSnapshot,
  question: string,
): { text: string; citations: string[] } | null {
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
      const named = table.headers.some((header) =>
        header && questionLower.includes(header.toLowerCase())) ||
        (table.caption && questionLower.includes(table.caption.toLowerCase()));
      if (!named && snapshot.tables.length > 1) continue;
    }

    const matched = filter
      ? rows.filter((row) => (row.cells[filter.column] ?? '').trim().toLowerCase() === filter.value.toLowerCase())
      : rows;
    const citations = matched.map((row) => rowCitation(table, row));
    const lines: string[] = [];

    const headerName = filter ? table.headers[filter.column] : undefined;
    const subject = filter
      ? (headerName ? headerName + ' = ' + filter.value : filter.value)
      : (table.caption || 'table ' + table.id);
    lines.push(matched.length + ' of ' + rows.length + ' rows match ' + subject + '.');
    for (const row of matched) {
      lines.push('- ' + row.cells.join(' | ') + ' ' + rowCitation(table, row));
    }

    if (wantsSum || filter) {
      // Sum every fully-numeric column other than the filter column and a
      // leading label column; report mixed currency instead of a number.
      const columnCount = Math.max(0, ...rows.map((row) => row.cells.length));
      for (let column = 0; column < columnCount; column++) {
        if (filter && column === filter.column) continue;
        const numeric = matched.length > 0 &&
          matched.every((row) => parseNumber(row.cells[column] ?? '') !== null);
        if (!numeric) continue;
        const result = sumColumn(table, matched, column);
        lines.push('text' in result ? result.text : result.error);
      }
    }
    return { text: lines.join('\n'), citations };
  }
  return null;
}

function answerDeadline(snapshot: ReaderSnapshot): { text: string; citations: string[] } | null {
  for (const block of snapshot.blocks) {
    if (!/\b(deadline|due|closes|closing|submit by|ends?)\b/i.test(block.text)) continue;
    // Prefer the sentence that carries the deadline over the whole block.
    const sentences = block.text.split(/(?<=[.!?])\s+/);
    const sentence = sentences.find((part) => /\b(deadline|due|closes|closing|submit by|ends?)\b/i.test(part)) ?? block.text;
    return {
      text: 'The page says: "' + sentence.trim() + '" [' + block.id + ']',
      citations: ['[' + block.id + ']'],
    };
  }
  return null;
}

function answerByKeywords(
  snapshot: ReaderSnapshot,
  question: string,
): { text: string; citations: string[] } | null {
  const terms = questionTerms(question);
  if (terms.length === 0) return null;
  const scored: { score: number; text: string; citation: string }[] = [];
  for (const block of snapshot.blocks) {
    const lower = block.text.toLowerCase();
    const score = terms.filter((term) => lower.includes(term)).length;
    if (score > 0) scored.push({ score, text: block.text, citation: '[' + block.id + ']' });
  }
  for (const table of snapshot.tables) {
    for (const row of dataRows(table)) {
      const joined = row.cells.join(' | ');
      const lower = joined.toLowerCase();
      const score = terms.filter((term) => lower.includes(term)).length;
      if (score > 0) scored.push({ score, text: joined, citation: rowCitation(table, row) });
    }
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 5);
  return {
    text: top.map((hit) => '- ' + hit.text + ' ' + hit.citation).join('\n'),
    citations: top.map((hit) => hit.citation),
  };
}

export function answerQuestion(snapshot: ReaderSnapshot, question: string): ReaderAnswer {
  const truncatedNote = snapshot.truncated
    ? '\nNote: this page was truncated to fit the reader limits, so the answer may be incomplete.'
    : '';

  if (snapshot.sensitive) {
    return {
      text: 'I will not read this page: ' + (snapshot.sensitiveReason ?? 'a sensitive field is present') +
        '. Nothing from it was kept. End the session or move to another page.',
      citations: [],
      refused: true,
      truncated: snapshot.truncated,
    };
  }

  const trimmed = question.trim();
  if (!trimmed) {
    return {
      text: 'Ask a question about the visible text on this page.' + truncatedNote,
      citations: [],
      refused: false,
      truncated: snapshot.truncated,
    };
  }

  const tableAnswer = answerFromTable(snapshot, trimmed);
  const deadlineAnswer = /\b(deadline|due|when|closes|closing)\b/i.test(trimmed)
    ? answerDeadline(snapshot)
    : null;
  // A deadline question is answered by the deadline sentence first; a
  // status/total question by the table. Combine when both clearly apply.
  const chosen = deadlineAnswer && !tableAnswer ? deadlineAnswer
    : tableAnswer && !deadlineAnswer ? tableAnswer
    : deadlineAnswer && tableAnswer && /\b(deadline|due)\b/i.test(trimmed) ? deadlineAnswer
    : tableAnswer ?? deadlineAnswer ?? answerByKeywords(snapshot, trimmed);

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

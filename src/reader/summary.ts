import type { ReaderAnswer, ReaderSnapshot } from './snapshot';

// On-device extractive summary (.30.6): the no-model Reader used to
// offer "summarize" and then dead-end, because a model-written summary
// needs a connected model. This summary needs none: it copies the
// page's own headings and highest-signal sentences out of the local
// snapshot, with citations, and says plainly that it is extractive.
// Nothing is sent anywhere; page text is data, quoted as-is.

const STOPWORDS = new Set(
  (
    'a an the is are was were be been being and or but if then else of in on at to for with by from as it its ' +
    'this that these those i you he she we they them his her their our your my me him us not no do does did ' +
    'have has had will would can could should may might than so such into over under more most other some any ' +
    'each also just about after before between through during out up down off again further once here there ' +
    'when where why how all both few own same too very'
  ).split(' '),
);

// Navigation/boilerplate lines that are never a page's key point.
const BOILERPLATE =
  /\b(cookie|subscribe|sign up|sign in|log in|advertisement|all rights reserved|privacy policy|terms of (?:use|service)|newsletter|follow us|share this|skip to)\b/i;

export const LOCAL_SUMMARY_LABEL =
  'On-device summary (extractive: headings and sentences copied from the page, computed locally — nothing was sent anywhere). ' +
  'A model-written summary needs a connected model in LumaTrail settings.';

/** "Summarize this page", "tl;dr", "key points", "what is this page about?" */
export function isSummaryRequest(question: string): boolean {
  const text = (question ?? '').trim().toLowerCase();
  if (!text) return false;
  return (
    /\b(summarize|summarise|summary|tl;?dr)\b/.test(text) ||
    /\b(key|main|important) (points|takeaways|ideas)\b/.test(text) ||
    /\bwhat is (this|the) (page|article|document) about\b/.test(text) ||
    /^(give me )?(an? )?(overview|gist)\b/.test(text)
  );
}

function termsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(term => term.length > 2 && !STOPWORDS.has(term));
}

function sentencesOf(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"“'(])/)
    .map(sentence => sentence.trim())
    .filter(Boolean);
}

interface Candidate {
  sentence: string;
  blockId: string;
  order: number;
  score: number;
}

/**
 * Pick up to `max` key sentences: term-frequency signal (words the page
 * repeats are its subject), a small early-position bonus (leads carry
 * the point), boilerplate and near-duplicates excluded. Returned in
 * document order so the summary reads as the page does.
 */
export function keySentences(snapshot: ReaderSnapshot, max = 5): { sentence: string; citation: string }[] {
  const frequency = new Map<string, number>();
  for (const block of snapshot.blocks) {
    if (block.kind === 'button') continue;
    for (const term of termsOf(block.text)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  }
  const candidates: Candidate[] = [];
  let order = 0;
  for (const block of snapshot.blocks) {
    if (block.kind === 'heading' || block.kind === 'button') continue;
    for (const sentence of sentencesOf(block.text)) {
      order += 1;
      if (sentence.length < 40 || sentence.length > 340) continue;
      if (BOILERPLATE.test(sentence)) continue;
      const terms = termsOf(sentence);
      if (terms.length < 5) continue;
      const signal = terms.reduce((sum, term) => sum + Math.log1p(frequency.get(term) ?? 0), 0);
      const score = signal / Math.sqrt(terms.length) + Math.max(0, 2 - order / 6);
      candidates.push({ sentence, blockId: block.id, order, score });
    }
  }
  const picked: Candidate[] = [];
  for (const candidate of [...candidates].sort((a, b) => b.score - a.score)) {
    if (picked.length >= max) break;
    const words = new Set(termsOf(candidate.sentence));
    const nearDuplicate = picked.some(other => {
      const otherWords = new Set(termsOf(other.sentence));
      const shared = [...words].filter(word => otherWords.has(word)).length;
      return shared / Math.max(1, Math.min(words.size, otherWords.size)) > 0.7;
    });
    if (!nearDuplicate) picked.push(candidate);
  }
  return picked
    .sort((a, b) => a.order - b.order)
    .map(candidate => ({ sentence: candidate.sentence, citation: '[' + candidate.blockId + ']' }));
}

export function summarizeSnapshot(snapshot: ReaderSnapshot): ReaderAnswer {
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
  const lines: string[] = [LOCAL_SUMMARY_LABEL, ''];
  if (snapshot.title) lines.push(snapshot.title);
  const headings = snapshot.blocks.filter(block => block.kind === 'heading' && block.text.trim());
  const citations: string[] = [];
  if (headings.length) {
    lines.push('', 'Headings:');
    for (const heading of headings.slice(0, 12)) {
      lines.push('- ' + heading.text.trim() + ' [' + heading.id + ']');
      citations.push('[' + heading.id + ']');
    }
  }
  const key = keySentences(snapshot);
  if (key.length) {
    lines.push('', 'Key lines:');
    for (const line of key) {
      lines.push('- ' + line.sentence + ' ' + line.citation);
      if (!citations.includes(line.citation)) citations.push(line.citation);
    }
  }
  if (snapshot.tables.length) {
    lines.push('', 'Tables:');
    for (const table of snapshot.tables.slice(0, 6)) {
      const dataCount = table.headers.length ? table.rows.filter(row => row.rowNumber > 1).length : table.rows.length;
      const label = table.caption || table.headers.filter(Boolean).join(', ') || 'table ' + table.id;
      lines.push('- ' + label + ': ' + dataCount + ' data row' + (dataCount === 1 ? '' : 's') + ' [' + table.id + ']');
      citations.push('[' + table.id + ']');
    }
  }
  if (!headings.length && !key.length && !snapshot.tables.length) {
    lines.push(
      '',
      'There is no readable text on this page to summarize locally. Try asking about specific words on the page, ' +
        'or read a different page. A model-written summary needs a connected model in LumaTrail settings.',
    );
  }
  if (snapshot.truncated) {
    lines.push('', 'Note: this page was truncated to fit the reader limits, so the summary may be incomplete.');
  }
  return { text: lines.join('\n'), citations, refused: false, truncated: snapshot.truncated };
}

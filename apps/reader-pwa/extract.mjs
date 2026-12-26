// On-device extractive reader core. No network, no model, zero dependencies.
// Works in browser and Node (tests). Input is HTML or plain text the user
// pasted/shared, or HTML fetched from a URL the user explicitly entered.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#x27': "'" };

export function decodeEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
    if (ENTITIES[e] !== undefined) return ENTITIES[e];
    if (e.startsWith('#x') || e.startsWith('#X')) return String.fromCodePoint(parseInt(e.slice(2), 16) || 32);
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10) || 32);
    return m;
  });
}

const clean = s =>
  decodeEntities(String(s).replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();

/** Extract titled, citable blocks. Hidden/form/script/style content is dropped. */
export function extractBlocks(input, { maxBlocks = 200, maxChars = 120000 } = {}) {
  let html = String(input ?? '').slice(0, maxChars * 4);
  const truncated = String(input ?? '').length > maxChars * 4;
  html = html
    .replace(/<(script|style|noscript|template|svg|iframe|form|button|select|textarea|input)[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(input|br|hr|img)[^>]*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(
      /<[^>]+(hidden|aria-hidden\s*=\s*["']true["']|style\s*=\s*["'][^"']*display\s*:\s*none)[^>]*>[\s\S]*?(?=<\/?(p|div|section|article|li|tr|h[1-6])\b|$)/gi,
      ' ',
    );
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const title = titleMatch ? clean(titleMatch[1]).slice(0, 200) : '';
  const blocks = [];
  const push = (kind, text) => {
    const t = clean(text);
    if (t.length >= 2 && blocks.length < maxBlocks)
      blocks.push({ id: `B${blocks.length + 1}`, kind, text: t.slice(0, 2000) });
  };
  // Tables first as row blocks, then remove them so cells don't duplicate.
  html = html.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, row) => {
    const cells = [...row.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(m => clean(m[1])).filter(Boolean);
    if (cells.length) push('row', cells.join(' | '));
    return ' ';
  });
  const re = /<(h[1-6]|p|li|blockquote|pre|figcaption|td|th|div|section|article)[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  const seen = new Set();
  while ((m = re.exec(html)) && blocks.length < maxBlocks) {
    const t = clean(m[2]);
    if (t.length < 20 || seen.has(t)) continue;
    // Skip containers that merely wrap already-captured children.
    if (blocks.some(b => t.includes(b.text) && t.length > b.text.length)) continue;
    seen.add(t);
    push(m[1].startsWith('h') ? 'heading' : m[1] === 'li' ? 'item' : 'paragraph', t);
  }
  if (!blocks.length) {
    // Plain-text fallback: split on blank lines.
    for (const para of clean(html).split(/(?<=[.!?])\s+(?=[A-Z0-9])/)) push('paragraph', para);
  }
  const totalChars = blocks.reduce((n, b) => n + b.text.length, 0);
  return { title, blocks, truncated: truncated || totalChars >= maxChars, blockCount: blocks.length };
}

const STOP = new Set(
  'the a an and or of to in on for is are was were what when where who why how which this that with from'.split(' '),
);
export const terms = q =>
  [
    ...new Set(
      String(q)
        .toLowerCase()
        .match(/[a-z0-9][a-z0-9.-]*/g) ?? [],
    ),
  ].filter(t => !STOP.has(t) && t.length > 1);

/** Extractive answer: sentences from blocks matching query terms, each cited. Never invents. */
export function answerQuestion(blocks, question, { maxSentences = 5 } = {}) {
  const ts = terms(question);
  if (!ts.length || !blocks?.length) return { answer: '', citations: [], found: false };
  const scored = [];
  for (const b of blocks) {
    for (const sent of b.text.split(/(?<=[.!?])\s+|(?<=:)\s+(?=[A-Z0-9])/)) {
      const low = sent.toLowerCase();
      const hits = ts.filter(t => low.includes(t)).length;
      if (hits) scored.push({ sent: sent.trim(), id: b.id, hits, ratio: hits / ts.length });
    }
  }
  scored.sort((a, b) => b.hits - a.hits || a.sent.length - b.sent.length);
  const picked = [];
  const usedBlocks = new Set();
  for (const s of scored) {
    if (picked.length >= maxSentences) break;
    if (picked.some(p => p.sent === s.sent)) continue;
    picked.push(s);
    usedBlocks.add(s.id);
  }
  if (!picked.length) return { answer: '', citations: [], found: false };
  return {
    found: true,
    answer: picked.map(p => `${p.sent} [${p.id}]`).join(' '),
    citations: [...usedBlocks],
    coverage: Math.max(...picked.map(p => p.ratio)),
  };
}

export function summarize(blocks, { maxSentences = 5 } = {}) {
  const heads = blocks
    .filter(b => b.kind === 'heading')
    .slice(0, 3)
    .map(b => `${b.text} [${b.id}]`);
  const paras = blocks
    .filter(b => b.kind === 'paragraph')
    .slice(0, maxSentences)
    .map(b => {
      const first = b.text.split(/(?<=[.!?])\s+/)[0];
      return `${first} [${b.id}]`;
    });
  return [...heads, ...paras].join(' ');
}

export function isFetchableUrl(u) {
  try {
    const x = new URL(u);
    return ['http:', 'https:'].includes(x.protocol) && !x.username && !x.password;
  } catch {
    return false;
  }
}

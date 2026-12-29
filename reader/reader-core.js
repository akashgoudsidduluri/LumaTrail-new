// LumaTrail Reader core (plain JS mirror of src/reader in the full agent).
// Duplication is deliberate: this standalone extension must load unpacked
// with no build step, so it cannot import the TypeScript core. Keep the
// behaviour of extractPageSnapshot, answerQuestion and summarizeSnapshot
// in sync with src/reader/extract.ts, answer.ts and summary.ts; the unit tests there
// cover the shared logic. No network APIs are used anywhere in this file.
'use strict';

const LumaTrailReader = (() => {
  // Self-contained: passed by reference to chrome.scripting.executeScript,
  // which serializes its source into the page's isolated world. It must not
  // reference anything outside its own body.
  function extractPageSnapshot() {
    const MAX_BLOCKS = 400;
    const MAX_TOTAL_CHARS = 60000;
    const MAX_BLOCK_CHARS = 2000;
    const MAX_TABLES = 20;
    const MAX_ROWS_PER_TABLE = 200;
    const MAX_CELLS_PER_ROW = 20;
    const MAX_CELL_CHARS = 500;
    const SKIP_TAGS = new Set([
      'SCRIPT',
      'STYLE',
      'NOSCRIPT',
      'IFRAME',
      'SVG',
      'CANVAS',
      'VIDEO',
      'AUDIO',
      'IMG',
      'INPUT',
      'TEXTAREA',
      'SELECT',
      'OPTION',
      'OBJECT',
      'EMBED',
      'LINK',
      'META',
      'HEAD',
      'TITLE',
      'TEMPLATE',
      'SLOT',
    ]);
    const BLOCK_KINDS = {
      H1: 'heading',
      H2: 'heading',
      H3: 'heading',
      H4: 'heading',
      H5: 'heading',
      H6: 'heading',
      P: 'paragraph',
      LI: 'list-item',
      BLOCKQUOTE: 'quote',
      PRE: 'text',
      FIGCAPTION: 'text',
      DT: 'text',
      DD: 'text',
      ASIDE: 'text',
      OUTPUT: 'text',
      BUTTON: 'button',
      SUMMARY: 'text',
      ADDRESS: 'text',
    };
    const clean = value => value.replace(/\s+/g, ' ').trim();
    const isHidden = el => {
      if (el.hidden) return true;
      if (el.getAttribute('aria-hidden') === 'true') return true;
      if (el.type === 'hidden') return true;
      const style = window.getComputedStyle(el);
      return (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse' ||
        style.opacity === '0'
      );
    };
    const isEditable = el => {
      if (el.isContentEditable) return true;
      const attr = el.getAttribute('contenteditable');
      return attr !== null && attr !== 'false';
    };
    const visibleText = node => {
      let out = '';
      const walk = current => {
        if (current.nodeType === Node.TEXT_NODE) {
          out += ' ' + (current.textContent || '');
          return;
        }
        if (current.nodeType !== Node.ELEMENT_NODE) return;
        if (SKIP_TAGS.has(current.tagName) || isEditable(current) || isHidden(current)) return;
        for (const child of Array.from(current.childNodes)) walk(child);
      };
      walk(node);
      return clean(out);
    };

    let sensitive = false;
    let sensitiveReason = null;
    for (const input of Array.from(document.querySelectorAll('input'))) {
      const type = (input.getAttribute('type') || '').toLowerCase();
      const tokens = (input.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/).filter(Boolean);
      if (type === 'password' || tokens.includes('current-password') || tokens.includes('new-password')) {
        sensitive = true;
        sensitiveReason = 'a password field is present on this page';
        break;
      }
      if (tokens.includes('one-time-code')) {
        sensitive = true;
        sensitiveReason = 'a one-time-code field is present on this page';
        break;
      }
      if (tokens.some(token => token.startsWith('cc-'))) {
        sensitive = true;
        sensitiveReason = 'a payment-card field is present on this page';
        break;
      }
    }

    const blocks = [];
    let totalChars = 0;
    let truncated = false;
    const addBlock = (kind, rawText) => {
      let text = clean(rawText);
      if (!text) return;
      if (blocks.length >= MAX_BLOCKS || totalChars >= MAX_TOTAL_CHARS) {
        truncated = true;
        return;
      }
      if (text.length > MAX_BLOCK_CHARS) {
        text = text.slice(0, MAX_BLOCK_CHARS);
        truncated = true;
      }
      if (totalChars + text.length > MAX_TOTAL_CHARS) {
        text = text.slice(0, MAX_TOTAL_CHARS - totalChars);
        truncated = true;
        if (!text) return;
      }
      totalChars += text.length;
      blocks.push({ id: 'S' + (blocks.length + 1), kind, text });
    };
    const walkBlocks = el => {
      if (SKIP_TAGS.has(el.tagName) || isEditable(el) || isHidden(el)) return;
      if (el.tagName === 'TABLE') return;
      const kind = BLOCK_KINDS[el.tagName];
      if (kind) {
        addBlock(kind, visibleText(el));
        return;
      }
      const children = Array.from(el.children);
      const hasCapturingChild = children.some(
        child =>
          BLOCK_KINDS[child.tagName] !== undefined ||
          child.tagName === 'TABLE' ||
          child.querySelector('h1,h2,h3,h4,h5,h6,p,li,blockquote,table,button,aside,output') !== null,
      );
      if (!hasCapturingChild) {
        const text = visibleText(el);
        if (text) {
          addBlock('text', text);
          return;
        }
      }
      for (const child of children) walkBlocks(child);
    };
    if (document.body) walkBlocks(document.body);

    const tables = [];
    for (const table of Array.from(document.querySelectorAll('table'))) {
      if (tables.length >= MAX_TABLES) {
        truncated = true;
        break;
      }
      if (isHidden(table) || isEditable(table)) continue;
      const captionEl = table.querySelector('caption');
      const caption = captionEl && !isHidden(captionEl) ? visibleText(captionEl).slice(0, MAX_CELL_CHARS) : '';
      const rows = [];
      let headers = [];
      for (const rowEl of Array.from(table.querySelectorAll('tr'))) {
        if (isHidden(rowEl)) continue;
        if (rows.length >= MAX_ROWS_PER_TABLE) {
          truncated = true;
          break;
        }
        const cellEls = Array.from(rowEl.querySelectorAll('th,td'));
        if (cellEls.length > MAX_CELLS_PER_ROW) truncated = true;
        const cells = cellEls.slice(0, MAX_CELLS_PER_ROW).map(cell => {
          const text = isHidden(cell) || isEditable(cell) ? '' : visibleText(cell);
          if (text.length > MAX_CELL_CHARS) truncated = true;
          return text.slice(0, MAX_CELL_CHARS);
        });
        if (cells.every(cell => cell === '')) continue;
        const rowNumber = rows.length + 1;
        // A header row is a thead row or a row of header cells only. A first
        // row mixing a th label with td values is a label+value (infobox /
        // key-value) row, not a header; treating it as one would drop it
        // from the data rows the answer layer searches.
        const isHeaderRow =
          rows.length === 0 &&
          (rowEl.closest('thead') !== null || (cellEls.length > 0 && cellEls.every(cell => cell.tagName === 'TH')));
        if (isHeaderRow) headers = cells;
        rows.push({ rowNumber, cells });
      }
      if (rows.length > 0) tables.push({ id: 'T' + (tables.length + 1), caption, headers, rows });
    }

    return {
      url: window.location.href,
      title: document.title || '',
      blocks,
      tables,
      truncated,
      sensitive,
      sensitiveReason,
    };
  }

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
  const CURRENCY_SYMBOLS = { $: 'USD', '€': 'EUR', '£': 'GBP', '₹': 'INR', '¥': 'JPY' };
  const CURRENCY_CODES = ['USD', 'EUR', 'GBP', 'INR', 'JPY', 'AUD', 'CAD'];

  function parseNumber(cell) {
    let text = String(cell).trim();
    if (!text) return null;
    let currency = null;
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
    text = text.trim().replace(/,/g, '');
    const match = text.match(/^(-?\d+(?:\.\d+)?)\s*(?:[a-z%]+)?$/i);
    if (!match) return null;
    const value = Number(match[1]);
    return Number.isFinite(value) ? { value, currency } : null;
  }

  function formatNumber(value) {
    return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  }

  function questionTerms(question) {
    return Array.from(
      new Set(
        question
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter(term => term.length > 1 && !STOPWORDS.has(term)),
      ),
    );
  }

  function dataRows(table) {
    return table.headers.length > 0 ? table.rows.filter(row => row.rowNumber > 1) : table.rows;
  }

  function rowCitation(table, row) {
    return '[' + table.id + ' R' + row.rowNumber + ']';
  }

  function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Question verbs that name a labelled (infobox-style) row without using the
  // row's own word: "when did he die?" asks for the "Died" row, "when was she
  // born?" for "Born". Matching only the literal label misses those, and the
  // question then falls through to prose matchers that can answer wrongly.
  const LABEL_INTENTS = [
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

  function normalizeLabel(cell) {
    return String(cell)
      .trim()
      .toLowerCase()
      .replace(/[:\s]+$/, '');
  }

  // A row that reads as label + value(s), e.g. an infobox Born/Died row.
  function isLabelledRow(row) {
    const label = (row.cells[0] || '').trim();
    if (row.cells.length < 2 || !label || label.length > 60) return false;
    if (label.split(/\s+/).length > 5) return false;
    if (parseNumber(label) !== null) return false;
    return row.cells.slice(1).some(cell => cell.trim() !== '');
  }

  // Answer from labelled rows the question names, directly ("what is the
  // Born row?") or by intent ("when did he die?" -> Died row). Several
  // matches are all returned, so an elliptical "born and died?" gets both.
  // Labelled rows outrank prose matchers: the row is the page's own
  // structured answer to exactly this question.
  function answerFromLabelledRows(snapshot, question) {
    const questionLower = question.toLowerCase();
    const matched = [];
    const seen = new Set();
    const add = (table, row) => {
      const key = table.id + ' R' + row.rowNumber;
      if (seen.has(key) || matched.length >= 5) return;
      seen.add(key);
      matched.push({ table, row });
    };

    // Direct: the question uses the row's label as a whole phrase.
    for (const table of snapshot.tables) {
      for (const row of dataRows(table)) {
        if (!isLabelledRow(row)) continue;
        const label = normalizeLabel(row.cells[0] || '');
        if (label.length < 2) continue;
        const pattern = new RegExp('(^|[^a-z0-9])' + escapeRegExp(label) + '([^a-z0-9]|$)');
        if (pattern.test(questionLower)) add(table, row);
      }
    }

    // Intent: the question's verb maps to a label it never literally uses.
    const triggered = LABEL_INTENTS.filter(intent => intent.question.test(questionLower));
    const missing = [];
    for (const intent of triggered) {
      let found = false;
      for (const table of snapshot.tables) {
        for (const row of dataRows(table)) {
          if (!isLabelledRow(row)) continue;
          if (intent.labels.includes(normalizeLabel(row.cells[0] || ''))) {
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

  function findFilter(table, questionLower) {
    const rows = dataRows(table);
    const columnCount = Math.max(0, ...rows.map(row => row.cells.length));
    let best = null;
    for (let column = 0; column < columnCount; column++) {
      const values = new Map();
      for (const row of rows) {
        const cell = (row.cells[column] || '').trim();
        if (cell && parseNumber(cell) === null) values.set(cell, (values.get(cell) || 0) + 1);
      }
      for (const [value, hits] of values) {
        const needle = value.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp('(^|[^a-z0-9])' + needle + '([^a-z0-9]|$)');
        if (pattern.test(questionLower) && hits < rows.length && (!best || hits > best.hits)) {
          best = { column, value, hits };
        }
      }
    }
    return best ? { column: best.column, value: best.value } : null;
  }

  function sumColumn(table, rows, column) {
    const currencies = new Set();
    let sum = 0;
    for (const row of rows) {
      const parsed = parseNumber(row.cells[column] || '');
      if (!parsed) {
        return {
          error:
            'I could not sum "' + (table.headers[column] || 'column ' + (column + 1)) + '": a value is not a number.',
        };
      }
      if (parsed.currency) currencies.add(parsed.currency);
      sum += parsed.value;
    }
    if (currencies.size > 1) {
      return {
        error:
          'I will not sum "' +
          (table.headers[column] || 'column ' + (column + 1)) +
          '": it mixes currencies (' +
          Array.from(currencies).sort().join(', ') +
          ').',
      };
    }
    const currency = currencies.size === 1 ? ' ' + Array.from(currencies)[0] : '';
    const label = table.headers[column] ? 'Total ' + table.headers[column] : 'Total';
    return { text: label + ': ' + formatNumber(sum) + currency + '.' };
  }

  function answerFromTable(snapshot, question) {
    const questionLower = question.toLowerCase();
    const wantsSum = /\b(total|sum|add|combined|altogether)\b/.test(questionLower);
    const wantsCount = /\b(how many|count|number of)\b/.test(questionLower);
    for (const table of snapshot.tables) {
      const rows = dataRows(table);
      if (rows.length === 0) continue;
      const filter = findFilter(table, questionLower);
      if (!filter && !wantsSum && !wantsCount) continue;
      if (!filter) {
        const named =
          table.headers.some(header => header && questionLower.includes(header.toLowerCase())) ||
          (table.caption && questionLower.includes(table.caption.toLowerCase()));
        if (!named && snapshot.tables.length > 1) continue;
      }
      const matched = filter
        ? rows.filter(row => (row.cells[filter.column] || '').trim().toLowerCase() === filter.value.toLowerCase())
        : rows;
      const citations = matched.map(row => '[' + table.id + ' R' + row.rowNumber + ']');
      const lines = [];
      const headerName = filter ? table.headers[filter.column] : undefined;
      const subject = filter
        ? headerName
          ? headerName + ' = ' + filter.value
          : filter.value
        : table.caption || 'table ' + table.id;
      lines.push(matched.length + ' of ' + rows.length + ' rows match ' + subject + '.');
      for (const row of matched) {
        lines.push('- ' + row.cells.join(' | ') + ' [' + table.id + ' R' + row.rowNumber + ']');
      }
      if (wantsSum || filter) {
        const columnCount = Math.max(0, ...rows.map(row => row.cells.length));
        for (let column = 0; column < columnCount; column++) {
          if (filter && column === filter.column) continue;
          const numeric = matched.length > 0 && matched.every(row => parseNumber(row.cells[column] || '') !== null);
          if (!numeric) continue;
          const result = sumColumn(table, matched, column);
          lines.push(result.text || result.error);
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

  function isDeadlineSentence(sentence) {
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

  // Only a question that asks about a deadline gets the deadline answer;
  // a bare "when ...?" is not one ("when did he die?" must not land here).
  function isDeadlineQuestion(question) {
    return /\b(deadline|due|closing|closes|close|submit|submission|expires?|expiry|ends?|ending)\b/i.test(question);
  }

  function answerDeadline(snapshot, question) {
    // Score deadline sentences by overlap with the question's own terms, so
    // "when is the review deadline?" prefers the review sentence over an
    // unrelated deadline elsewhere on the page. Earliest wins ties.
    const terms = questionTerms(question).filter(term => !DEADLINE_TERMS.has(term));
    let best = null;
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

  function answerByKeywords(snapshot, question) {
    const terms = questionTerms(question);
    if (terms.length === 0) return null;
    const scored = [];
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
        if (score > 0) scored.push({ score, text: joined, citation: '[' + table.id + ' R' + row.rowNumber + ']' });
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

  // Split a compound question into its sub-questions: "When was X born and
  // when did he die?", "..., where did she live?", or two questions in one
  // message. A clause only counts as a sub-question when it starts with an
  // interrogative, so "which items are overdue and ready?" stays whole.
  function splitCompoundQuestion(question) {
    const trimmed = question.trim();
    let parts;
    if ((trimmed.match(/\?/g) || []).length > 1) {
      parts = trimmed.split('?');
    } else {
      parts = trimmed.split(
        /\s*(?:,|;)\s*(?=(?:when|what|who|where|why|how|which)\b)|\s+and\s+(?=(?:when|what|who|where|why|how|which)\b)/i,
      );
    }
    parts = parts.map(part => part.trim().replace(/[?.\s]+$/, '')).filter(part => part.split(/\s+/).length >= 2);
    return parts.length > 1 ? parts : null;
  }

  // A trailing sum/count clause that only names a table column ("...and
  // what is the total hours?") depends on the filter in the first clause;
  // answering it alone would sum every row. Such a question stays whole so
  // the table answer applies the filter. A clause with its own subject
  // terms ("...and how many hours did he work?") is independent.
  function hasDependentTableClause(snapshot, parts) {
    const earlier = parts.slice(0, -1).join(' ').toLowerCase();
    const last = (parts[parts.length - 1] || '').toLowerCase();
    if (!/\b(total|sum|add|combined|altogether|how many|count|number of)\b/.test(last)) return false;
    const columnWords = new Set();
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

  // Answer one (sub-)question, or null when nothing on the page matches.
  function answerSingle(snapshot, question) {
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

  // On-device extractive summary (.30.6), mirror of src/reader/summary.ts:
  // headings + highest-signal sentences copied from the snapshot, with
  // citations. No model, no network; labelled extractive, and a
  // model-written summary is said to need a connected model.
  const SUMMARY_STOPWORDS = new Set(
    (
      'a an the is are was were be been being and or but if then else of in on at to for with by from as it its ' +
      'this that these those i you he she we they them his her their our your my me him us not no do does did ' +
      'have has had will would can could should may might than so such into over under more most other some any ' +
      'each also just about after before between through during out up down off again further once here there ' +
      'when where why how all both few own same too very'
    ).split(' '),
  );
  const SUMMARY_BOILERPLATE =
    /\b(cookie|subscribe|sign up|sign in|log in|advertisement|all rights reserved|privacy policy|terms of (?:use|service)|newsletter|follow us|share this|skip to)\b/i;
  const LOCAL_SUMMARY_LABEL =
    'On-device summary (extractive: headings and sentences copied from the page, computed locally — nothing was sent anywhere). ' +
    'A model-written summary needs a connected model in LumaTrail settings.';

  function isSummaryRequest(question) {
    const text = String(question || '')
      .trim()
      .toLowerCase();
    if (!text) return false;
    return (
      /\b(summarize|summarise|summary|tl;?dr)\b/.test(text) ||
      /\b(key|main|important) (points|takeaways|ideas)\b/.test(text) ||
      /\bwhat is (this|the) (page|article|document) about\b/.test(text) ||
      /^(give me )?(an? )?(overview|gist)\b/.test(text)
    );
  }

  function summaryTerms(text) {
    return text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(term => term.length > 2 && !SUMMARY_STOPWORDS.has(term));
  }

  function keySentences(snapshot, max) {
    const limit = max || 5;
    const frequency = new Map();
    for (const block of snapshot.blocks) {
      if (block.kind === 'button') continue;
      for (const term of summaryTerms(block.text)) frequency.set(term, (frequency.get(term) || 0) + 1);
    }
    const candidates = [];
    let order = 0;
    for (const block of snapshot.blocks) {
      if (block.kind === 'heading' || block.kind === 'button') continue;
      const sentences = block.text
        .split(/(?<=[.!?])\s+(?=[A-Z0-9"“'(])/)
        .map(sentence => sentence.trim())
        .filter(Boolean);
      for (const sentence of sentences) {
        order += 1;
        if (sentence.length < 40 || sentence.length > 340) continue;
        if (SUMMARY_BOILERPLATE.test(sentence)) continue;
        const terms = summaryTerms(sentence);
        if (terms.length < 5) continue;
        const signal = terms.reduce((sum, term) => sum + Math.log1p(frequency.get(term) || 0), 0);
        const score = signal / Math.sqrt(terms.length) + Math.max(0, 2 - order / 6);
        candidates.push({ sentence, blockId: block.id, order, score });
      }
    }
    const picked = [];
    for (const candidate of [...candidates].sort((a, b) => b.score - a.score)) {
      if (picked.length >= limit) break;
      const words = new Set(summaryTerms(candidate.sentence));
      const nearDuplicate = picked.some(other => {
        const otherWords = new Set(summaryTerms(other.sentence));
        const shared = [...words].filter(word => otherWords.has(word)).length;
        return shared / Math.max(1, Math.min(words.size, otherWords.size)) > 0.7;
      });
      if (!nearDuplicate) picked.push(candidate);
    }
    return picked
      .sort((a, b) => a.order - b.order)
      .map(candidate => ({ sentence: candidate.sentence, citation: '[' + candidate.blockId + ']' }));
  }

  function summarizeSnapshot(snapshot) {
    if (snapshot.sensitive) {
      return {
        text:
          'I will not read this page: ' +
          (snapshot.sensitiveReason || 'a sensitive field is present') +
          '. Nothing from it was kept. End the session or move to another page.',
        citations: [],
        refused: true,
        truncated: snapshot.truncated,
      };
    }
    const lines = [LOCAL_SUMMARY_LABEL, ''];
    if (snapshot.title) lines.push(snapshot.title);
    const headings = snapshot.blocks.filter(block => block.kind === 'heading' && block.text.trim());
    const citations = [];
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
        lines.push(
          '- ' + label + ': ' + dataCount + ' data row' + (dataCount === 1 ? '' : 's') + ' [' + table.id + ']',
        );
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

  function answerQuestion(snapshot, question) {
    const truncatedNote = snapshot.truncated
      ? '\nNote: this page was truncated to fit the reader limits, so the answer may be incomplete.'
      : '';
    if (snapshot.sensitive) {
      return {
        text:
          'I will not read this page: ' +
          (snapshot.sensitiveReason || 'a sensitive field is present') +
          '. Nothing from it was kept. End the session or move to another page.',
        citations: [],
        refused: true,
        truncated: snapshot.truncated,
      };
    }
    const trimmed = String(question || '').trim();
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
    let chosen = null;
    const parts = splitCompoundQuestion(trimmed);
    if (parts && !hasDependentTableClause(snapshot, parts)) {
      const answers = parts.map(part => answerSingle(snapshot, part));
      if (answers.some(answer => answer !== null)) {
        const lines = [];
        const citations = [];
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

  return { extractPageSnapshot, answerQuestion, isSummaryRequest, keySentences, summarizeSnapshot };
})();

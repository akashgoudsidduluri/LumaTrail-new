// LumaTrail Reader core (plain JS mirror of src/reader in the full agent).
// Duplication is deliberate: this standalone extension must load unpacked
// with no build step, so it cannot import the TypeScript core. Keep the
// behaviour of extractPageSnapshot and answerQuestion in sync with
// src/reader/extract.ts and src/reader/answer.ts; the unit tests there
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
        const isHeaderRow =
          rows.length === 0 && (cellEls.some(cell => cell.tagName === 'TH') || rowEl.closest('thead') !== null);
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

  function dataRows(table) {
    return table.headers.length > 0 ? table.rows.filter(row => row.rowNumber > 1) : table.rows;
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

  function answerDeadline(snapshot) {
    for (const block of snapshot.blocks) {
      if (!/\b(deadline|due|closes|closing|submit by|ends?)\b/i.test(block.text)) continue;
      const sentences = block.text.split(/(?<=[.!?])\s+/);
      const sentence =
        sentences.find(part => /\b(deadline|due|closes|closing|submit by|ends?)\b/i.test(part)) || block.text;
      return { text: 'The page says: "' + sentence.trim() + '" [' + block.id + ']', citations: ['[' + block.id + ']'] };
    }
    return null;
  }

  function answerByKeywords(snapshot, question) {
    const terms = Array.from(
      new Set(
        question
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter(term => term.length > 1 && !STOPWORDS.has(term)),
      ),
    );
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
    if (!trimmed) {
      return {
        text: 'Ask a question about the visible text on this page.' + truncatedNote,
        citations: [],
        refused: false,
        truncated: snapshot.truncated,
      };
    }
    const tableAnswer = answerFromTable(snapshot, trimmed);
    const deadlineAnswer = /\b(deadline|due|when|closes|closing)\b/i.test(trimmed) ? answerDeadline(snapshot) : null;
    const chosen =
      deadlineAnswer && !tableAnswer
        ? deadlineAnswer
        : tableAnswer && !deadlineAnswer
          ? tableAnswer
          : deadlineAnswer && tableAnswer && /\b(deadline|due)\b/i.test(trimmed)
            ? deadlineAnswer
            : tableAnswer || deadlineAnswer || answerByKeywords(snapshot, trimmed);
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

  return { extractPageSnapshot, answerQuestion };
})();

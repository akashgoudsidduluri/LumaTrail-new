import type { ReaderSnapshot } from './snapshot';

/**
 * Extract a bounded snapshot of the visible text and tables of the page.
 *
 * This function is passed by reference to chrome.scripting.executeScript,
 * which serializes its source and runs it in the page's isolated world.
 * It must therefore stay fully self-contained: no imports, no closures over
 * module state, no helpers defined outside it. Everything it needs is
 * declared inside the body. (The `ReaderSnapshot` import above is type-only
 * and erased at compile time.)
 *
 * Rules:
 * - Visible text only: hidden, display:none, visibility:hidden/collapse,
 *   opacity:0 and aria-hidden subtrees are skipped.
 * - Form control values are never read: input/textarea/select subtrees are
 *   skipped entirely, as are editable (contenteditable) areas.
 * - script/style/noscript/iframe/svg/canvas/media subtrees are skipped;
 *   iframe content is never entered.
 * - A password, payment-card (autocomplete cc-*) or one-time-code field
 *   anywhere in the document marks the snapshot sensitive, and the answer
 *   layer then refuses to answer from it at all.
 * - Bounded: caps on blocks, characters, tables, rows and cells set the
 *   truncated flag instead of growing without limit.
 * - Read-only: nothing on the page is clicked, typed into or changed.
 */
export function extractPageSnapshot(): ReaderSnapshot {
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
  const BLOCK_KINDS: Record<string, string> = {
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

  const clean = (value: string): string => value.replace(/\s+/g, ' ').trim();

  const isHidden = (el: Element): boolean => {
    const htmlEl = el as HTMLElement;
    if (htmlEl.hidden) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if ((el as HTMLInputElement).type === 'hidden') return true;
    const style = window.getComputedStyle(el);
    if (style.display === 'none') return true;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return true;
    if (style.opacity === '0') return true;
    return false;
  };

  const isEditable = (el: Element): boolean => {
    const htmlEl = el as HTMLElement;
    if (htmlEl.isContentEditable) return true;
    const attr = el.getAttribute('contenteditable');
    return attr !== null && attr !== 'false';
  };

  // Visible text of a subtree, honouring the same skip rules. Form control
  // values are never touched: those subtrees are skipped before any read.
  const visibleText = (node: Node): string => {
    let out = '';
    const walk = (current: Node): void => {
      if (current.nodeType === Node.TEXT_NODE) {
        out += ' ' + (current.textContent ?? '');
        return;
      }
      if (current.nodeType !== Node.ELEMENT_NODE) return;
      const el = current as Element;
      if (SKIP_TAGS.has(el.tagName) || isEditable(el) || isHidden(el)) return;
      for (const child of Array.from(el.childNodes)) walk(child);
    };
    walk(node);
    return clean(out);
  };

  // Sensitive-field detection scans the whole document, visible or not:
  // a sign-in or payment form anywhere on the page means we refuse.
  let sensitive = false;
  let sensitiveReason: string | null = null;
  for (const input of Array.from(document.querySelectorAll('input'))) {
    const type = (input.getAttribute('type') ?? '').toLowerCase();
    const autocomplete = (input.getAttribute('autocomplete') ?? '').toLowerCase();
    const tokens = autocomplete.split(/\s+/).filter(Boolean);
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

  const blocks: ReaderSnapshot['blocks'] = [];
  let totalChars = 0;
  let truncated = false;

  const addBlock = (kind: string, rawText: string): void => {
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
    blocks.push({ id: 'S' + (blocks.length + 1), kind: kind as ReaderSnapshot['blocks'][number]['kind'], text });
  };

  const walkBlocks = (el: Element): void => {
    if (SKIP_TAGS.has(el.tagName) || isEditable(el) || isHidden(el)) return;
    // Tables are captured separately with row numbers; do not duplicate
    // their cells as loose blocks.
    if (el.tagName === 'TABLE') return;
    const kind = BLOCK_KINDS[el.tagName];
    if (kind) {
      addBlock(kind, visibleText(el));
      return;
    }
    // Generic containers: capture direct text only when no child element
    // would capture it itself, so nothing is counted twice.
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

  const tables: ReaderSnapshot['tables'] = [];
  for (const table of Array.from(document.querySelectorAll('table'))) {
    if (tables.length >= MAX_TABLES) {
      truncated = true;
      break;
    }
    if (isHidden(table) || isEditable(table)) continue;
    const captionEl = table.querySelector('caption');
    const caption = captionEl && !isHidden(captionEl) ? visibleText(captionEl).slice(0, MAX_CELL_CHARS) : '';
    const rows: ReaderSnapshot['tables'][number]['rows'] = [];
    let headers: string[] = [];
    const rowEls = Array.from(table.querySelectorAll('tr'));
    for (let index = 0; index < rowEls.length; index++) {
      const rowEl = rowEls[index] as Element;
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
      // Row numbers count from the top of the table including the header,
      // matching what the reader sees on the page.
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
    if (rows.length > 0) {
      tables.push({ id: 'T' + (tables.length + 1), caption, headers, rows });
    }
  }

  return {
    url: window.location.href,
    title: document.title ?? '',
    blocks,
    tables,
    truncated,
    sensitive,
    sensitiveReason,
  };
}

/**
 * Minimal on-device PDF generation for agent-authored documents.
 *
 * No external service, no print dialog, no navigation to chrome://, file://
 * or data: URLs: the document text (already redacted by the caller) is laid
 * out as plain PDF pages here and handed to the existing approved download
 * path. Output is pure ASCII (non-WinAnsi characters become '?', PDF string
 * escapes are octal), so the string's bytes are exactly the file's bytes and
 * it can travel through the text blob path unchanged.
 *
 * Layout is deliberately simple: A4, Helvetica, Markdown-ish headings (#,
 * ##), bullets (- or *), wrapped paragraphs, page numbers. It is a readable
 * report, not a typesetter.
 */
import { redactText } from './redaction';

export const MAX_PDF_PAGES = 20;
export const MAX_PDF_CHARS = 120_000;

export interface PdfDocument {
  /** ASCII string; its UTF-8 bytes are the PDF file bytes. */
  content: string;
  bytes: number;
  pages: number;
  redactions: number;
}

interface Line {
  text: string;
  size: number;
  bold: boolean;
  gapBefore: number;
}

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 56;
const USABLE = PAGE_W - MARGIN * 2;

/** WinAnsi-safe text: common punctuation mapped, the rest '?'. */
function sanitize(text: string): string {
  return text
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/…/g, '...')
    .replace(/•/g, '-')
    .replace(/₹/g, 'Rs.')
    .replace(/[^\x20-\x7e\n]/g, '?');
}

/** Escapes a PDF literal string; output stays ASCII. */
function pdfString(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** Approximate Helvetica character width in points at a font size. */
function textWidth(text: string, size: number, bold: boolean): number {
  let units = 0;
  for (const ch of text) {
    if ('ilj.,:;!|\' '.includes(ch)) units += 0.28;
    else if ('mwMW@%'.includes(ch)) units += 0.85;
    else if (ch >= 'A' && ch <= 'Z') units += 0.68;
    else units += 0.52;
  }
  return units * size * (bold ? 1.04 : 1);
}

function wrap(text: string, size: number, bold: boolean, indent: number): string[] {
  const max = USABLE - indent;
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (textWidth(candidate, size, bold) <= max || !current) {
      // A single over-long word (URL) is hard-split rather than overflow.
      if (!current && textWidth(word, size, bold) > max) {
        let rest = word;
        while (textWidth(rest, size, bold) > max) {
          let cut = rest.length;
          while (cut > 1 && textWidth(rest.slice(0, cut), size, bold) > max) cut -= 1;
          lines.push(rest.slice(0, cut));
          rest = rest.slice(cut);
        }
        current = rest;
      } else {
        current = candidate;
      }
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

/** Markdown-ish source to laid-out lines. Links keep their text + URL. */
function layout(title: string, body: string): Line[] {
  const lines: Line[] = [];
  for (const wrapped of wrap(title, 19, true, 0)) lines.push({ text: wrapped, size: 19, bold: true, gapBefore: 0 });
  lines.push({ text: '', size: 11, bold: false, gapBefore: 6 });
  for (const raw of body.split('\n')) {
    const line = raw
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .trimEnd();
    if (!line.trim()) {
      lines.push({ text: '', size: 11, bold: false, gapBefore: 4 });
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line.trim());
    if (heading) {
      const size = heading[1]!.length === 1 ? 16 : heading[1]!.length === 2 ? 13.5 : 12;
      for (const wrapped of wrap(heading[2]!, size, true, 0))
        lines.push({ text: wrapped, size, bold: true, gapBefore: 12 });
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      const wrapped = wrap(bullet[1]!, 11, false, 18);
      wrapped.forEach((w, i) =>
        lines.push({ text: i === 0 ? `-  ${w}` : `    ${w}`, size: 11, bold: false, gapBefore: i === 0 ? 3 : 0 }),
      );
      continue;
    }
    for (const wrapped of wrap(line.trim(), 11, false, 0))
      lines.push({ text: wrapped, size: 11, bold: false, gapBefore: 3 });
  }
  return lines;
}

/**
 * Builds a PDF from a title and Markdown-ish body. Throws with a
 * model-readable reason when the document exceeds the bounds.
 */
export function generatePdf(input: { title: string; content: string }): PdfDocument {
  const rawTitle = typeof input.title === 'string' ? input.title.trim() : '';
  const rawBody = typeof input.content === 'string' ? input.content : '';
  if (!rawTitle) throw new Error('title must not be empty.');
  if (!rawBody.trim()) throw new Error('content must not be empty.');
  if (rawBody.length > MAX_PDF_CHARS) throw new Error(`content is longer than ${MAX_PDF_CHARS} characters.`);
  const titleRedacted = redactText(rawTitle);
  const bodyRedacted = redactText(rawBody);
  const redactions =
    titleRedacted.redactions.reduce((n, r) => n + r.count, 0) +
    bodyRedacted.redactions.reduce((n, r) => n + r.count, 0);
  const title = sanitize(titleRedacted.text).slice(0, 200);
  const lines = layout(title, sanitize(bodyRedacted.text));

  // Paginate.
  const pages: Line[][] = [[]];
  let y = PAGE_H - MARGIN;
  for (const line of lines) {
    const height = line.size * 1.35 + line.gapBefore;
    if (y - height < MARGIN + 18 && pages[pages.length - 1]!.length) {
      pages.push([]);
      if (pages.length > MAX_PDF_PAGES) throw new Error(`document is longer than ${MAX_PDF_PAGES} pages.`);
      y = PAGE_H - MARGIN;
    }
    pages[pages.length - 1]!.push(line);
    y -= height;
  }

  // Objects: 1 catalog, 2 pages, 3/4 fonts, then page+content pairs.
  const objects: string[] = [];
  const pageIds = pages.map((_, i) => 5 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
  pages.forEach((pageLines, index) => {
    const stream: string[] = [];
    let cursor = PAGE_H - MARGIN;
    for (const line of pageLines) {
      cursor -= line.gapBefore + line.size;
      if (line.text) {
        stream.push(
          `BT /${line.bold ? 'F2' : 'F1'} ${line.size} Tf ${MARGIN} ${cursor.toFixed(1)} Td (${pdfString(line.text)}) Tj ET`,
        );
      }
      cursor -= line.size * 0.35;
    }
    stream.push(
      `BT /F1 9 Tf ${PAGE_W / 2 - 14} ${MARGIN - 24} Td (${index + 1} / ${pages.length}) Tj ET`,
    );
    const content = stream.join('\n');
    objects[pageIds[index]!] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageIds[index]! + 1} 0 R >>`;
    objects[pageIds[index]! + 1] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefAt = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return { content: pdf, bytes: pdf.length, pages: pages.length, redactions };
}

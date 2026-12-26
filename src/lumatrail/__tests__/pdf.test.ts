import { describe, expect, it } from 'vitest';
import { generatePdf, MAX_PDF_CHARS } from '../pdf';
import { checkPdf } from '../../agent/pdf-tool';

describe('generatePdf', () => {
  it('produces real PDF bytes: header, xref, EOF, ASCII only', () => {
    const pdf = generatePdf({
      title: 'LumaTrail report',
      content: '## What it is\n\nA privacy-first browser agent.\n\n- Ask mode by default\n- Zero-network reader',
    });
    expect(pdf.content.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdf.content).toContain('xref');
    expect(pdf.content.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdf.pages).toBe(1);
    expect(pdf.bytes).toBe(pdf.content.length);
    // ASCII only, so string bytes == file bytes through the blob path.
    // eslint-disable-next-line no-control-regex
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(pdf.content)).toBe(true);
    expect(pdf.content).toContain('(LumaTrail report)');
    expect(pdf.content).toContain('/Count 1');
  });

  it('paginates long documents and counts pages', () => {
    const body = Array.from(
      { length: 200 },
      (_, i) => `Paragraph ${i} with enough words to take a line or two here.`,
    ).join('\n\n');
    const pdf = generatePdf({ title: 'Long', content: body });
    expect(pdf.pages).toBeGreaterThan(1);
    expect(pdf.content).toContain(`/Count ${pdf.pages}`);
  });

  it('escapes PDF string syntax and sanitizes non-WinAnsi text', () => {
    const pdf = generatePdf({ title: 'A (test) \\ title ₹', content: 'Cost ₹1,499 — “quoted” (paren) \\ slash' });
    expect(pdf.content).toContain('\\(test\\)');
    expect(pdf.content).toContain('Rs.1,499');
    // eslint-disable-next-line no-control-regex
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(pdf.content)).toBe(true);
  });

  it('redacts secrets before generation', () => {
    const pdf = generatePdf({
      title: 'T',
      content: 'api_key=antseed_1234567890abcdefghijklmnopqrstuv and mail a@example.com',
    });
    expect(pdf.content).not.toContain('antseed_1234');
    expect(pdf.redactions).toBeGreaterThan(0);
  });

  it('enforces bounds with model-readable errors', () => {
    expect(() => generatePdf({ title: '', content: 'x' })).toThrow(/title/);
    expect(() => generatePdf({ title: 'T', content: ' ' })).toThrow(/content/);
    expect(() => generatePdf({ title: 'T', content: 'x'.repeat(MAX_PDF_CHARS + 1) })).toThrow(/longer/);
    const huge = Array.from({ length: 1200 }, (_, i) => `Line ${i} of a very long document that keeps going.`).join(
      '\n\n',
    );
    expect(() => generatePdf({ title: 'T', content: huge })).toThrow(/pages/);
  });
});

describe('checkPdf', () => {
  it('accepts a plain .pdf name', () => {
    expect(checkPdf({ filename: 'repo-report.pdf', title: 'T', content: 'body' }).ok).toBe(true);
  });
  it('refuses folders, hidden names and wrong extensions', () => {
    for (const filename of ['../x.pdf', 'a/b.pdf', '.hidden.pdf', 'report.html', 'report.pdf.exe', '']) {
      expect(checkPdf({ filename, title: 'T', content: 'body' }).ok).toBe(false);
    }
  });
  it('refuses empty title/content', () => {
    expect(checkPdf({ filename: 'x.pdf', title: '', content: 'b' }).ok).toBe(false);
    expect(checkPdf({ filename: 'x.pdf', title: 'T', content: ' ' }).ok).toBe(false);
  });
});

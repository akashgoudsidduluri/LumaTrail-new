// `save_pdf`: a real PDF of a document the agent authored, generated on
// device (src/lumatrail/pdf.ts) and saved through the same approved
// file-save path as `create_brief`. This exists because "give me a PDF"
// otherwise tempts the model into chrome://downloads, file:/// and data:
// navigations, which are refused by policy and cannot print anyway. The
// user always sees a preview of the document text and must approve before
// anything is saved, in Ask and Auto mode alike.
import type { AgentTool } from './tools';

export const SAVE_PDF_TOOL: AgentTool = {
  name: 'save_pdf',
  source: 'agent',
  group: 'files',
  description:
    'Create a real PDF from a document you authored; user approves a preview before saving. Use whenever the user ' +
    'asks for a PDF. Content is Markdown-ish: #/## headings, - bullets, paragraphs, [text](https://…) links. Max 20 pages.',
  parameters: {
    type: 'object',
    properties: {
      filename: { type: 'string', description: 'Plain .pdf file name' },
      title: { type: 'string', description: 'Document title' },
      content: {
        type: 'string',
        description: 'Whole document, Markdown-ish text',
      },
    },
    required: ['filename', 'title', 'content'],
    additionalProperties: false,
  },
};

export type PdfCheck =
  | { ok: true; filename: string; title: string; content: string }
  | { ok: false; reason: string };

/** Validates a `save_pdf` call; errors are written for the model to fix. */
export function checkPdf(args: Record<string, unknown>): PdfCheck {
  const raw = typeof args.filename === 'string' ? args.filename.trim() : '';
  // Same plain-name rule as save_file: no folders, no hidden file.
  // eslint-disable-next-line no-control-regex
  if (!raw || /[/\\:*?"<>|\u0000-\u001f]/.test(raw) || raw.startsWith('.') || raw.length > 120) {
    return { ok: false, reason: 'filename must be a plain file name, such as report.pdf, without folders.' };
  }
  if (!/\.pdf$/i.test(raw)) return { ok: false, reason: 'filename must end in .pdf.' };
  const title = typeof args.title === 'string' ? args.title.trim().slice(0, 200) : '';
  if (!title) return { ok: false, reason: 'title must not be empty.' };
  const content = typeof args.content === 'string' ? args.content : '';
  if (!content.trim()) return { ok: false, reason: 'content must not be empty.' };
  return { ok: true, filename: raw, title, content };
}

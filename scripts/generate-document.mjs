// Generate a source-backed document (Markdown + printable standalone HTML)
// from research-notes JSON, using src/lumatrail/document.ts. No network.
//
// Usage:
//   node scripts/generate-document.mjs <input.json> [--out-md <path>] [--out-html <path>]
//   node scripts/generate-document.mjs --help
//
// Input shape (see docs/document-generation.md):
//   { "title": "...", "sources": [{ "id": "S1", "title": "...", "url": "https://...",
//       "excerpt": "...", "capturedAt": "2026-12-25T00:00:00Z" }],
//     "sections": [{ "heading": "Findings",
//       "claims": [{ "text": "...", "sourceIds": ["S1"] }, { "text": "unsourced" }] }],
//     "provenance": { "mode": "live|simulated|fixture", "model": "...", "provider": "...",
//       "generatedAt": "2026-12-25T00:00:00Z" } }
// Flat "claims" may be used instead of "sections". Claims whose sourceIds do
// not resolve are labelled Unverified; sources are never invented.
//
// Defaults: outputs sit next to the input with .md/.html extensions.
// Existing output files are overwritten only when named explicitly or by
// that default rule — check the paths printed on success.
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const args = process.argv.slice(2);
if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
  console.log(
    'Usage: node scripts/generate-document.mjs <input.json> [--out-md <path>] [--out-html <path>]\n' +
      'See docs/document-generation.md for the input shape.',
  );
  process.exit(args.length === 0 ? 1 : 0);
}

let inputPath = '';
let outMd = '';
let outHtml = '';
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out-md') outMd = args[++i] ?? '';
  else if (args[i] === '--out-html') outHtml = args[++i] ?? '';
  else if (!inputPath) inputPath = args[i];
  else throw new Error(`unexpected argument: ${args[i]}`);
}
if (!inputPath) throw new Error('an input JSON path is required');

const root = new URL('..', import.meta.url).pathname;

// Transpile the two pure TS modules with the repo's own TypeScript into a
// temp dir (document.ts imports ./redaction without an extension, which
// Node cannot resolve directly). Nothing is fetched; no new dependency.
async function loadGenerator() {
  const dir = await mkdtemp(join(tmpdir(), 'lumatrail-docgen-'));
  for (const name of ['redaction', 'document']) {
    const source = await readFile(join(root, 'src/lumatrail', `${name}.ts`), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      fileName: `${name}.ts`,
    });
    await writeFile(join(dir, `${name}.mjs`), outputText.replace("from './redaction'", "from './redaction.mjs'"));
  }
  return import(pathToFileURL(join(dir, 'document.mjs')).href);
}

const input = JSON.parse(await readFile(inputPath, 'utf8'));
const { generateDocument } = await loadGenerator();
const doc = generateDocument(input);

const stem = basename(inputPath).replace(/\.json$/i, '');
outMd ||= join(dirname(inputPath), `${stem}.md`);
outHtml ||= join(dirname(inputPath), `${stem}.html`);
await writeFile(outMd, doc.markdown);
await writeFile(outHtml, doc.html);

console.log(`wrote ${outMd}`);
console.log(`wrote ${outHtml}`);
console.log(
  `claims ${doc.stats.claims} (sourced ${doc.stats.sourcedClaims}, unverified ${doc.stats.unverifiedClaims}); ` +
    `sources ${doc.stats.sources} (cited ${doc.stats.citedSources}); ` +
    `redactions ${doc.stats.redactions.map(r => `${r.kind} x${r.count}`).join(', ') || 'none'}`,
);
for (const warning of doc.warnings) console.log(`warning: ${warning}`);

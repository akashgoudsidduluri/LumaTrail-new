/**
 * Source-backed document generation: research notes in, Markdown + printable
 * standalone HTML out.
 *
 * The contract that matters: a citation marker is emitted only for a source
 * that was actually supplied in the input. Claims with no (resolvable)
 * source are labelled "Unverified" rather than quietly presented as fact,
 * and unknown source ids are dropped with a warning instead of being
 * turned into invented references. This module never fetches anything and
 * never invents a source; whether a cited source truly supports its claim
 * is for the reader to check against the excerpt and URL in Sources.
 *
 * All text passes through the on-device redaction policy first, HTML is
 * escaped everywhere it is interpolated, and spreadsheet-formula-like line
 * prefixes are neutralised so text copied into a sheet cannot execute.
 * Output is deterministic for a given input and generated-at timestamp.
 * The .md/.html pair matches the types `save_file` already accepts
 * (text/markdown, text/html), so the coordinator can hand either string
 * straight to that path without this module importing the agent layer.
 */
import { redactText } from './redaction';
import { BUILD_ID } from './build-id';
import { auditClaims, stripPrivateParams } from './evidence';
import type { ClaimAudit } from './evidence';
import type { RedactionCount } from './redaction';

export type DocumentMode = 'live' | 'simulated' | 'fixture';

export interface DocumentSource {
  /** Caller-chosen id that claims reference, e.g. "S1". Must be unique. */
  id: string;
  title: string;
  url: string;
  /** Short observed excerpt from the page, quoted in Sources. */
  excerpt?: string;
  /** When the page was observed, ISO 8601 preferred. */
  capturedAt?: string;
}

export interface DocumentClaim {
  text: string;
  /** Ids of supplied sources backing this claim. Empty/absent = unverified. */
  sourceIds?: string[];
  /** Stable claim ID; auto-assigned C1, C2, … when absent. */
  id?: string;
  unit?: string;
  variant?: string;
  date?: string;
  location?: string;
  item?: string;
}

export interface DocumentSection {
  heading: string;
  claims: DocumentClaim[];
}

export interface DocumentProvenance {
  /** ISO 8601 generation time. Defaults to now; pass it for determinism. */
  generatedAt?: string;
  model?: string;
  provider?: string;
  /** live = from real observed pages; simulated/fixture = synthetic input. */
  mode?: DocumentMode;
}

export interface DocumentInput {
  title: string;
  /** Flat claims, rendered under "Findings" when no sections are given. */
  claims?: DocumentClaim[];
  sections?: DocumentSection[];
  sources: DocumentSource[];
  provenance?: DocumentProvenance;
}

export interface GeneratedDocument {
  markdown: string;
  html: string;
  /** Claim-level audit: supported / cited / disputed / unverified per claim. */
  audits: ClaimAudit[];
  stats: {
    sources: number;
    citedSources: number;
    claims: number;
    sourcedClaims: number;
    unverifiedClaims: number;
    redactions: RedactionCount[];
  };
  warnings: string[];
}

/** MIME types of the two outputs; identical to the save_file allow-list. */
export const DOCUMENT_MIME = { markdown: 'text/markdown', html: 'text/html' } as const;

const MODE_LABEL: Record<DocumentMode, string> = {
  live: 'Live research (observed pages)',
  simulated: 'Simulated (synthetic input, not live research)',
  fixture: 'Fixture (synthetic input, not live research)',
};

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Neutralise spreadsheet-formula-like prefixes (OWASP CSV-injection set:
 * =, +, -, @, |, % at line start, optionally after tabs/spaces) by
 * prefixing an apostrophe, which spreadsheets treat as "text follows".
 * A leading minus/plus before a plain number is left alone.
 */
export function neutralizeFormulaPrefixes(text: string): string {
  return text
    .split('\n')
    .map(line => {
      const match = /^([\t ]*)([=+\-@|%])(.*)$/.exec(line);
      if (!match) return line;
      const [, indent, prefix, rest] = match as unknown as [string, string, string, string];
      if ((prefix === '-' || prefix === '+') && /^\d/.test(rest)) return line;
      return `${indent}'${prefix}${rest}`;
    })
    .join('\n');
}

/** Plain text for Markdown: no raw HTML, no fake links/citations/emphasis. */
function escapeMarkdown(text: string): string {
  return (
    neutralizeFormulaPrefixes(text)
      .replace(/\\/g, '\\\\')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/([`*_[\]])/g, '\\$1')
      // Our own redaction placeholders stay readable; they are not citations.
      .replace(/\\\[(redacted:[a-z-]+)\\\]/g, '[$1]')
  );
}

interface PreparedSource {
  id: string;
  number: number;
  title: string;
  urlText: string;
  href: string | null;
  excerpt: string;
  capturedAt: string;
  cited: boolean;
}

interface PreparedClaim {
  text: string;
  numbers: number[];
  id: string;
  audit?: ClaimAudit;
}

const SENSITIVE_PARAM = /token|api[-_]?key|secret|password|passwd|otp|auth|session|signature|credential/i;

/** Tracking parameters are dropped outright: a citation must not carry them. */
const TRACKING_PARAM =
  /^(utm_[a-z]+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|hsCtaTracking|vero_id|oly_anon_id|oly_enc_id|__s|rb_clickid|s_cid|mkt_tok)$/i;

/** A linkable, credential-free form of a source URL, or null href. */
function prepareUrl(raw: string, warnings: string[], sourceId: string): { urlText: string; href: string | null } {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    warnings.push(`Source "${sourceId}" has an unparseable URL; it is listed as text, not a link.`);
    return { urlText: redactText(raw.trim()).text, href: null };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    warnings.push(`Source "${sourceId}" URL scheme "${parsed.protocol}" is not linkable; listed as text only.`);
    return { urlText: redactText(raw.trim()).text, href: null };
  }
  if (parsed.username || parsed.password) {
    parsed.username = '';
    parsed.password = '';
    warnings.push(`Source "${sourceId}" URL carried credentials; they were stripped.`);
  }
  for (const key of [...parsed.searchParams.keys()]) {
    if (TRACKING_PARAM.test(key)) parsed.searchParams.delete(key);
    else if (SENSITIVE_PARAM.test(key)) parsed.searchParams.set(key, 'redacted');
  }
  const stripped = stripPrivateParams(parsed.href);
  if (stripped) {
    const reparsed = new URL(stripped);
    for (const key of [...parsed.searchParams.keys()]) {
      if (!reparsed.searchParams.has(key)) parsed.searchParams.delete(key);
    }
  }
  parsed.hash = '';
  const href = parsed.href;
  return { urlText: redactText(href).text, href };
}

function prepareCapturedAt(raw: string | undefined, warnings: string[], sourceId: string): string {
  if (!raw) return '';
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    warnings.push(`Source "${sourceId}" captured-at "${raw}" is not a valid date; omitted.`);
    return '';
  }
  return parsed.toISOString();
}

export function generateDocument(input: DocumentInput, options: { generatedAt?: string } = {}): GeneratedDocument {
  if (!input || typeof input !== 'object') throw new TypeError('document input must be an object');
  if (!Array.isArray(input.sources)) throw new TypeError('document input.sources must be an array');

  const warnings: string[] = [];
  const redactionTotals = new Map<string, number>();
  const clean = (value: unknown): string => {
    const result = redactText(typeof value === 'string' ? value : '');
    for (const { kind, count } of result.redactions) {
      redactionTotals.set(kind, (redactionTotals.get(kind) ?? 0) + count);
    }
    return result.text.trim();
  };

  const title = clean(input.title) || 'Untitled research document';
  const provenance = input.provenance ?? {};
  const mode: DocumentMode = provenance.mode ?? 'live';
  const generatedAtRaw = options.generatedAt ?? provenance.generatedAt ?? new Date().toISOString();
  const generatedAtDate = new Date(generatedAtRaw);
  const generatedAt = Number.isNaN(generatedAtDate.getTime()) ? generatedAtRaw : generatedAtDate.toISOString();
  const model = clean(provenance.model);
  const provider = clean(provenance.provider);

  // Sources keep input order; citation numbers are assigned in that order.
  const sources: PreparedSource[] = [];
  const byId = new Map<string, PreparedSource>();
  input.sources.forEach((source, index) => {
    const id = typeof source?.id === 'string' ? source.id.trim() : '';
    if (!id) throw new TypeError(`sources[${index}] has no id`);
    if (byId.has(id)) throw new TypeError(`duplicate source id "${id}"`);
    const { urlText, href } = prepareUrl(typeof source.url === 'string' ? source.url : '', warnings, id);
    const prepared: PreparedSource = {
      id,
      number: index + 1,
      title: clean(source.title) || urlText || id,
      urlText,
      href,
      excerpt: clean(source.excerpt),
      capturedAt: prepareCapturedAt(source.capturedAt, warnings, id),
      cited: false,
    };
    sources.push(prepared);
    byId.set(id, prepared);
  });

  const rawSections: DocumentSection[] =
    input.sections && input.sections.length > 0
      ? input.sections
      : [{ heading: 'Findings', claims: input.claims ?? [] }];

  let claimCount = 0;
  let sourcedCount = 0;
  const sections = rawSections.map(section => {
    const claims: PreparedClaim[] = [];
    for (const claim of section.claims ?? []) {
      const text = clean(claim?.text);
      if (!text) {
        warnings.push(`An empty claim in section "${clean(section.heading)}" was skipped.`);
        continue;
      }
      const numbers: number[] = [];
      for (const sourceId of claim.sourceIds ?? []) {
        const source = byId.get(typeof sourceId === 'string' ? sourceId.trim() : '');
        if (!source) {
          warnings.push(`Claim "${text.slice(0, 60)}" cites unknown source "${String(sourceId)}"; citation dropped.`);
          continue;
        }
        if (!numbers.includes(source.number)) numbers.push(source.number);
        source.cited = true;
      }
      numbers.sort((a, b) => a - b);
      claimCount += 1;
      if (numbers.length > 0) sourcedCount += 1;
      claims.push({
        text,
        numbers,
        id: clean(claim.id) || `C${claimCount}`,
        // Audited below once every claim is prepared.
        audit: undefined,
        // Carried for the audit via a side channel on the object.
        ...({ raw: claim } as object),
      } as PreparedClaim);
    }
    return { heading: clean(section.heading) || 'Findings', claims };
  });

  // Claim-level audit against the exact excerpts supplied (Next-Phase §2):
  // supported / cited / disputed / unverified, with unknown fields labelled.
  const auditInput = sections.flatMap(section =>
    section.claims.map(claim => {
      const raw = (claim as unknown as { raw: DocumentClaim }).raw;
      return {
        id: claim.id,
        text: claim.text,
        sourceIds: raw.sourceIds ?? [],
        unit: raw.unit,
        variant: raw.variant,
        date: raw.date,
        location: raw.location,
        item: raw.item,
      };
    }),
  );
  const { audits, counts: auditCounts } = auditClaims(
    auditInput,
    sources.map(src => ({
      id: src.id,
      title: src.title,
      url: src.href ?? src.urlText,
      excerpt: src.excerpt,
      capturedAt: src.capturedAt || undefined,
    })),
  );
  {
    let i = 0;
    for (const section of sections) for (const claim of section.claims) claim.audit = audits[i++];
  }
  const unverifiedCount = claimCount - sourcedCount;
  const redactions: RedactionCount[] = [...redactionTotals.entries()]
    .map(([kind, count]) => ({ kind: kind as RedactionCount['kind'], count }))
    .sort((a, b) => a.kind.localeCompare(b.kind));
  const redactionNote =
    redactions.length > 0
      ? `Redactions applied before generation: ${redactions.map(r => `${r.kind} ×${r.count}`).join(', ')}.`
      : 'No redactions were needed.';
  const provenanceLines = [
    `Generated by LumaTrail on ${generatedAt}.`,
    `Build: ${BUILD_ID}.`,
    `Claim audit: ${auditCounts.supported} supported, ${auditCounts.cited} cited-only, ${auditCounts.disputed} disputed, ${auditCounts.unverified} unverified (exact-passage check; see Claim evidence).`,
    `Mode: ${MODE_LABEL[mode]}.`,
    ...(model || provider ? [`Model: ${model || 'not supplied'}${provider ? ` (provider: ${provider})` : ''}.`] : []),
    `${claimCount} claim(s): ${sourcedCount} with citations, ${unverifiedCount} unverified. ` +
      `${sources.length} source(s) supplied.`,
    redactionNote,
  ];
  const methodNote =
    'Citations point only to sources supplied to the generator; a citation does not by itself prove the ' +
    'source supports the claim — check the excerpt and URL in Sources. Claims without a resolvable source ' +
    'are labelled Unverified.';

  // ---- Markdown ----
  const md: string[] = [`# ${escapeMarkdown(title)}`, ''];
  for (const line of provenanceLines) md.push(`_${escapeMarkdown(line)}_`, '');
  for (const section of sections) {
    md.push(`## ${escapeMarkdown(section.heading)}`, '');
    if (section.claims.length === 0) md.push('_No claims in this section._', '');
    for (const claim of section.claims) {
      const marker = claim.numbers.length > 0 ? ' ' + claim.numbers.map(n => `[${n}]`).join('') : ' **[Unverified]**';
      const auditTag = claim.audit ? ` (${claim.id} · ${claim.audit.status})` : '';
      md.push(`- ${escapeMarkdown(claim.text)}${marker}${auditTag}`);
    }
    md.push('');
  }
  md.push('## Sources', '');
  if (sources.length === 0) md.push('_No sources were supplied. Every claim above is unverified._', '');
  for (const source of sources) {
    const captured = source.capturedAt ? ` Captured ${source.capturedAt}.` : '';
    const notCited = source.cited ? '' : ' (supplied but not cited)';
    // A real Markdown link the reader can open; angle-bracket destination so
    // parentheses in the URL cannot break it. Non-linkable URLs stay text.
    const shown = source.href
      ? `[${escapeMarkdown(source.urlText)}](<${source.href.replace(/>/g, '%3E')}>)`
      : escapeMarkdown(source.urlText);
    md.push(`${source.number}. **${escapeMarkdown(source.title)}** — ${shown}${captured}${notCited}`);
    md.push(`   Source id: \`${source.id.replace(/`/g, "'")}\``);
    if (source.excerpt) {
      for (const line of escapeMarkdown(source.excerpt).split('\n')) md.push(`   > ${line}`);
    }
  }
  if (sources.length > 0) md.push('');
  md.push('## Claim evidence', '');
  if (audits.length === 0) md.push('_No claims to audit._', '');
  for (const audit of audits) {
    md.push(
      `- **${escapeMarkdown(audit.claimId)} · ${audit.status}** — unit: ${escapeMarkdown(audit.unit)}; variant: ${escapeMarkdown(audit.variant)}; date: ${escapeMarkdown(audit.date)}; location: ${escapeMarkdown(audit.location)}; item: ${escapeMarkdown(audit.item)}. ${escapeMarkdown(audit.reasons.join('; '))}.`,
    );
    for (const ev of audit.evidence) {
      md.push(
        `  - Source ${escapeMarkdown(ev.sourceId)}: ${escapeMarkdown(ev.sourceUrl)} (captured ${escapeMarkdown(ev.capturedAt)})`,
      );
      if (ev.passage) md.push(`    > ${escapeMarkdown(ev.passage)}`);
      else md.push('    > (no exact passage captured — unknown)');
    }
    if (audit.evidence.length === 0) md.push('  - No source: unknown.');
  }
  md.push('');
  if (warnings.length > 0) {
    md.push('## Generation warnings', '');
    for (const warning of warnings) md.push(`- ${escapeMarkdown(warning)}`);
    md.push('');
  }
  md.push('---', '', `_${escapeMarkdown(methodNote)}_`, '');
  const markdown = md.join('\n').replace(/\n{3,}/g, '\n\n');

  // ---- Standalone printable HTML: inline CSS only, no external requests.
  // The CSP forbids every load except inline styles; source URLs are plain
  // anchors the reader may choose to open, never fetched by the document.
  const htmlSections = sections
    .map(section => {
      const items =
        section.claims.length === 0
          ? '<p class="empty">No claims in this section.</p>'
          : '<ul>\n' +
            section.claims
              .map(claim => {
                const marker =
                  claim.numbers.length > 0
                    ? ' ' + claim.numbers.map(n => `<sup class="cite"><a href="#source-${n}">[${n}]</a></sup>`).join('')
                    : ' <span class="unverified">Unverified</span>';
                return `<li>${escapeHtml(neutralizeFormulaPrefixes(claim.text))}${marker}</li>`;
              })
              .join('\n') +
            '\n</ul>';
      return `<section>\n<h2>${escapeHtml(section.heading)}</h2>\n${items}\n</section>`;
    })
    .join('\n');

  const htmlSources =
    sources.length === 0
      ? '<p class="empty">No sources were supplied. Every claim above is unverified.</p>'
      : '<ol class="sources">\n' +
        sources
          .map(source => {
            const link = source.href
              ? `<a href="${escapeHtml(source.href)}" rel="noopener noreferrer">${escapeHtml(source.urlText)}</a>`
              : `<span>${escapeHtml(source.urlText)}</span>`;
            const captured = source.capturedAt
              ? ` <span class="meta">Captured ${escapeHtml(source.capturedAt)}.</span>`
              : '';
            const notCited = source.cited ? '' : ' <span class="meta">(supplied but not cited)</span>';
            const excerpt = source.excerpt
              ? `\n<blockquote>${escapeHtml(neutralizeFormulaPrefixes(source.excerpt))}</blockquote>`
              : '';
            return (
              `<li id="source-${source.number}"><strong>${escapeHtml(source.title)}</strong> — ${link}${captured}${notCited}` +
              `<br><span class="meta">Source id: ${escapeHtml(source.id)}</span>${excerpt}</li>`
            );
          })
          .join('\n') +
        '\n</ol>';

  const htmlWarnings =
    warnings.length === 0
      ? ''
      : `<section>\n<h2>Generation warnings</h2>\n<ul>\n${warnings
          .map(w => `<li>${escapeHtml(w)}</li>`)
          .join('\n')}\n</ul>\n</section>\n`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; font-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>${escapeHtml(title)}</title>
<style>
:root { color-scheme: light; }
body { font-family: Georgia, 'Times New Roman', serif; color: #1a1a1a; background: #fff; margin: 0; padding: 2.5rem 1.25rem; line-height: 1.55; }
main { max-width: 46rem; margin: 0 auto; }
h1 { font-size: 1.7rem; line-height: 1.25; margin: 0 0 1rem; }
h2 { font-size: 1.2rem; margin: 2rem 0 0.6rem; border-bottom: 1px solid #ccc; padding-bottom: 0.25rem; }
.provenance { font-family: system-ui, sans-serif; font-size: 0.85rem; color: #444; background: #f4f4f2; border: 1px solid #ddd; border-radius: 6px; padding: 0.8rem 1rem; }
.provenance p { margin: 0.2rem 0; }
li { margin: 0.45rem 0; }
.cite a { color: #0b5394; text-decoration: none; }
.unverified { font-family: system-ui, sans-serif; font-size: 0.75rem; font-weight: 700; color: #7a2e00; background: #fdeeda; border: 1px solid #e0a458; border-radius: 4px; padding: 0.05rem 0.35rem; white-space: nowrap; }
.sources li { margin: 0.8rem 0; overflow-wrap: anywhere; }
.sources a { color: #0b5394; }
.meta { font-family: system-ui, sans-serif; font-size: 0.8rem; color: #555; }
blockquote { margin: 0.4rem 0 0.4rem 1rem; padding-left: 0.8rem; border-left: 3px solid #ccc; color: #333; white-space: pre-wrap; }
.empty { color: #555; font-style: italic; }
footer { margin-top: 2.5rem; border-top: 1px solid #ccc; padding-top: 0.8rem; font-size: 0.85rem; color: #444; }
@page { margin: 2cm; }
@media print { body { padding: 0; } a { color: #1a1a1a; } .provenance { background: none; } }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<div class="provenance">
${provenanceLines.map(line => `<p>${escapeHtml(line)}</p>`).join('\n')}
</div>
${htmlSections}
<section>
<h2>Sources</h2>
${htmlSources}
</section>
${htmlWarnings}<footer><p>${escapeHtml(methodNote)}</p></footer>
</main>
</body>
</html>
`;

  return {
    markdown,
    html,
    audits,
    stats: {
      sources: sources.length,
      citedSources: sources.filter(s => s.cited).length,
      claims: claimCount,
      sourcedClaims: sourcedCount,
      unverifiedClaims: unverifiedCount,
      redactions,
    },
    warnings,
  };
}

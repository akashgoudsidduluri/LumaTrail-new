// Validation of the worker's redacted-export scrub reply (.31 P1-05).
// The reply is untrusted shape-wise: only `{ ok: true, text: string }`
// may download. Anything else fails closed with a distinct reason —
// malformed reply, locked vault, or unavailable worker — and the raw
// (unscrubbed) export is never used as a fallback.
export type ScrubReplyResult =
  { ok: true; text: string } | { ok: false; kind: 'malformed' | 'locked' | 'unavailable'; message: string };

export function classifyScrubReply(reply: unknown): ScrubReplyResult {
  if (!reply || typeof reply !== 'object') {
    return {
      ok: false,
      kind: 'unavailable',
      message: 'Export failed: the vault worker did not respond — nothing was downloaded.',
    };
  }
  const r = reply as { ok?: unknown; text?: unknown; error?: unknown; code?: unknown };
  if (r.ok === true) {
    if (typeof r.text === 'string') return { ok: true, text: r.text };
    return {
      ok: false,
      kind: 'malformed',
      message: 'Export failed: the vault worker returned a malformed redacted export — nothing was downloaded.',
    };
  }
  const error = typeof r.error === 'string' ? r.error : '';
  if (r.code === 'vault-locked' || /vault is locked/i.test(error)) {
    return {
      ok: false,
      kind: 'locked',
      message:
        'Export failed: the vault is locked — unlock it before exporting so its values can be scrubbed. Nothing was downloaded.',
    };
  }
  if (error) {
    return { ok: false, kind: 'unavailable', message: `Export failed: ${error} — nothing was downloaded.` };
  }
  return {
    ok: false,
    kind: 'malformed',
    message: 'Export failed: the vault worker returned a malformed reply — nothing was downloaded.',
  };
}

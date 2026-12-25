# Next-phase freeze record

Frozen 2026-12-25T14:18:12Z, before any next-phase live/scripted attempt ran.

- Base: frozen `46d7cf1`. Branch: `next-phase-2026-12-25`.
- Build ID (visible in extension UI, exports, documents, run/attempt records):
  `lumatrail-np-20261225-46d7cf1.1`
- Baseline: initial 30-turn cap (plus the existing reserved terminal
  synthesis turn), same model as Phase B where authorized
  (`deepseek-v4.1-flash` via the approved Antseed route). No automatic
  cap extension in the baseline. An explicit checkpoint continuation
  (user presses Continue / sends a continuation message) starts a new
  run segment and is counted **assisted**, never as a first pass.
- Decision on prior local work: claim-guard / identity-refusal code from
  `bdf3eb9` is adapted where it fits auditable-evidence requirements.
  The segmented auto-continue budget extension from `4ba81bf` is NOT
  carried into the baseline (explicit checkpoint continuation only).
- B1–B6: original Phase B questions verbatim in
  `docs/eval-b-2026-12-25/FREEZE.md`, fresh tabs, blocked sites stay in
  the denominator. Target ≥4/6 verified first passes, zero invented
  facts; actual result reported even if below target.
- Consent compromise (Akash, 2026-12-25, supersedes both earlier
  no-expiry and Next-Phase per-run-default): remembered Allow remains,
  asked only on first use / binding change / scope widening / revoke,
  BUT with finite 30-day expiry labelled with expiry date + revoke;
  expiry re-asks once. Allow once (per-run) remains available. No
  per-run default friction.
- Cart/selection: no approval card. Account changes / submit / send /
  delete / upload / order: approval by default, including keyboard
  shortcuts. Payment / sign-in / OTP: handover to the user.
- Publishing: no main-repo modification during the phase, evaluation
  ZIP unchanged, no push by this worker; parent handles any push of
  separate work after the report if the phase passes.

## Three new public read-only questions (frozen before testing)

- N1: "Using the official Python documentation, explain what
  statistics.quantiles does by default: how many cut points it returns
  by default, what the default method is, and quote a supporting
  excerpt with a link to the page."
- N2: "Using MDN Web Docs, explain how Array.prototype.at handles a
  negative index, give the result for ['a','b','c'].at(-1), quote a
  supporting excerpt, and link the page."
- N3: "Using RFC 9110 from the RFC Editor, explain what HTTP status
  429 means and what the Retry-After header tells a client, quote a
  supporting excerpt, and link the page."

No starting URL, selector, expected answer or replay script for B1–B6
or N1–N3 is in production code. Fixtures/graders live outside both
shipped bundles.

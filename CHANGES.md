# LumaTrail changes

Apache-2.0; see LICENSE and NOTICE.

## Added by LumaTrail

- Relay TLS/cloud + model fallback routing (build .18): cloud relay mode
  with mandatory TLS (cert/key files or TLS-terminating proxy), insecure
  cloud refused, explicit per-origin cloud consent in Settings, LAN http
  labelled, push hook honestly disabled until VAPID configured; ordered
  user fallback chain on 402/408/429/5xx/network/timeout with consent
  re-asked per destination (refusal stops the chain) and a local
  usage/cost ledger from user-entered prices. See docs/RELAY.md and
  docs/MODEL-FALLBACK.md.
- Standalone **LumaTrail Reader** (`reader/`): MV3, permissions exactly
  activeTab+scripting+sidePanel+storage, no host permissions, zero network,
  cited excerpts/table rows, sensitive-page refusal, session invalidation.
- Shared reader core (`src/reader/`) + in-agent **Local reader** page
  (`entrypoints/reader/`), opened from the side panel.
- Harness policy layer (`src/lumatrail/`): run budgets, one-use approval
  ledger bound to action/target/digest/expiry/nonce, provider-consent and
  recipient-origin logic, PII redaction, uncertain-outcome journal
  (never auto-replay), mock/disabled scheduler + availability-only calendar.
- Visible model recipient (origin only) in the model picker.
- Approval ledger wired into the confirmation gate (one-use tokens bound to
  action/target/content digest/recipient/expiry; changed binding burns and
  re-asks; new-origin writes prompt) and provider consent + run scope wired
  into the model-call path (changed endpoint/model/screenshot scope refuses
  before sending; no silent fallback).
- OutcomeJournal wired into execution: durable pending record before
  consequential dispatch, approval token as idempotency key, real
  service-worker termination/restart proof (scripts/verify-outcome-restart.mjs).
- Kit fixtures (`fixtures/lumatrail/`), packaging + verification scripts
  (`scripts/`), scorecard, architecture/install docs.

## Phase 2 (2026-12-25): segmented budget + false-reporting guards
- Segmented run budget (BUG-01): 30-turn segments, up to 3 segments / 90
  working turns, tool/time caps scaled per segment within hard bounds,
  progress checkpoint persisted in the run record and shown in the panel,
  auto-continue only on progress (new page/evidence/state change), stall
  stops with partial synthesis, synthesis turn always reserved. Same run:
  consent scope, approvals and Stop/steer unchanged across segments.
- False-reporting guards (BUG-05): final-answer amounts checked against
  observed results (unverified labelled, observed source named, success
  downgraded on unverified figures), completeness caveat for lists from
  truncated observations, invented identity form values refused before
  dispatch (ask the user), run-clock claims corrected from the extension
  clock. Observation cap 8,000→6,000 chars, first outline 30k→12k.

## Stage 4 (2026-12-25): approved-facts memory + connector framework + rebrand sweep
- Long-term memory: agent proposes one user-stated fact (propose_memory),
  user approves on a card before storage; page-sourced and sensitive
  facts refused; source/scope/expiry on every fact; Settings view/edit/
  erase/export/add; sent only under the consent card's memory box.
- Connector registry with per-connector consent scope: calendar
  availability-only disabled until an OAuth client is configured,
  Gmail/Drive roadmap-labelled; no fake connected state.
- Rebrand sweep: tab-group titles, notifications, context menu, rating
  link (project repo; no store listing), starters, docs, code
  identifiers (border attribute, probe world, shortcut metadata with
  legacy read) now say LumaTrail. Remaining old-name occurrences are
  only in LICENSE/NOTICE legal attribution, old-version upgrade test
  fixtures/handling, and the legacy IndexedDB name (renaming would
  orphan user data).

## Changed
- Rebrand to LumaTrail: locales, prompt identity, exports, titles, About,
  original icons/brand artwork. Legal attribution in LICENSE/NOTICE.
- **Analytics hard-disabled**: destination is always null in every build,
  defaults off, stored values cannot re-enable, startup/install recording
  removed, privacy switches shown disabled. No uninstall page (URL cleared),
  no rating/survey card, no tracking parameters on links, `.env.example`
  carries no analytics key.
- Defaults: Ask mode, turn cap 30.
- **No silent model fallback**: a removed chosen model refuses with a clear
  error instead of redirecting the conversation to another provider.
- **Screenshots to remote models off by default**
  (`allowRemoteScreenshots=false`); localhost models may receive them.
- Prompt: disambiguate look-alike controls or ask; bounded slider steps with
  re-read; dispatched != verified; uncertain writes reconciled, never repeated.
- Accurate storage disclosure (chrome.storage/IndexedDB is not a vault).

## Inherited unchanged (the functional floor)
Agent loop, browser-control layer (refs fail closed, classification/gate,
masking, preflight/actionability, receipts), providers, history, attachments,
shortcuts, compaction, steering/stop, recovery, i18n. See docs/ARCHITECTURE.md
for the inventory and known gaps.

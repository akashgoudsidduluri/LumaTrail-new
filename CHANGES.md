# LumaTrail changes

Apache-2.0; see LICENSE and NOTICE.

## Hosted staging default (2026-12-26, build .26)
- Private staging LIVE: https://lumatrail-sync.onrender.com (Render
  free plan + Neon Postgres, restricted registration, owner
  allowlist); /health verified storage=postgres. Extension
  DEFAULT_SYNC_SERVER_URL points there, so email Login/Create works
  out of the box for allowlisted accounts. Google client ID not
  created yet: Google sign-in stays disabled with its reason.
  render.yaml pins plan: free. Public registration still off.

## Codex .24 review fixes (2026-12-26, build .25)
- P0 two-tab vault resurrection: worker is sole vault writer/owner;
  generation-bound requests reject stale editors after wipe.
- P0 pending watch after wipe: wipe epoch barrier invalidates pending
  watch/relay/connector/sync work; late completions create zero
  recipes/notices/inbox/alarms.
- P0 account-switch delayed pull: identity+generation binding on
  push/pull/decrypt/apply/cursor; per-owner cursor partitions.
- History: conflict-safe merge (added/unchanged/updated/conflict),
  newer local branch preserved, ancestry/attachment validation,
  import preview before writing.
- Identity: verified-ownership gate for new durable uploads,
  quarantine status/expiry/restore UI, expiry purge, atomic restore,
  forgot-password + change-password, registration modes for staging.
- Notifications transactional (Web Locks); watch product binding
  (accessory JSON-LD no longer matches main product); Drive file
  grants; relay ack/redelivery; checkout-navigation contract;
  200% reflow guards. Auth first-run: Google, Login, Create account,
  Forgot password, Continue without account; server URL/client ID
  Advanced-only. Render+Neon deploy config (not deployed).

## Codex .23 review fixes (2026-12-26, build .24)
- P0 destructive toggles: consequence checks run before the selection
  exemption — "Delete account" / "Remove payment method" checkboxes,
  switches and radios now prompt; declining leaves zero effect. Benign
  selections and quantity steppers stay ungated.
- P0 delete everything: wholesale local wipe (all chrome.storage
  local+session, every IndexedDB store, alarms, notifications) instead
  of a key allowlist; vault, connector/sync/relay/fallback config and
  usage ledger no longer survive. Worker result is checked; copy states
  sync-server and provider-side copies are separate actions.
- P0 history backup/sync: real IndexedDB conversations/entries/blobs
  round-trip with counts in every result; legacy backups report
  0 restored honestly instead of false success.
- P0 account claim: verified sign-in meeting an unverified password
  account returns 409 link-required and changes nothing. Password proof
  links and keeps data; explicit claim quarantines old data 30 days
  (restorable with the old password), never deletes it. Authenticated
  Google linking added. Disabled accounts enforced (login 403, sessions
  refused). SMTP requires STARTTLS/implicit TLS for nonlocal hosts.
  First push without a vault skips that category with an explanation.
- Watches: multiple different prices = uncertain (selector to narrow),
  word-boundary negation-aware text matching ("Available" no longer
  matches "Unavailable"), currency required/stored/checked, deleting a
  watch removes its alerts, listing URLs minimized to origin+path.
- Notifications unified: task/approval/watch/sign-in share one
  persistent in-app inbox with dedupe ids and click destinations;
  desktop popups mirror it.
- Gmail search uses gmail.readonly (metadata scope cannot search),
  disclosed; bodies still never fetched. Calendar locked-vault
  disconnect reports honestly and clears local config.
- Memory proposals must quote the user's exact words, verified against
  their messages. Relay poll capped, event POST timed out. Small
  (<=16K) models get compact tools/prompt so "Hi" fits. Provider menu
  caps height and scrolls instead of clipping. Packaging verified:
  no test panel, LICENSE/NOTICE/CHANGES in zips, version 0.24.0.
- Prettier gate green (76 files formatted).

## Re-review residuals (2026-12-26, build .23)
- Watches: Chrome opaque redirects are now refused outright and never
  followed (supersedes the .22 follow-and-validate-final fallback,
  which still GET-ted intermediate hops). Honest `blocked` result
  telling the user to watch the final URL directly; alerts once and
  auto-pauses after repeated blocks like other blocked checks.
- Sync/auth server: a verified claim of an unverified pre-registered
  account now also purges that registration's sync blobs and recovery
  wrap (both stores, purge before the verified flag so a crash
  re-runs it; verified accounts are never purged on sign-in).
- Relay: dispatch unsubscribes in a finally on failure/never-started
  (and stop always unsubscribes), so a thrown launch cannot leak the
  journal subscription under a stale command id. Normal dispatch
  still keeps the subscription until agent_end/error.
- Sync client: server JSON is capped while streaming (reader
  cancelled at the byte cap; oversized Content-Length refused before
  reading) instead of buffered whole and measured afterwards.

## Reviewer loop (2026-12-26, build .22)
- Watches: SSRF guard on every redirect hop (private/metadata/reserved
  refused; Chrome opaque-redirect fallback validates the final URL
  before reading), streaming body cap with truncated-absence uncertain,
  absence needs baseline proof, login/password-form blocks, manual
  check rate limit (1/min), model-initiated pause/delete confirm cards.
- Sync/auth: token bound to exact server+account, cross-category replay
  and envelope schema refused, plaintext allowlists, private sync hosts
  blocked, pre-registration takeover claim revokes password+sessions,
  debug magic token only with test endpoints, bounded Google exchange.
- Connectors: tokens bound to exact client+account+scope set, streamed
  byte caps, full redaction of read text, honest disconnect.
- Memory prompt block capped at exactly 4,000 chars including the
  omission note.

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

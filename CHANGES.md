# LumaTrail changes

Apache-2.0; see LICENSE and NOTICE.

## .30.2 evaluation fix loop (2026-12-27, build .30.2)
- P0 principal backfill race: a late `/v1/account` answer for account A
  can no longer bind account B's token to A's principal (re-read +
  epoch check inside the data lock; token-email binding required).
- P0 receipts/evidence are single-use and time-bound: consumed proof
  and proof minted before the obligation was asked never satisfy a
  later identical request; settled obligation instances persist so
  history replay does not re-demand them.
- P0 page evidence: the confirmation must be in the page evidence
  text, never the clicked label — "Send"/"Delete account" opening a
  confirm dialog, or a stale banner, proves nothing. Amount/recipient
  tokens must match the confirmation.
- P0 effect classes: pay, transfer, unsubscribe, password change and
  email sends are obligations; Hindi/Hinglish requests (alert lagao,
  bhej do, yaad rakho, अलर्ट लगाओ, पासवर्ड बदलो, …) create the same
  obligations, with Hindi negation/informational guards.
- P1: verify-release byte-compares every zip entry against the current
  tree (stale zip fails); What's-new has a 0.30.2 card + upgrade docs;
  legacy claim/discard scoped to the signed-in account's own email
  partition and bound to the preview fingerprint; volatile stripping
  keeps appointment times/durations; sync version poisoning refused
  (server jump cap + client pull guard); auth rate limits key by
  client IP behind a trusted proxy (`TRUST_PROXY=1`, set in
  render.yaml); compaction summary capped at 12k chars and ledger
  hard-bounded incl. writes; connector/calendar fetches deadline-bound
  (20s); Notice cards announce via status/alert without duplicate
  aria-label; watch alarms recreate on sign-in/out; variant identity
  applies with a selector; watch alerts persist notices before state
  (crash-safe, at-least-once); active runs stop on principal switch;
  relay restart epoch lets phone/extension detect reset and re-pair.
- Regression suite: eval-30-2-fixes (22 cases) + server version-poison
  checks. Deferred honestly: nth re-resolve count binding, reauth
  destructiveness audit (see evaluation packet matrix).
- Gate fixes: watch notice ids include the check run count, so dedupe
  by id cannot collapse a second blocked alert in the same
  millisecond; hand-over text tells the model a user-completed step
  is not a confirmed success without a page confirmation (G-6.11
  scenario summary made truthful to match).

## .30.2 independent evaluation fixes (2026-12-27, build .30.2)
- Receipt subjects pipe-escape fields: a watch name/text containing `|`
  no longer shifts threshold/currency/interval parsing (crafted names
  cannot forge a threshold). Watch URL identity preserves path/query
  case. Two watches for the same product with different threshold or
  interval are two obligations, not one merged. "Book an appointment"
  is one calendar obligation; "order a smart watch" creates no watch
  obligation. Regression suite: eval-30-2 (36 cases).

## .30.2 leftover: legacy partition claim/discard (2026-12-27, build .30.2)
- Email-keyed fact partitions (Settings → Memory) and watch/notice
  partitions (Settings → Data → Watches) quarantined by .30.2 now have
  an explicit claim/discard path: exact counts previewed first
  (partitions, records, duplicates, will-claim, overflow), claim bound
  to the current principal's view and cap-preflighted — no current
  fact/watch/notice is evicted, duplicates are skipped, overflow stays
  quarantined, a pending-principal session cannot claim, and nothing
  is ever assigned silently. Discard is explicit and confirmed.

## Codex .30.1 review corrective release (2026-12-27, build .30.2)
- Ownership: every conversation, watch, notice, fact and notification
  binds to an immutable principal (local device id, or sync server +
  server account lifetime id — never email). List/search/open/memory/
  backup/restore/sync filter by owner; unowned legacy data is
  quarantined for explicit claim/discard, never first-collector
  assigned. Watch approvals bind owner+generation and recheck at
  commit/alarm/fetch/notify: a switch mid-card creates zero effects in
  either account. A deleted account re-registered with the same email
  inherits nothing; deleting an account purges only its principal.
- Task truth: structured obligations derive from the request (order,
  booking, cancel-order, addressed send, calendar, named file, polite
  watch). Receipts match field by field — exact URL query, threshold
  vs interval/maxRuns, product/variant, schedule, filename, recipient;
  negative evidence never proves success; two items need two proofs;
  a clarification question ends awaiting_user with no success
  notification. Informational and draft-only requests still succeed.
- Monitoring: price watches store a variant fingerprint from the
  first trustworthy sample; a whole-product swap at a stable URL
  suspends the watch with a product-changed notice and no price
  alert. Capacity spacing (256 GB vs 256GB) is not a change.
- Convenience/stability: model setup always probes tool support
  before tasks; outcomes show one status, receipts and next action;
  repeated notices collapse; unconfigured Google sign-in is hidden
  behind Advanced setup. Scenario snapshot/replacement preconditions
  report their own failure instead of masking it.

## Codex .30 review corrective release (2026-12-27, build .30.1)
- Outcome truth: requested effects derive from the user's request, not
  model wording. Watch/file/memory/delete/send obligations need a
  matching receipt (exact operation, resource, lifetime, content);
  paraphrase, future promise, other language or generic Done without
  one ends partial, and rejected claims are not persisted or shown.
  Informational how-to answers still succeed.
- Data: legacy-memory import preflights capacity — overflow stays in
  quarantine, no current fact is evicted. Watches and history bind to
  workspace; account B does not see account A's watch or conversation.
- Standalone /compact Stop/Escape interrupts immediately; no summary
  commits after Stop.
- Watch variant model-code (X42/X43) and colour must match or abstain;
  movie/help intent ineligible; schedule reuse applies new interval/
  lifetime; stage5 alarm gate asserts future alarm + due check.
- PWA icon-128 generated and verified; sign-in intro shortened,
  welcome first-task line, memory card says "Will save to".

## Codex .28 review P0 fixes (2026-12-26, build .30)
- Memory isolation: long-term facts are partitioned per workspace
  (local-only and each sync server+principal have separate stores).
  List, prompt, edit, export, sync push and restore bind to the current
  workspace; account B in the same profile sees zero of account A's
  facts. Pre-.30 unlabeled facts are quarantined for explicit import or
  discard — never silently shown to an account or deleted. List is
  pure; pruning is serialized with an epoch check; drafts clear on any
  generation/workspace change, including an empty-store wipe. Deleting
  a sync account removes that workspace's local facts only.
- False completion: unresolved operations bind tool + verb + canonical
  subject/parameters, with durable receipts on the run record. A
  canceled `watch.create` is not cleared by `watch.list`, a different
  target, or a model success claim; only a matching successful retry
  clears it. Partial outcomes replace model success prose with a
  deterministic incomplete summary; watch creation reports "created,
  first check pending" until a sample exists, and a scheduling failure
  is an error, not a receipt. Same binding applies to save_file,
  propose_memory, vault, calendar and connector tools.
- Watch intent: "Watch prices for this item" is explicit intent;
  "Do not create a price alert" and other negations are refused.
- Variant-bound price: capacity/size tokens (256GB vs 128GB) must match
  between heading and structured offer, or extraction abstains.
- Connector consent names the connected account when known and refuses
  dispatch if the account changed or cannot be verified since consent.
- Modified-file notices added to the 13 upstream-derived source files
  changed in .30 (Apache-2.0 §4(b)); CHANGES.md leads with .30.
- Skipped compound calls (batch budget/steering/page-change) are recorded
  canceled, so done(success) cannot claim a call that never ran.
- Standalone /compact is cancellable: Stop aborts idle compaction and
  reports "stopped, nothing changed", never Failed/context-overflow.
- One CSV export policy: Markdown Save, table Copy and agent save_file
  all neutralise spreadsheet-formula cells; preview shows saved bytes.
- Packaging: Reader zip includes CHANGES.md, deterministic zip dates,
  source zip verified, Reader/server versions bumped to 0.30.0,
  root test:server/test:relay scripts, autorun without corepack.

## Deferred .28 work (2026-12-26, build .29)
- Two-tab memory + connector consent replayed on the built extension
  (autorun check `two-tab-memory-consent`): stale editor after erase-all
  in another tab restores zero facts; connector labels distinct,
  run-only when checked, unchecked connector tools refused before any
  provider read.
- Compaction x20 suite: repeated cycles, silent/partial summary
  streams, free-cap vs rate-limit vs credit classification, fallback
  consent, no duplicate action after timeout. Stop during compaction
  now writes no compaction entry/notices and partial summary text is
  never stored.
- Settings → Data split: Watches/Connectors/Phone relay start
  collapsed behind labelled groups with a jump nav; Privacy, Sync,
  legacy conversations and Delete everything stay visible. Success/
  error notices are dismissible and clear when a new action starts.
- SBOM/notices: `THIRD-PARTY-NOTICES.md` + `sbom.json` generated from
  package.json/lockfile (direct runtime inventory, MIT/ISC texts,
  Nanobrowser Apache provenance + modified-file notice, no AGPL),
  shipped in agent/reader/source packages and verified in
  verify-release.
- CSV Save: quotes CR and neutralises spreadsheet formula cells.
  Appearance/localization/upgrade/CSV/Escape checks re-run scripted
  + unit (theme, locale consent labels).

## Codex .25/.26 review P0 fixes + live fixes (2026-12-26, build .27)
- P0 wrong-account sync: status issues an opaque session revision
  bound to server + owner + session + categories; Settings/panel show
  a read-only authenticated identity separate from editable sign-in
  fields and send the displayed revision with push/pull, password,
  recovery, delete-account, sessions/revoke, quarantine restore,
  categories and setup saves. The worker rejects a stale view before
  collecting data or sending any request (zero writes). Focus refresh
  updates identity/server/categories; identity change clears
  passphrases, recovery data, sessions and import previews.
- P0 deleted alerts return: the wipe epoch is carried into the locked
  inbox commit and checked after the wait; delete-everything holds
  the notifications lock (data -> notifications order) across its
  clear + verify. Mark-read/remove/clear are epoch-safe and cannot
  recreate the inbox; a desktop popup created across a wipe is
  removed again.
- Watch product identity: structured offer names must substantially
  match the heading (one shared brand word never binds), accessory
  words (case/cover/strap/charger/...) must agree on both sides, and
  a visible main-product price conflicting with the structured price
  is uncertain — the ₹499 carry case no longer triggers a headphones
  watch.
- Model-call deadlines: every turn is bounded (240s default, slow
  warning at 60s) and the compaction summary call is deadline-bound
  (120s) even with no caller signal.
- Live fixes: free-tier prompt-cap overflow recovery + 16k proactive
  budget on free routes, older tool-result truncation, friendly
  provider errors (no raw JSON/wallet), fallback eligibility on
  cap/credit/rate-limit messages, explicit watch-intent guard, and
  short whole-message memory evidence.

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

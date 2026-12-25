# LumaTrail architecture & harness

## Shape
One agent, one bounded loop, deterministic action layer. The model proposes
typed tool calls; it never gets selectors, coordinates-as-identity, page
script, credentials or cookies. Page content is fenced untrusted data.

```
User ─ panel (Ask/Auto, Stop, steer, approvals) ─► RunManager
Planner (chosen provider/model) ◄─ masked observation ─ browser-control layer
   └─ typed proposal ─► classify/gate ─► preflight (ref, visibility, overlay)
                        └─ dispatch ─► receipt: dispatched / reacted / expected
```

## Core browser layer (working, tested)
- Browser-control layer: accessibility+layout perception per frame, refs bound
  to document/node and **failing closed** when stale/replaced, preflight
  actionability (visible/enabled/hit-target), classification of writes,
  confirmation gate (submit/pay/delete, secret fields = user step, no
  Approve), masking of sensitive values + result secret filter, receipts
  separating dispatched/reacted/expected, diffs, frame topology via Puppeteer
  over `chrome.debugger` only.
- Agent loop: turn cap, loop guards (repeat/no-effect/error stops), steering,
  stop/abort, compaction, context elision, restore/checkpoint after worker
  restart, debt for unverified calls, attachments, save-file, voice.
- Providers (OpenAI/Anthropic/Gemini/OpenRouter/Bedrock/Ollama/LM Studio/
  OpenAI-compatible), tool-calling probe, history, shortcuts, i18n, optional
  permissions (tabGroups/notifications/downloads).

## Built by LumaTrail
- **Reader** (`src/reader/`, `reader/`, `entrypoints/reader/`): bounded
  visible-text/table extraction in the isolated world, hidden/form values
  excluded, sensitive-page refusal, cited answers ([S1], [T1 R2]), status
  filtering + count + validated sum, truncation shown, 15-min session
  invalidated on tab switch/navigation/End. Standalone build: exactly
  activeTab+scripting+sidePanel+storage, zero network (CSP connect-src none,
  verified by grep + build script).
- **Policy layer** (`src/lumatrail/`, pure + unit-tested): run budgets
  (30 turns/80 tools/5 min/2 safe-read retries/cost ceiling/repeat-state
  stop), one-use approval ledger bound to action+target+SHA-256 digest+
  recipient+expiry+nonce (changed target burns the token), provider consent
  (recipient origin stripping, scope/screenshot change = new consent, no
  silent fallback), PII redaction (email/phone/OTP/password/card/API keys),
  uncertain-outcome journal (never auto-replay, reconcile by receipt),
  bounded watch recipes (Stage 5: user-created read-only URL watches via chrome.alarms, on-device extraction, no model by default, never writes) + availability-only calendar (disabled by default).
- **Wired enforcement**: Ask default, turn cap 30, analytics/uninstall/rating
  hard-off, no silent model fallback (panel + run path), screenshots to
  remote models off by default, visible recipient origin, prompt rules for
  look-alike controls / bounded sliders / dispatched≠verified.
- **Approval ledger in the gate** (2026-12-24): the confirmation gate issues a
  one-use token bound to action+target+content digest+recipient+expiry+nonce
  before the card opens and consumes it once after approval and re-judging;
  a changed binding burns it and re-asks, deny/timeout/cancel record zero
  effects, and site-rule/Auto/remembered writes consume a token too. Writes
  on origins outside the run scope prompt even under site rules. The core
  reaches the ledger only through a host port (`ApprovalPort`); ledger errors
  fail closed. Journal is in-memory per run.
- **Provider consent + run scope in the model-call path** (2026-12-24): run
  scope (task, provider/model, recipient origin, data classes, screenshot
  scope, budget, expiry, initial site origins) is recorded at launch; before
  every model call (turns, synthesis, compaction summary) the live provider
  configuration is re-checked against the grant — changed endpoint, removed
  provider/model, widened data scope, screenshot-scope change or expiry
  refuses before anything is sent. (Superseded 2026-12-25 by explicit
  consent, below.)
- **Explicit model consent** (2026-12-25, Next-Step §C2): no implicit
  grant. `ConsentGate` (`src/lumatrail/provider-consent.ts`) starts
  undecided; the run-manager shows a proposal card (provider, model,
  resolved destination with loopback = first hop only, required vs opt-in
  categories, 30-minute run duration, revoke control) before the session
  opens. The grant binds provider+model+endpoint fingerprint (kind+origin+
  path)+categories+expiry. The loop classifies the final request's actual
  categories from its branch (`src/agent/consent-categories.ts`), leaves
  unapproved categories out of the built request, and re-checks before
  every dispatch and every retry attempt (`streamTurn.beforeAttempt`);
  compaction summaries and the final synthesis go through the same check.
  A mismatch blocks and offers a fresh card on the current configuration;
  denial/revocation block without re-asking. Provider fetches refuse
  redirects. A restored run asks again — the serialized decision in the run
  record is an audit record, never restored as a grant. Evidence: two
  controlled endpoints with independent logs (unit HTTP A/B + autorun
  `model-consent`); see EVIDENCE.md.

- **Cited brief in the agent** (2026-12-25, Next-Step §A): `create_brief`
  (`src/agent/document-tool.ts`) wires `src/lumatrail/document.ts` into the
  loop; the generated Markdown is previewed on the Save card and saved only
  after approval, in Ask and Auto alike. Tracking parameters are stripped;
  unresolved claims are labelled Unverified. A citation shows linkage to a
  supplied source, not source support — support is checked independently.
- **Sign-in observation privacy** (2026-12-25, Next-Step §C1): on a detected
  sensitive sign-in view, prefilled identity values (email/username) and
  password/OTP values are masked in the initial outline, snapshots, reads,
  find results, diffs and the tool-error result filter, while labels and
  ordinary visible text survive. Screenshot capture of such a view is
  refused before capture. Takeover shows the verified browser origin in
  trusted panel UI, suspends observation/model calls, and revalidates the
  origin on Done (other-origin navigation warns first); stale refs are
  discarded and a fresh sanitized observation is taken before resuming.

## Evidence levels (isolated vs simulated vs production)
- **Isolated (unit)**: pure policy/document/masking/consent logic and the
  two-endpoint consent gate against real local HTTP servers with
  independent request logs. Proves logic and request counts, not browser
  behaviour.
- **Simulated / fixture (installed extension)**: autorun checks in Chrome
  for Testing with a scripted fixture model and localhost fixtures
  (panel-brief, model-consent, signin-privacy, recovery-privacy,
  restart-restore, local-flow) and Reader fixture/invalidation checks.
  Worker restart in signin-privacy/recovery-privacy is simulated at the
  stored-record/journal level. OutcomeJournal restart is proven separately
  by scripts/verify-outcome-restart.mjs: the real service-worker target is
  terminated via CDP and a fresh worker (new target + boot id) reconciles
  from chrome.storage.local with effect count exactly 1.
  local-flow shop/booking are localhost simulations, not real sites.
- **Production build**: `dist/` (Agent, test extension stubbed out,
  test panel stripped at packaging) and `dist-reader/` (Reader) load
  unpacked; Reader permissions are exactly
  activeTab+scripting+sidePanel+storage, no host_permissions, CSP
  `connect-src 'none'`, no network APIs in the bundle.
- **Live (real model, public sites)**: Phase A brief and Phase B frozen
  evaluation only (docs/eval-b-2026-12-25/). Live results do not prove
  personal-account safety; sign-in/side effects stayed in fixtures.

## Working vs simulated vs roadmap (honest)
- Working + tested here: everything above marked wired; reader answer logic;
  policy modules (unit level).
- Watches (Stage 5): bounded recipes only — interval ≥15 min, expiry ≤30 days,
  max runs ≤500, credential-free fetch, blocked/error/uncertain recorded,
  triggered watches pause themselves. Calendar connector remains a disabled
  state machine (`ENABLED=false`); no OAuth, no real calendar.
- OutcomeJournal is loop-wired: the gate persists a minimal pending record
  (category/action/origin/digest, approval token as idempotency key) in
  chrome.storage.local before consequential dispatch; the controller settles
  reacted/expected/failed/uncertain; expected is never verified without an
  independent receipt read; uncertain is never auto-repeated.
- Not yet wired: blanket redaction of user text is deliberately not applied
  — it would break user-directed typing; sensitive-field masking is the
  enforced layer. Approval journal and run scope are in-memory per run, not
  persisted authorization history.
- Roadmap (disabled): device-protected storage/credential vault, sign-in
  handoff surface beyond inherited takeover, connector broker, isolated
  executor/native companion, long-term memory. No password storage.

## Known limits
- Full agent is a privileged development build (debugger + host access);
  a clean profile limits exposure but is not process isolation.
- Approval classification is best-effort detection with strict enforcement;
  a write the classifier misses in Auto mode can run unasked. Ask is default.
  Add-to-cart and cart selection/quantity are reversible and need no card in
  Ask (a "Select … for checkout" checkbox is selection, not payment);
  Proceed-to-checkout asks approval, place-order/payment is the user's step,
  submit/send/delete/upload still ask, and site keyboard shortcuts that
  trigger gated actions are gated like clicks. Countdown/timer text is
  stripped from identity digests and a re-rendered control re-resolves once
  by role + stable label + nth. Obscured recovery centres, safe-dismisses
  and flyout-dismisses (hover-out/neutral click) non-modal overlays only;
  modal/consent layers are never bypassed or auto-dismissed.
- Live-model quality and real-site behaviour are not measured by the kit
  fixtures; scripted/fixture proof is infrastructure proof only.
- Skyvern (AGPL) was inspiration only; no AGPL code is included.

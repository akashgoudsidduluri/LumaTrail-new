# Evidence log — 2026-12-23 (VM, Node 24.22.1, pnpm 10.34.7 via npx)

Environment note: `corepack` absent and SWC native cache rejected the default
cache root; commands ran with
`SWC_NATIVE_BINDING_CACHE=/tmp/lumatrail-cache XDG_CACHE_HOME=/tmp/lumatrail-cache`
and a corepack shim delegating to `npx --yes pnpm@10.34.7` for autorun.

| Check | Command | Result |
|---|---|---|
| Install | `pnpm install --frozen-lockfile` | ok (postinstall wxt prepare after cache fix) |
| Baseline tests (upstream snapshot) | `pnpm test` | 937 passed, 6 skipped (74 files) |
| Type-check | `pnpm type-check` | pass |
| Lint | `pnpm lint` | pass (3 errors found and fixed first) |
| Unit tests (final) | `pnpm test` | **1001 passed, 6 skipped** (81 files; +64 net new: policy 56, reader 9, screenshot-gate 1, minus rebrand expectation updates) |
| Agent build | `pnpm build` | pass, dist 3.79 MB; production bundle has no fixture/posthog strings (test extension stubbed) |
| Reader build | `pnpm build:reader` | pass; permissions exactly activeTab,scripting,sidePanel,storage; no network APIs |
| Load both | `node scripts/verify-load.mjs` | both production extensions' service workers started in Chrome for Testing 159.0.8154.112 |
| Reader fixture | `node scripts/verify-reader-fixture.mjs` | **8/8 pass**: deadline, Atlas/Cedar R2/R4, 2 of 4, sum 11, canaries absent, counter 0, no network, sensitive refusal, controls untouched |
| Autorun panel | `pnpm autorun panel-chat,panel-run,panel-history` then `panel-run,panel-cards,panel-tabs,panel-compact,restart-restore` | all PASS (panel-run failed once on a stale branding string in the check; fixed, reran PASS) |
| Autorun scenarios | `pnpm autorun scenarios --timeout 600` | **276/277 pass**; A2-nested-frames failed once (grandchild missing, timing), passed on targeted rerun |
| Kit scenarios | `pnpm autorun scenarios --args '{"ids":["LT-controls","LT-stale-ref","LT-approval","A2-nested-frames"]}'` | **4/4 PASS**: support untouched/Found desk lamp/65/4; NODE_DETACHED new field empty; deny 0 effects approve 1 effect |
| Release verify | `pnpm verify:release` | see packaging step below |

Not tested / honest gaps: live-model quality, real sites/accounts, two-endpoint
live routing, installed-reader tab-switch invalidation, clean-machine rebuild,
voice/save-file autorun checks this build, P2 protected storage (roadmap).
Scorecard: B 16/24, P 5/12 (scorecard.csv).

## Phase C2 — explicit model consent (2026-12-25)

Design: `ConsentGate` starts undecided; a proposal card (provider, model,
resolved destination — loopback described as first hop only, required vs
opt-in categories unchecked by default, 30-minute run duration, revoke
control) is answered before the session opens or any data is released.
Grant binds provider+model+endpoint fingerprint (kind+origin+path)+
categories+expiry. The loop classifies the final request's actual
categories from its branch, leaves unapproved categories out of the built
request, and re-checks before every dispatch and every retry attempt;
compaction summaries, the final synthesis and restored runs go through the
same check (a restored run asks again). Mismatch blocks and offers a fresh
card; denial/revocation block without re-asking; provider fetches refuse
redirects. Screenshots off by default for every provider.

Two controlled endpoints, independent logs. Unit (real HTTP servers A/B,
`model-consent-gate.test.ts`, 13 tests): approved A=1 B=0; endpoint change
to B blocked A+0 B+0; model/path change blocked 0/0; scope widening
(attachments/prior-history/screenshots) blocked until checked, then A=1;
denial 0/0; revocation blocks next request; expiry blocks at duration;
restart (fresh gate) blocks 0/0; redirect A→B refused, B=0.
Autorun `model-consent` (installed extension, A=localhost:8787,
B=127.0.0.1:8787, per-host log): after denial A=0 B=0; after approval
A=1 B=0; endpoint changed to B, card names B, denial A=1 B=0; approving B
A=1 B=1; revoke mid-run A=2 B=1 before and after; next run asks again,
denial unchanged. Consent screenshot: C2-consent.png (viewed, secret-free).

Harness approval for Phase B: there is no auto-approve setting. The
autorun harness clicks "Allow once" on the real card (least
privilege, no boxes checked unless a check names them) as the recorded
user decision — `approveConsentIfShown` in panel-chat.ts, used by
waitForText and the brief-task loop, which records each consent card.

| Surface | Result |
|---|---|
| Consent card before release (provider/model/destination/categories/duration/revoke) | pass (autorun + screenshot) |
| Denial / revocation / expiry / restart block before release | pass (unit A/B + autorun) |
| Endpoint/model/path/scope change blocked, fresh choice offered | pass (unit A/B + autorun endpoint change) |
| Redirect to another origin refused | pass (unit HTTP) |
| Retries re-checked | pass (stream unit) |
| Compaction summary + final synthesis checked | pass (code path + panel-compact autorun; synthesis via loop consent check) |
| Attachments/prior-history/screenshots excluded when unchecked | pass (context unit) |
| Loopback = first hop; custom Ollama/LM Studio resolved by address | pass (unit) |
| Voice transcription + provider connection probes | untested (user-initiated, outside run consent) |
| Ollama/LM Studio context probe before consent (GET, no user data) | untested limitation |
| Other autorun checks not rerun this phase | untested |

Gates: type-check pass, lint pass, unit 1136 passed/6 skipped, Agent +
Reader builds pass, autorun model-consent/panel-brief/panel-chat/
panel-compact/signin-privacy/recovery-privacy/restart-restore PASS.

## Phase C3 — proof + packaging (2026-12-25)

Environment: Node 24.22.1, pnpm 10.34.7 via `npx --yes pnpm@10.34.7`
(shim on PATH), `SWC_NATIVE_BINDING_CACHE=/tmp/lumatrail-cache
XDG_CACHE_HOME=/tmp/lumatrail-cache`, Chrome for Testing 159.

| Check | Command | Result |
|---|---|---|
| Type-check | `pnpm type-check` | pass |
| Lint | `pnpm lint` | pass |
| Unit | `pnpm test` | **1136 passed, 6 skipped** (94 files passed, 1 skipped) |
| Agent build | `pnpm build` | pass, dist 36 files, 3.86 MB |
| Reader build | `pnpm build:reader` | pass, dist-reader 11 files; permissions exactly activeTab,scripting,sidePanel,storage |
| Autorun set | `pnpm autorun panel-brief,model-consent,signin-privacy,recovery-privacy,restart-restore,local-flow --timeout 600` | 5 PASS; local-flow FAIL first (91 s, no stages: the check never approved the C2 consent card, so the run never started) |
| local-flow fix + rerun | check now approves the real consent card in its polling loops (harness only, test extension); `pnpm autorun local-flow --timeout 240` | **PASS (18.0 s)** — failing-before/passing-after recorded |
| Reader fixture | `node scripts/verify-reader-fixture.mjs` | **8/8 pass**, no network requests |
| Reader invalidation | `node scripts/verify-reader-invalidation.mjs` | **9/9 pass** (tab switch/navigation/End clear session) |
| Load both | `node scripts/verify-load.mjs` | both production service workers started |
| Reader local-only | grep dist-reader + reader for fetch/XHR/WebSocket/sendBeacon | none; CSP connect-src 'none'; no host_permissions |

Autorun request counts (installed, scripted model): model-consent
denial A=0 B=0, approval A=1 B=0, endpoint-change denial A=1 B=0,
approving B A=1 B=1, revoke A=2 B=1 before and after;
signin-privacy 9 model requests, 0 image payloads, 2/2 screenshot
attempts refused, markers absent / positive control present.
Packaging + clean rebuild from the returned source ZIP: see
`~/workspace/your_files/lumatrail-next/REPORT.md` (ZIP SHA-256s,
CHECKSUMS.sha256, clean-rebuild commands/counts/digests).

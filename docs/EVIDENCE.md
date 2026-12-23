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

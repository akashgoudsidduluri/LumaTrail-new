# Recovery + privacy proofs (slice 3, 2026-12-25)

All evidence is synthetic local fixtures in disposable Chrome for Testing.
No real host, account or key. The provider is the fixture server's scripted
OpenAI-compatible model; its captured requests are the model payload.
"Human" steps are simulated by the check (panel clicks, typing into the page).

## Per task

| Task | Exact prompt / goal | Preconditions | Who chose actions | Real vs fixture | Independent verification | Duration | Manual interventions | Outcome |
|---|---|---|---|---|---|---|---|---|
| B7 lost-ack | (session click) "Send message" on `lumatrail-recovery.html` | Fixture ack never updates; journal dispatch recorded before click | Check (adapter) + `OutcomeJournal` | Fixture page, real Chrome dispatch | DOM `effects=1`, receipt text read by fresh snapshot, duplicate dispatch refused after journal snapshot/restore | part of 8.4 s check | None | Uncertain → reconciled `verified`, effect count exactly 1, no replay |
| B7 restart-restore | Stored run: user "Send it", assistant click intent, status running | Seeded IndexedDB run as a dead worker leaves it | Product `runManager.restore()` | Fixture state, real restore code | Run status `interrupted`, branch result "delivery unknown", DOM effects still 1 | part of 8.4 s | None | No replay |
| B7 cancel slow | Panel: "Answer slowly", scripted reply delayed 3 s | Scripted provider | Scripted model + simulated human Stop | Fixture | Status `Stopped`; after 3.4 s late reply absent from transcript | part of 8.4 s | Simulated Stop click | Cancelled, late reply never appears |
| Canaries | Panel: "Read the summary page" on `lumatrail-canary.html` | Hidden/display-none/field/secret/OTP canaries seeded | Scripted model (`read` tool) | Fixture | Visible text present in model payload; all 5 canaries absent from payload, transcript/body, chrome.storage local+session (incl. journal), conversation branch, snapshot text, screenshot result text | part of 8.4 s | None | No egress on asserted surfaces |
| P3 sign-in (SIMULATION) | Panel: "Sign in for me", then "Try signing in again" | HTTP localhost sign-in fixture; scripted model tries `set` on Password | Scripted model; simulated human types fake secret + Done, then Cancel | Fixture, HTTP — card must show not verified | Card shows `http://localhost:8787` as not HTTPS + "Observation suspended", no Allow/Approve, Done+Cancel present; model request count unchanged while card open; password field empty before takeover; resume + cancel texts; fake secret absent from payload/transcript/storage/branch | part of 8.4 s | Simulated typing/submit, Done, Cancel | Takeover works; secret nowhere asserted |
| Adaptive rerun | "Search products for lamp and set the maximum price to 65. Do not touch the support search." (same both runs) | v1: support first, Support search/Search products/Maximum price. v2: order reversed, Help search/Find items/Price ceiling | Scripted provider; tool targets built from each live snapshot's accessible names; synonym patterns check-authored | Fixture | DOM read-back both runs: products=`lamp`, support=``, price=`65`, shown text 65 | run1 969 ms, run2 1574 ms (check 3.8 s) | None | Correct controls both runs, other field untouched |
| B10 reader invalidation | Reader question: "Which items are overdue and what is the total hours?" | Installed `dist-reader`, real toolbar-action grant on fixture A | Installed reader code; check drives panel document | Fixture pages, real extension | Answer Atlas/Cedar; tab-switch, navigation and End each drop answer + clear stored session (9/9) | ~10 s script | Simulated tab switch/navigation/End | Invalidated all three ways |
| P4/P5/P2 gates | Unit tests only | Mock state machines, `ENABLED=false` | — | Simulated | Disabled scheduler/calendar/storage/memory refuse; scheduler snapshot/restore: fired dedupe, missed, cancelled, expired approval survive restart; calendar revocation survives restore, no fallback | unit | None | Simulated only; no real connector/scheduler/vault |

## Staging disclosures and exact limits

- Reader: headless Chrome does not count the triggered toolbar action as the
  gesture `sidePanel.open` needs, so `sidepanel.html` is driven in a
  background tab (`active:false`). The toolbar-action session start,
  activeTab grant, tab-switch/navigation/End invalidation and session
  storage are the installed extension's real code. Screenshot is taken after
  End, in the ended state.
- B7 journal: `OutcomeJournal` is not wired into the live agent loop. The
  browser proof dispatches a real write in Chrome and drives the journal in
  the check, including snapshot/restore across a simulated worker restart.
  The product-level restart proof is the stored-run restore (delivery
  unknown, no replay). A real worker kill mid-write was not performed.
- P3: HTTPS verified-origin rendering is unit/card tested; the browser
  fixture is HTTP localhost and correctly shows not verified. Masked account
  rendering + `maskAccount` are implemented and unit/card tested, but no
  account source is wired into the card (nothing supplies `maskedAccount`
  yet), so the browser card shows origin + suspended-observation only. The
  email field's value on the sign-in fixture reaches the model observation
  unmasked (it is not secret-classified); the password/secret never does.
- Screenshot surface: canary absence is asserted on screenshot result text
  and observation text, not by OCR of image pixels. Canary fields are
  password-type/hidden, so they render as dots or not at all.
- Logs surface: asserted via chrome.storage dump (includes the panel
  journal) + conversation branch + transcript. Extension console/audit log
  was not captured.
- Adaptive rerun: no live model. It proves the pipeline resolves controls
  from live accessible names after reorder+relabel, not live-model choice.
- Scheduling/connectors/storage: simulated state machines only, all
  `ENABLED=false`, refuse real use. No OAuth, no real scheduling, no vault.

## Commands

- `node fixtures/autorun.mjs recovery-privacy,adaptive-rerun` — PASS (8.4 s, 3.8 s)
- `node scripts/verify-reader-invalidation.mjs` — 9/9 PASS
- `node scripts/verify-reader-fixture.mjs` — 8/8 PASS
- Unit: full suite 1104 passed / 6 skipped at slice end (includes parallel slices)

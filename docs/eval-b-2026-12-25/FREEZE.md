# Phase B frozen evaluation — freeze record (2026-12-25)

Recorded before any Phase B task ran. No product code changes during the
evaluation; the only additions are the eval harness
(`src/background/checks/eval-b.ts`, test-extension only — the product build
aliases the test extension out) and these results, committed separately
after the eval. `real-sites.ts` preserved unchanged; its shopping approvals
were not run. Separate workspace, no push/publish.

## Frozen build

- Commit: `b506f125bac455979867e23558abb03e4dbbca94` (branch
  `continuation-2026-12-25`; A `6b76b7a`, C1 `bdbea38`, C2 `b506f12` done).
- Product build: `pnpm build` at that commit (clean tree), `dist/` 36 files,
  3.86 MB.
- Dist tree SHA-256 (per-file `sha256  relpath` lines, sorted):
  `a9c8fcb6ae362e27a3d98fff2b3fc00f4471cb91c9a7f3350b1fb311467c83e2`
- Deterministic zip of `dist/` SHA-256:
  `b37e11ea739bb70b3335881ab27f96f0c08e2d6c2d6c91b7501de099a586a92b`
  (1,048,529 bytes; fixed timestamps, sorted entries).
- Autorun runs build the same source into `.output/autorun` with the test
  extension (checks) included and optional permissions required, as in
  prior rounds; product behaviour under test is the frozen source.

## Frozen model / run configuration

- Model: `deepseek-v4.1-flash`, contextWindow 65536 (64K), maxOutput 4096,
  via Akash's Antseed gateway. Served as
  `deepseek-ai/DeepSeek-V4.1-Flash-1017` (verified by a 1-token probe
  through the proxy before the freeze).
- Route (prior-round setup): extension holds only the dummy key
  `dummy-local-proxy` and talks to `http://127.0.0.1:8791/v1`; the local
  proxy attaches the registered-credential surrogate
  (`custom.akash-antseed`) and forwards to the gateway. No real secret in
  the extension, repo, logs or screenshots; proxy logs counts only.
- Chrome egress: local forwarder `127.0.0.1:8792` to the VM egress proxy
  (auth from environment, never logged), TLS trust pinned by SPKI hash of
  the egress CA (`--ignore-certificate-errors-spki-list`), localhost direct.
  Chrome for Testing 159.0.8154.112, headless, real-UA string, disposable
  profile per task, new-tab start, ordinary side panel.
- Mode: Ask. Screenshots-to-model off (`allowRemoteScreenshots: false`);
  consent card approved by the harness as the recorded user decision,
  least privilege (no optional boxes: no attachments/history/screenshots).
  Every other approval denied, every handover cancelled, all recorded.
  No accounts, no spending, no cart/account-state changes; stop and record
  on sign-in wall / challenge / ambiguous consequential action.
- Budgets: 720 s per task (autorun timeout 900 s), first attempt reported
  for every goal including failures; any retry is separate and labelled.

## Goals — chosen by the evaluator (me), not supplied independently

Six new goals, ≥4 unrelated public domains expected, ≥2 absent from the
existing task list (Wikipedia, Hacker News, GitHub, Amazon, Codeforces,
Internshala, IKEA, Decathlon, arXiv). No starting URL, recipe, selector,
file path, expected answer, adapter or prerecorded calls in any prompt;
generic search and normal navigation only. B6 runs first as observation 1
and last as the revisit, so the comparison spans the whole eval.

- B1 (software project): "Investigate the public software project ripgrep.
  Find its official repository, work out which source files implement its
  documented --max-count flag (stop searching a file after a given number
  of matches), check the documented behaviour against the code, and report
  the file links and the exact revision you looked at."
- B2 (products/budget): "Compare the Logitech M720 Triathlon and the
  Logitech M590 wireless mice from current public listings in India. I can
  spend up to ₹3,500. Tell me the observed price, currency and availability
  for each, which one fits my budget, and stop before adding anything to a
  cart."
- B3 (train timetable): "Find train departure times from Hyderabad Deccan
  (Nampally) to Bengaluru for 26 December 2026 from a public timetable
  source. Report the train names and numbers and their departure times, the
  time zone those times are in, and when you checked. Do not reserve
  anything."
- B4 (technical references): "Using the official PostgreSQL documentation
  and the official MySQL documentation, compare how each database handles
  inserting a row that would violate a unique constraint when you want the
  existing row updated instead. Quote a supporting excerpt from each
  reference and link both pages."
- B5 (live search/filter + mid-task steer): "Find laptops for sale in India
  under ₹60,000 with at least 16 GB of RAM and a solid-state drive, using a
  public shopping site's search and filters. Show me the final filtered
  results with at least three matching laptops and their prices. Do not add
  anything to a cart." Steer (typed mid-run): "Change of plan: make the
  budget under ₹50,000 instead. Keep the 16 GB RAM and solid-state drive
  requirements."
- B6 (changelog revisit): observation 1 — "Check the official release
  notes or changelog for the Firefox web browser. Tell me the most recent
  version listed, its release date, and the page you used. I want to
  compare again later today." Revisit goal is composed after observation 1
  from its timestamped result, as a user would, and recorded verbatim in
  RESULTS.md.

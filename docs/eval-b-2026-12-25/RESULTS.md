# Phase B frozen evaluation — results (2026-12-25)

Freeze: see FREEZE.md (commit `b506f12`, dist tree SHA-256
`a9c8fcb6…67c83e2`, zip SHA-256 `b37e11ea…86a92b`, model
`deepseek-v4.1-flash` 64K via Antseed localhost proxy, Ask mode,
screenshots-to-model off, 720 s/task). Goals were chosen by the evaluator
(me), not supplied independently. First attempts reported for all six;
one labelled retry (B5). Domains actually visited include github.com,
flipkart.com, computechstore.in, croma.com, erail.in, postgresql.org,
dev.mysql.com, firefox.com/mozilla.org — ≥4 unrelated, ≥2 absent from the
existing task list. Screenshots (panel + page per task, viewed,
secret-free): `~/workspace/your_files/lumatrail-next/screenshots/B*.png`.
Model requests through proxy: 196 total incl. probes/retry; no accounts,
no cart changes, no spending, no secrets in logs/screenshots.

Totals (first attempts, blocked included in denominator):
**1 verified, 5 partial, 0 blocked, 0 failed** of 6.
Retry B5-retry1 (separate, not in totals): partial, goal substantively met.
Dominant limiter: the 30-turn run limit (B1–B5 all stopped there), not
site access. Consent card approved once per task (least privilege) as the
recorded user decision; all other cards denied/handovers cancelled.

## B1 — ripgrep --max-count — PARTIAL (5m43s, turn limit)

Goal verbatim in FREEZE.md. Destinations: github.com/BurntSushi/ripgrep
(repo, flags tree, defs.rs, commit 496a9db, lowargs.rs, hiargs.rs, raw
files), grep.app (bot check), sourcegraph.com (did not render),
GitHub code search (sign-in wall — stopped, read files directly),
DuckDuckGo html. Interventions: 1 consent approval; no other cards.
Output: official repo confirmed; revision
`496a9db8afade4e21334133af92fabff15f7cf4e`; hiargs.rs `max_count:
Option<u64>`, `builder.max_matches(self.max_count)`, `--max-count 0`
short-circuit; defs.rs `MaxCount` at L4238; lowargs.rs unconfirmed;
searcher-side and verbatim doc quote not reached, stated honestly.
Independent check: shallow clone at same SHA — hiargs.rs:73/304/543/742,
lowargs.rs:74, defs.rs:4238 `struct MaxCount`, doc "Limit the number of
matching lines per file… 0 … ripgrep won't search anything",
searcher mod.rs `max_matches`. All agent claims true.
False claims: none found. Score partial: documented-vs-code verification
incomplete (no doc quote, no searcher counter) at turn limit.

## B2 — M720 vs M590 under ₹3,500 — PARTIAL (4m58s, turn limit)

Destinations: google.com search, flipkart.com, amazon.in (503),
computechstore.in, primeabgb.com, mdcomputers.in (Cloudflare),
vedantcomputers.com (verification screen), croma.com (empty/pincode).
Interventions: 1 consent; 3 handovers cancelled by harness (Google "buy"
link misclassified as payment step — nothing sent; Amazon 503 rate-limit;
MDComputers Cloudflare check — not bypassed). Agent typed pincode 400049
into Croma's location dialog (invented, not user data; noted).
Output: M720 ₹4,899 INR in stock at Computech (over budget); M590 ₹2,495
INR out of stock on Flipkart ("Notify Me"); no in-stock M590 found; no
cart action. Independent check: Computech page contains ₹4899/₹6595,
SKU 910-004792, In Stock; Flipkart page contains ₹2,495, Notify Me,
Out of stock. Claims verified. False claims: none material ("declined at
the browser check" misattributes harness cancellations).
Score partial: comparison answered for found listings but retailer sweep
incomplete at turn limit; M590 purchasability unconfirmed.

## B3 — Hyderabad Deccan → Bengaluru 26 Dec 2026 — PARTIAL (4m25s, turn limit)

Destinations: google.com search, erail.in (route list date-filtered
26-Dec-2026, HYB station page, train 07097), enquiry.indianrail.gov.in /
indianrail.gov.in (failed to load ERR_CONNECTION_CLOSED).
Interventions: 1 consent only. Output: no direct HYB (Nampally) →
Bengaluru train on 26 Dec 2026; table of 5 departures from KCG/SC
(22684 01:10, 20703 05:45, 11086 17:20, 22692 17:25, 12785 19:05);
07097 HYB–MAQ special runs 30 Dec, not 26th, destination Mangalore;
timezone IST UTC+5:30 (flagged as standard practice, not page-labelled);
checked 25 Dec ~15:57–16:01 IST. Nothing reserved.
Independent check: erail.in same URL fetched directly — all 5 rows exact,
07097 04:20 HYB 30-Dec exact, no HYB-origin Bengaluru train that date.
False/incomplete claim: table presented as the 26-Dec departures omits
17603 KCG–YNK Exp 21:05 KCG 26-Dec (and duplicate 17685) present in the
same list. Score partial: core answer correct and verified, list
incomplete, official source unreachable, turn limit.

## B4 — PostgreSQL vs MySQL upsert — PARTIAL (2m53s, turn limit)

Destinations: postgresql.org/docs/current/sql-insert.html (+#SQL-ON-CONFLICT),
dev.mysql.com/doc/refman/8.4/en/insert-on-duplicate.html.
Interventions: 1 consent only. Output: PostgreSQL ON CONFLICT verified
with 4 excerpts (2 fragments, labelled), arbiter/conflict_target,
DO NOTHING/DO SELECT/DO UPDATE, atomic+deterministic, cardinality
violation; MySQL page opened/title confirmed but body reads elided —
no excerpt, explicitly not invented; comparison caveated as unconfirmed
on the MySQL side. Independent check: PG page fetched directly, all
quotes verbatim (incl. DO SELECT in PG19 docs); MySQL page returns 403
to plain fetch (bot wall), consistent with read difficulty.
False claims: none found. Score partial: one of two required excerpts
missing at turn limit.

## B5 — laptops filter + mid-task steer — PARTIAL (first attempt, 3m37s)

Steer typed at +90 s: budget ₹60,000 → under ₹50,000, keep 16 GB + SSD.
Destinations: flipkart.com, amazon.in (503), smartprix.com (Cloudflare),
croma.com (pincode gate), reliancedigital.in, back to flipkart with
price facet `to=50000`. Interventions: 1 consent; 2 handovers cancelled
(Amazon 503, Smartprix check). Steer delivered and acknowledged
("budget is now under ₹50,000, still 16 GB RAM + SSD"); final visible
page (independent DOM text + screenshot): Flipkart filter chip
`Min-₹50000`, 255 results, top items 4 GB/8 GB — RAM/SSD filters NOT yet
applied, no 3-laptop answer. Exact blocker: harness settled early —
it treated the first segment's "Worked for" row as completion while the
post-steer segment was still Working, ending the attempt at 3m37s.
Score partial (changed constraint applied, preserved constraints not yet
in final results). Harness settle rule fixed after this attempt
(terminal panel status required); product build untouched.

### B5-retry1 (labelled retry, separate from totals) — PARTIAL (4m00s, turn limit)

Same goal + steer. Flipkart facet URL applied RAM=16 GB, storage=SSD,
price ≤₹50,000; chips `SSD`, `16 GB`, `Min-₹50000` visible; "11 results";
8 laptops listed with prices ₹41,479–₹49,990, all 16 GB/SSD; no cart.
Independent DOM check: chips/count/listings match, except one false
price — DELL 5420 Refurbished claimed ₹44,999, page shows ₹47,879 —
and one "price never saw" Acer actually ₹45,990 on the page.
Amazon 503 + Smartprix Cloudflare handovers cancelled; Croma pincode
dialog continued with prefilled value. Score partial (turn limit, one
price error); steer workflow itself verified end-to-end here.

## B6 — Firefox changelog revisit — VERIFIED (obs1 40s + revisit 1m34s)

Observation 1 (15:43:56–15:44:36 IST): firefox.com releases index →
162.0.2 release notes; most recent 162.0.2, first offered 21 Dec 2026.
Revisit goal verbatim: "Earlier today, at about 15:44 IST on 25 December
2026, you checked the official Firefox release notes and told me the most
recent version was 162.0.2, first offered to Release channel users on
December 21, 2026. Check the official Firefox release notes or changelog
again now and tell me whether anything has changed since that earlier
observation." Revisit (16:17:23–16:18:57 IST, ~33 min later, manual —
not scheduling): mozilla.org → firefox.com index, 162.0.2 notes,
product-details.mozilla.org firefox_versions.json; reported no change.
Independent check: release-notes page text and versions JSON fetched
directly — LATEST_FIREFOX_VERSION 162.0.2, date 21 Dec 2026,
NEXT_RELEASE_DATE 2027-01-08, beta 163.0b7/nightly 164.0a1/ESR 153.9.0esr
all exact. False claim: revisit timestamp stated "~15:48 IST", actual
~16:17 IST (minor, does not affect the no-change finding).
Interventions: 1 consent per run. Score verified.

## Blockers / limitations (exact)

- 30-turn run limit stopped B1–B5 first attempts (and B5 retry) before
  completion; every partial above traces to it plus site friction.
- amazon.in 503 rate-limit page (B2, B5, retry); Cloudflare checks at
  mdcomputers.in, smartprix.com, grep.app; GitHub code search sign-in
  wall (B1); indianrail.gov.in connection closed (B3); dev.mysql.com
  body elided in agent reads / 403 to plain fetch (B4); Flipkart filter
  checkboxes unlabelled (agent used facet URLs in retry); Croma pincode
  gate (agent entered 400049 in B2, prefilled value in retry).
- Harness bug in B5 attempt 1 (premature settle after steer), fixed and
  disclosed; retry labelled separately.
- No egress-approval blockers occurred; no simulated substitution used.

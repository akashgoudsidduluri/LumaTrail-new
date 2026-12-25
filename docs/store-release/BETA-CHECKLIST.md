# Beta / release checklist — DRAFT

## Before any external beta
- [ ] Live-model proof on the exact build (B1–B6 rerun, ≥4/6 verified,
      zero invented facts) — currently blocked on model route credits.
- [ ] Owner installs the exact ZIP in a clean profile; GOAT ladder passes:
      research brief, repo audit, cart, logged-in read, fill-no-submit,
      mid-task steer, multi-tab compare, deny test, reader, PDF.
- [ ] Consent re-ask on provider/model/destination/scope change; revoke works.
- [ ] Vault labelled experimental/unaudited everywhere; no password claims.
- [ ] `pnpm autorun permission-warnings` before release (no new warnings).
- [ ] Full unit/type/lint/builds/reader fixture green on the release commit.
- [ ] Secret scan of source + both ZIPs; manifest permissions diff reviewed.
- [ ] Privacy policy hosted at a public URL; support contact set.
- [ ] Store assets captured from the exact build (see ASSETS.md).
- [x] Postgres sync path verified on embedded Postgres 19.0
      (`server/test-postgres.mjs` 23/23, 2026-12-26); hosted free-tier
      deploy still owner step.
- [x] Icons: agent 16/32/48/128 + Reader PWA 128/192/512 generated
      from source (`scripts/generate-icons.mjs`).

## Beta conduct
- [ ] Small named tester list; clean-profile instruction; bring-your-own key.
- [ ] Known-limits note shipped with the build (model dependence, ordinary
      storage, JS-rendered watch prices, CORS limits in mobile Reader).
- [ ] Feedback route that never asks for keys/passwords/screenshots of
      sign-in pages.

## Submission (owner only, not done here)
- [ ] Developer account, listing text, screenshots, privacy URL, data
      disclosure answers confirmed line by line.
- [ ] Expect manual review for `debugger` + `<all_urls>`; reviewer test
      instructions with a disposable model endpoint/key plan.

# LumaTrail sync + auth server
Zero-deps Node. `node server.mjs` (file dev fallback) or
`DATABASE_URL=postgres://… npm i pg && node server.mjs` (Postgres,
migrations 001-004 auto-applied, idempotent). Ciphertext only.
Auth env: `GOOGLE_CLIENT_ID` (BYO, free) enables Google sign-in;
`SMTP_HOST/PORT/USER/PASS/FROM/SECURE` enables magic links — without
them those endpoints return honest 501s. See ../docs/AUTH.md and
../docs/SYNC.md. Tests: `node test.mjs && node test-disabled.mjs`
(synthetic fake Google/SMTP; test-only env hooks documented in code).
Postgres deploy test (real DB, throwaway database):
`DATABASE_URL=postgres://… node test-postgres.mjs` — migrations
idempotency, RLS, constraints, tenancy, version conflict, cascade
delete. Without `DATABASE_URL`/`pg` it prints a labelled SKIP.

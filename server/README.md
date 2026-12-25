# LumaTrail sync + auth server
Zero-deps Node. `node server.mjs` (file dev fallback) or
`DATABASE_URL=postgres://… npm i pg && node server.mjs` (Postgres,
migrations 001+002 auto-applied). Ciphertext only.
Auth env: `GOOGLE_CLIENT_ID` (BYO, free) enables Google sign-in;
`SMTP_HOST/PORT/USER/PASS/FROM/SECURE` enables magic links — without
them those endpoints return honest 501s. See ../docs/AUTH.md and
../docs/SYNC.md. Tests: `node test.mjs && node test-disabled.mjs`
(synthetic fake Google/SMTP; test-only env hooks documented in code).

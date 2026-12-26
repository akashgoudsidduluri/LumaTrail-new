# Deploy: Render (sync server) + Neon (Postgres)

Status: deploy-ready config, **not deployed**. No hosted server exists
until the owner runs these steps and fills the extension defaults.

## 1. Neon
1. Create a Neon project/database (free tier is fine for staging).
2. Copy the connection string (`postgresql://…?sslmode=require`).
   Use a dedicated role for the app; keep the owner credentials out of
   the service env if your plan allows separate roles.
3. Migrations 001–005 apply automatically on server boot
   (idempotent, recorded in `schema_migrations`).

## 2. Render
1. New Web Service from this repo — `render.yaml` at the repo root is
   picked up as a Blueprint (rootDir `server`, `npm install --omit=dev`
   installs `pg`, start `node server.mjs`, health check `/health`).
2. Set env vars in the dashboard (never commit them):
   - `DATABASE_URL` — Neon connection string (required; without it the
     server falls back to a local JSON file, which is dev-only and
     ephemeral on Render).
   - `REGISTRATION_MODE=restricted` (staging default in render.yaml).
     Add `REGISTRATION_ALLOWLIST=email1,email2` and/or
     `INVITE_CODES=code1,code2`. Switch to `open` only deliberately;
     `closed` stops new accounts, existing sign-in keeps working.
   - `GOOGLE_CLIENT_ID` (optional) — enables Google sign-in. Create a
     free OAuth client in Google Cloud; register the extension redirect
     URI shown in Settings → Data → Sync.
   - `SMTP_HOST/PORT/USER/PASS/FROM` (optional) — enables magic link /
     forgot password. Nonlocal SMTP must do STARTTLS or implicit TLS
     (`SMTP_SECURE=1`); plaintext is refused.
   - Never set `ALLOW_TEST_ENDPOINTS` or `MAGIC_LINK_DEBUG_RETURN_TOKEN`
     in production.
3. Deploy, then check `GET /health` (storage=postgres,
   registrationMode) and `GET /ready`.

## 3. Point the extension at it
In `src/lumatrail/sync-config.ts` set (only after the service is live):
- `DEFAULT_SYNC_SERVER_URL = 'https://<your-service>.onrender.com'`
- `DEFAULT_GOOGLE_CLIENT_ID = '<same GOOGLE_CLIENT_ID>'`
Until then both stay empty and sign-in is self-hosted/Advanced-only —
normal users see Login / Create account / Google / Forgot password /
Continue without account, with no server URL or client ID fields.

## 4. Verify before opening registration
- Register (allowlisted) → upload is blocked until email verified →
  verify via Google or email code → push/pull works.
- Wrong password refused; logout revokes; session restore on reopen.
- `REQUIRE_POSTGRES=1 DATABASE_URL=… node server/test-postgres.mjs`
  against a throwaway database (fails, not skips, if prereqs missing).
- Backups: enable Neon PITR/backups; quarantine rows purge after
  30 days (hourly cleanup + on boot).

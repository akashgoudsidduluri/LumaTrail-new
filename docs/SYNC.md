# Sync & database architecture

Cross-device without trusting the server: **end-to-end encrypted blobs**.

- Extension encrypts per category (vault/memory/settings/history opt-in;
  history off by default) with a sync passphrase: PBKDF2-HMAC-SHA-256
  600k → AES-GCM-256, AAD binds category+version.
- Server (`server/server.mjs`, zero deps) stores ciphertext envelopes
  only. Account password (scrypt) is auth only and cannot decrypt.
  Sync passphrase never leaves the device.
- Versioning: monotonic per category; stale push = 409, pull first.
  Deletes are tombstone versions. No plaintext merge — last writer wins
  per category, conflict is explicit.
- Encrypted backup export/import uses the same envelopes, no server.

## Database
Postgres schema in `server/migrations/001-004` (accounts, identities,
sessions, blobs, recovery_wraps, magic_links, audit_events,
schema_migrations; RLS deny-all for Data-API roles, tenancy enforced by
account_id in every query). Set `DATABASE_URL` and install `pg` next to
the server; without it the server uses a local JSON file labelled DEV
FALLBACK. Verified 2026-12-26 against embedded Postgres 19.0:
`server/test-postgres.mjs` 23/23 (migration re-run idempotent, RLS on,
DB-level constraints, two-tenant isolation, stale-version 409, account
delete cascade), run twice. Hosted free-tier (Neon/Supabase) deploy is
still untested — same `DATABASE_URL` path, owner step.

## Deploy free tiers
- Server: any Node host (Render/Railway/Fly free, or your Azure VM):
  `PORT=8793 DATABASE_URL=postgres://… node server/server.mjs` behind HTTPS.
- Postgres free: Neon / Supabase / Render Postgres free tier.
- Then Settings → Data → Sync: server URL, register, same sync
  passphrase on each device, Push on one, Pull on the other.

Auth: email/password, Google (BYO client ID, server-verified ID
token), magic link (disabled until SMTP configured), sessions/devices
with revoke, and a recovery key that wraps the sync passphrase
client-side — see docs/AUTH.md.

Limits: prototype, unaudited; no account password reset; history category syncs conversation storage keys
only; vault sync replaces the vault record on pull.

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

## Hosted staging + self-hosted sign-in (build .26)

**Private staging is live:** `https://lumatrail-sync.onrender.com`
(Render free + Neon Postgres, restricted registration, owner
allowlist only). The extension ships it as
`DEFAULT_SYNC_SERVER_URL`; `DEFAULT_GOOGLE_CLIENT_ID` stays empty
until the Google OAuth client is created, so Google sign-in is
disabled with its reason and email Login/Create works for
allowlisted accounts. Sign-in is optional and local mode works
fully without an account. To self-host instead, run your own
server and paste its URL under Advanced:

```sh
PORT=8793 \
SYNC_DATA_FILE=/var/lib/lumatrail/sync.json \
GOOGLE_CLIENT_ID=<your client id>.apps.googleusercontent.com \
SMTP_HOST=... SMTP_PORT=587 SMTP_USER=... SMTP_PASS=... SMTP_FROM=... \
node server/server.mjs
```

- Storage: `DATABASE_URL` (Postgres, see above) or `SYNC_DATA_FILE`
  (local JSON, labelled DEV FALLBACK). Neither set = in-memory/dev.
- **HTTPS required:** put the server behind TLS (reverse proxy / host
  platform). The extension rejects remote `http://` server URLs —
  passwords and session tokens must not travel in plaintext.
  `http://localhost` / `http://127.0.0.1` are allowed for testing.
- Email/password works as soon as the server is reachable. Magic link
  additionally needs the `SMTP_*` variables; without them the server
  honestly returns 501 and sends nothing.
- Google sign-in needs `GOOGLE_CLIENT_ID` on the server **and** the
  same client ID pasted into the extension (account card Advanced, or
  Settings → Data → Sync). The extension checks the server's
  `/v1/auth/methods` and only enables the Google button when the
  server reports Google configured. Without it, Google returns 501.
  No client secret is used (PKCE; the server verifies the ID token).
- Google OAuth client: Google Cloud console → Credentials → OAuth
  client ID → **Web application** (this is what
  `chrome.identity.launchWebAuthFlow` + a `chromiumapp.org` redirect
  requires; the "Chrome Extension" client type is for
  `getAuthToken`, which LumaTrail does not use). Authorized redirect
  URI: `https://<extension-id>.chromiumapp.org/` — the exact value is
  shown in the account card / Sync settings ("Authorized redirect
  URI"), read from `chrome.identity.getRedirectURL()`. The extension
  ID is on `chrome://extensions`.
- Gmail connector caveat (separate from sync sign-in): `gmail.readonly`
  is a Google restricted scope; public distribution needs Google
  verification, and self-hosted BYO OAuth in Testing mode is limited
  to test users with expiring refresh tokens. Connectors are marked
  experimental in Settings until their known limits are fixed.

Live Google OAuth against a real deployed server is **unverified**
unless a run is recorded in the build report; the local
register/login/logout flow and the disabled-methods behaviour are
covered by `server/test.mjs` / `server/test-disabled.mjs` and the
`account-entry` check.


## Account claim / linking (.24)

A verified sign-in (Google or email code) that meets an existing
unverified email/password account cannot tell a malicious
pre-registration from the legitimate owner migrating, so it changes
nothing and returns `409 link-required`. Entering the account password
proves ownership: the identities link and all synced data/recovery are
kept. Signing in with the password first and then linking Google also
works. If the account was not created by you, the explicit claim option
quarantines its blobs/recovery for 30 days (restorable only with its old
password, and only into empty categories), revokes its sessions and
drops its password — planted data never becomes trusted and legitimate
data is never silently deleted. Disabled accounts cannot sign in and
their existing sessions stop working.

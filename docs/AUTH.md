# Account auth (free)

Account auth proves identity for sync only. It cannot decrypt sync
blobs: the sync passphrase never leaves the device, and the recovery
wrap is opaque to the server. All options below are free for personal /
beta use.

## 1. Email + password (built in, free)
Register in Settings → Data → Sync. Passwords are scrypt-hashed on the
server. No email verification or reset in this prototype — use Google
or a recovery key if that matters.

## 2. Google sign-in (BYO OAuth client, free)
1. Google Cloud console → create project → OAuth consent screen
   (External, your email as test user is enough for personal use).
2. Credentials → Create OAuth client ID → **Web application**.
   Authorized redirect URI: the extension's identity redirect
   `https://<extension-id>.chromiumapp.org/` (shown by Chrome for the
   installed extension; unpacked builds get a stable ID from their path).
3. Server: set `GOOGLE_CLIENT_ID=<your client id>` and restart.
4. Extension: Settings → Data → Sync → paste the same client ID →
   **Sign in with Google**. The extension runs PKCE; the server
   exchanges the code and verifies the ID token signature (Google
   JWKS, RS256), issuer, audience and expiry before issuing a session.
   Unverified Google emails are refused. A Google sign-in with the same
   email links to the existing password account.

No client secret is used (PKCE replaces it). Without
`GOOGLE_CLIENT_ID` the endpoint returns 501 `google-not-configured`.

## 3. Magic link (disabled until SMTP configured)
Honest by default: without SMTP the server returns 501
`magic-link-not-configured` and sends nothing. To enable, set
`SMTP_HOST`, `SMTP_PORT` (587 default), `SMTP_USER`, `SMTP_PASS`,
`SMTP_FROM`, and `SMTP_SECURE=1` for implicit TLS. Free SMTP options:
your own mail server, or a free-tier transactional provider. Links are
single-use, 15-minute expiry, stored only as SHA-256 hashes. The
emailed code is pasted into Settings → Data → Sync → "Use code".

## 4. Recovery key (sync passphrase)
Settings → Data → Sync → **Create recovery key** (enter the sync
passphrase first). A 256-bit key is shown once; store it offline. Only
the wrapped passphrase (PBKDF2 600k → AES-GCM) is uploaded. On a new
device: sign in, paste the key, **Recover sync passphrase**. Losing
both passphrase and recovery key loses synced data — by design, the
server cannot help.

## 5. Sessions / devices
Every sign-in creates a 30-day session with a device label. Settings →
Data → Sync lists signed-in devices; revoke one, revoke all others, or
log out this device. Revoked tokens are refused immediately.

## Supabase alternative (free tier)
Instead of running `server/`, Supabase's free tier can host the same
design: Postgres for `accounts/sessions/blobs/recovery_wraps`
(`server/migrations/`), and Supabase Auth for email/Google/magic-link
sign-in. Keep the rule that matters: **only ciphertext envelopes and
the opaque recovery wrap are stored** — never plaintext, never the
sync passphrase, never vault contents. This repo ships the zero-deps
Node server; a Supabase adapter is not implemented.

## Saved-login passwords are never shown
Vault saved logins show origin + masked username + dots only. There is
no reveal, copy or plaintext export — even for the owner. Edit means
entering a new password (blank keeps the current one); delete removes
it. The agent never sees the password either: the extension fills it
directly on the exact origin after approval.

Limits: prototype, unaudited; no rate limiting yet on auth endpoints —
put the server behind a reverse proxy with rate limits before public
use.

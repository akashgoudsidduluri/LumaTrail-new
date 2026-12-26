# Google Calendar connector — free setup (your own OAuth client)

LumaTrail ships no Google client and no secret. You create a free Google
Cloud OAuth client; LumaTrail uses PKCE, scope
`https://www.googleapis.com/auth/calendar.freebusy` only (busy/free blocks —
no titles, attendees, notes, and no writing). Tokens are stored only
vault-encrypted on this device.

1. console.cloud.google.com → create/select a project (free).
2. APIs & Services → Library → enable **Google Calendar API**.
3. APIs & Services → OAuth consent screen: External, app name LumaTrail,
   your email; add scope `.../auth/calendar.freebusy`; add yourself as a
   test user. (Testing mode is fine for personal use; Google may show an
   unverified-app warning — that is expected for your own client.)
4. Credentials → Create credentials → OAuth client ID → **Web application**.
   Authorized redirect URI: copy the exact URI shown in LumaTrail
   Settings → Data → Connectors (it looks like
   `https://<extension-id>.chromiumapp.org/`).
5. Copy the client ID (`…apps.googleusercontent.com`). No client secret is
   needed or accepted.
6. LumaTrail: unlock vault (Settings → Memory → Vault), then Settings →
   Data → Connectors → paste client ID → Connect Google Calendar → approve
   the identity permission and Google consent.
7. Ask "am I free tomorrow 3–5pm?" and check the **calendar** box on the
   consent card. Unchecked = no calendar request is made.
8. Disconnect & revoke in the same card revokes at Google and deletes the
   local vault tokens. If the vault is locked, disconnect cannot remove
   the encrypted tokens: it clears the local client config (queries stop),
   keeps showing Connected, and tells you to unlock and disconnect again —
   it never claims a disconnect that did not happen.

Limits: primary calendar only, 31-day window cap, vault must be unlocked,
Chrome must be running. Gmail/Drive are not implemented.

## Gmail + Drive (same free Google client, separate consent)
Enable Gmail API and/or Drive API in the same project, add scopes
`gmail.readonly` and/or
`drive.metadata.readonly` + `drive.readonly` (search metadata, read a
selected file). Paste the same client ID into Gmail/Drive rows, connect
each separately, and check its own consent-card box per run. Disconnect
revokes at Google and deletes vault tokens. Why readonly for a
metadata-only tool: Google forbids `q=` search terms under the narrower
`gmail.metadata` scope, so search cannot work with it. `gmail.readonly`
at Google's permission layer can read message bodies; LumaTrail only ever
requests `format=metadata` (subject/from/date/snippet) and never fetches a
body — but the grant you approve is Google's, so it is disclosed as-is.
Tokens minted under the old metadata scope stop working (exact-scope
binding) and Gmail must be reconnected. `gmail.readonly` is a restricted
scope — personal/testing use with your own client works; public
distribution needs Google verification.

## GitHub (free OAuth app, device flow, no secret)
github.com → Settings → Developer settings → OAuth Apps → New: enable
**Device Flow**, copy Client ID (no secret needed/accepted). Paste into
GitHub row → Connect → open verification URL, enter code → Finish.
Scope `read:user` only; repo metadata/README read. Disconnect deletes
local vault token; also revoke at github.com/settings/applications
(GitHub token revocation API needs the app secret, which we never hold).

# Phone relay: LAN, TLS and cloud (build .18)

Phone chat -> relay (`tools/relay/server.mjs`, Node >=20, zero deps) ->
extension outbound long-poll -> normal panel run (Ask mode, same provider
consent gate, same approval cards). Status/result/needs-panel events return
to the phone. The desktop with Chrome must stay on; the relay never runs
the agent.

## Modes

| Mode | Transport | Pairing | When |
|---|---|---|---|
| `lan` (default) | plain HTTP, labelled "LAN (plain HTTP, trusted Wi-Fi only)" | 6-digit code, 10 min, 10 attempts (global + per-IP) | home Wi-Fi |
| `lan` + TLS files | HTTPS on LAN | 6-digit code | home, stricter |
| `cloud` | TLS mandatory — terminated by the relay (`RELAY_TLS_CERT` + `RELAY_TLS_KEY`) or by a platform/reverse proxy (`RELAY_BEHIND_TLS_PROXY=1`) | `RELAY_PAIR_CODE` secret, >=12 chars | phone away from home |

Insecure cloud mode is **refused at startup**: `RELAY_MODE=cloud` without
TLS files and without `RELAY_BEHIND_TLS_PROXY=1` exits with an error, as do
a cert without a key, unreadable/non-PEM files, and a short cloud pairing
code. There is no flag to downgrade.

## Extension URL policy

- localhost / private LAN: `http`/`https`/`ws`/`wss` accepted, labelled in
  Settings (plain HTTP carries a trusted-Wi-Fi warning).
- Public host: `https`/`wss` **only**, and only after the user ticks
  explicit consent for that exact origin. The consent scope is shown
  before enabling: phone chat/stop text and run status/result events
  transit that origin over TLS; approvals, provider consent, sign-in,
  payment and OTP stay panel-only. Changing the cloud origin needs fresh
  consent; disabling clears it. `wss://` is normalized to the `https://`
  origin the long-poll client uses (the wire protocol is HTTPS long-poll;
  no WebSocket server is claimed).

## Security bounds (all modes)

- Pairing code expiry 10 min; then 256-bit phone + extension tokens
  (SHA-256 at rest on the relay), 30-day expiry, revoke either side.
- Remote surface is chat + stop only. No endpoint or command type exists
  for approve/answer/consent/submit/pay/sign-in/OTP; such types get 403
  at the relay and are refused again in the extension.
- Message cap 4,000 chars; body cap 16 KB; audit log redacted (ids/types,
  truncated redacted text), capped 500 lines, extension-token read only.
- `GET /healthz` reports mode/TLS/push state only — no tokens, no content.
- HSTS is sent when TLS is terminated here or by the declared proxy.
- Relay token in `chrome.storage.local` (not vault); delete by disabling.
  Revoked/expired token stops polling (401).
- Cloud threat note: whoever controls the relay host can read chat/result
  text at that host (TLS protects the wire, not the endpoint) and can
  inject chat/stop commands if they steal the phone token. They cannot
  approve writes, consent to a provider, sign in, or pay — those have no
  remote representation. Prefer a relay you control; treat the pairing
  code and tokens as secrets; revoke to rotate.

## Deploy (cloud, free tiers)

Set `RELAY_MODE=cloud`, `RELAY_BEHIND_TLS_PROXY=1` and a secret
`RELAY_PAIR_CODE` (>=12 chars); the platform terminates TLS and provides
`PORT`. Examples in `tools/relay/deploy/`:

- **Render** (free web service): `render.yaml`; start
  `node tools/relay/server.mjs`, health check `/healthz`. Free instances
  sleep when idle — first phone message after sleep waits for wake-up.
- **Railway**: `railway.json` + `deploy/Dockerfile` (build context = repo
  root). Set the env vars above as service variables/secrets.
- **Fly.io**: `fly.toml` (`force_https = true`); from repo root
  `fly deploy --config tools/relay/deploy/fly.toml --dockerfile tools/relay/deploy/Dockerfile`,
  then `fly secrets set RELAY_PAIR_CODE=...`.
- **Azure VM / any VPS**: run behind Caddy or nginx terminating TLS
  (reverse proxy to `127.0.0.1:8799`), `RELAY_BEHIND_TLS_PROXY=1`, or
  give the relay cert/key files directly:
  `RELAY_MODE=cloud RELAY_PAIR_CODE=... RELAY_TLS_CERT=/path/cert.pem RELAY_TLS_KEY=/path/key.pem node tools/relay/server.mjs`.
  Keep the key file readable only by the relay user; never commit it.

Reverse-proxy guidance: proxy all paths unchanged (long-poll holds up to
20 s — set proxy read timeout >=30 s), forward `Authorization` untouched,
do not cache (`cache-control: no-store` is already sent), and only set
`RELAY_BEHIND_TLS_PROXY=1` when the proxy really terminates TLS for the
public origin users connect to.

Then in the extension: Settings -> Data -> Relay, paste the
`https://...` URL, tick the cloud consent for that origin, pair the phone
with the pairing code, paste the extension token, enable.

## Push notifications (disabled, honestly)

Interface only. Push reports `enabled: false` with the reason until
`RELAY_VAPID_PUBLIC_KEY`, `RELAY_VAPID_PRIVATE_KEY` and
`RELAY_VAPID_SUBJECT` (`mailto:`/`https:`) are configured on the relay;
`POST /api/push/subscribe` returns 501 while disabled and `notifyPush`
never fakes delivery. Even configured, delivery needs a live browser
subscription and a wired sender — not claimed as working in this build.
The extension Settings card shows the same disabled state.

## Test evidence

Unit policy tests (cloud URL/consent scope, LAN labelling, push disabled)
plus `node tools/relay/test.mjs`: pair/chat/poll/event/revoke/403,
insecure-cloud refusal, short-code refusal, cert-without-key refusal,
cloud-behind-proxy config, and an HTTPS smoke test with a self-signed
fixture generated at test time (health + HSTS + push-disabled). Live
phone/cloud deployment is user-side and not claimed here.

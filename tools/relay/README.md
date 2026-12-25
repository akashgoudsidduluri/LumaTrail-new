# LumaTrail relay (LAN + TLS/cloud, build .18)

Phone chat -> relay -> extension outbound long-poll -> panel run (Ask
mode, same consent/approval rules). Remote can send/stop only.

LAN (default, plain HTTP, trusted Wi-Fi only):

    node tools/relay/server.mjs          # RELAY_PORT=8799 default

Cloud (TLS mandatory; insecure cloud is refused at startup):

    # Behind a TLS-terminating platform/proxy (Render/Railway/Fly/Azure):
    RELAY_MODE=cloud RELAY_BEHIND_TLS_PROXY=1 RELAY_PAIR_CODE=<12+ char secret> \
      node tools/relay/server.mjs
    # Or terminate TLS here:
    RELAY_MODE=cloud RELAY_PAIR_CODE=<secret> \
      RELAY_TLS_CERT=/path/cert.pem RELAY_TLS_KEY=/path/key.pem \
      node tools/relay/server.mjs

Deploy examples: `tools/relay/deploy/` (Dockerfile, render.yaml,
fly.toml, railway.json). Full guide: `docs/RELAY.md`.

Pairing: console prints the code (LAN 6-digit / cloud your secret,
10-minute expiry, 10 attempts). Phone opens the relay URL, enters the
code, shows the extension token once: paste relay URL + token into
extension Settings -> Data -> Relay (cloud URLs also need the explicit
per-origin consent tick there).

Push notifications: disabled until RELAY_VAPID_PUBLIC_KEY /
RELAY_VAPID_PRIVATE_KEY / RELAY_VAPID_SUBJECT are set; status is reported
honestly at /healthz and in Settings. No fake enabled state.

# LumaTrail desktop relay (Stage 6 prototype)

Local only, no cloud. Laptop must stay on with Chrome + extension running.

    node tools/relay/server.mjs          # RELAY_PORT=8799 default

1. Console prints a 6-digit pairing code (10-minute expiry, 10 attempts).
2. Phone on same Wi-Fi: open `http://<laptop-LAN-IP>:8799`, enter code.
3. Phone shows the extension token once: paste relay URL + token into
   extension Settings -> Data -> Relay, enable.
4. Phone messages become panel runs (Ask mode, same consent/approval rules).
   Approvals, consent, sign-in, payment: extension panel only; the relay has
   no endpoint for them and refuses remote approval types with 403.
5. Revoke from phone or extension; tokens also expire after 30 days.

Security bounds: pairing code + 256-bit tokens (SHA-256 stored server-side),
localhost/private-LAN relay URL enforced in extension, 4k message cap,
redacted audit log, long-poll only (extension connects outbound; no inbound
port on Chrome). LAN traffic is plain HTTP in this prototype: trusted home
Wi-Fi only, never port-forward. See docs/RELAY.md.

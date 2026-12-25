# Desktop relay (Stage 6 prototype)

Phone chat -> local relay (`tools/relay/server.mjs`, Node, zero deps) ->
extension outbound long-poll -> normal panel run (Ask mode, same provider
consent gate, same approval cards). Status/result/needs-panel events return
to the phone. Laptop + Chrome must stay on; no cloud, no port-forwarding.

## Security bounds
- Pairing: 6-digit code, 10-min expiry, 10 attempts; then 256-bit phone +
  extension tokens (SHA-256 at rest on relay), 30-day expiry, revoke either side.
- Remote surface is chat + stop only. There is no remote endpoint or command
  type for approve/answer/consent/submit/pay/sign-in/OTP; such types get 403
  at the relay and are refused again in the extension.
- Extension enforces localhost/private-LAN relay URLs; outbound long-poll
  only, no inbound listener in Chrome.
- Message cap 4,000 chars; body cap 16 KB; audit log redacted (ids/types,
  truncated redacted text), capped 500 lines, extension-token read only.
- LAN transport is plain HTTP in this prototype: trusted home Wi-Fi only.
  Anyone on the LAN with the pairing code inside its window could pair;
  restart the relay to rotate. TLS/cloud relay is a later stage, not claimed.
- Relay token in chrome.storage.local (not vault); delete by disabling +
  clearing the field. Revoked/expired token stops polling (401).

## Test evidence
Unit policy tests + installed stage6-relay check + Node relay integration
test (pair/chat/poll/event/revoke/403) run in this phase; see packet report.
Live phone-on-LAN run is user-side and not claimed here.

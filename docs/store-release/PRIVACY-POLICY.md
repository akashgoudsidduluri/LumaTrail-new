# LumaTrail privacy policy — DRAFT (host publicly before submitting)

Effective: [owner sets date]. This draft mirrors `PRIVACY.md` in the repo;
if they ever disagree, the shipped build's behaviour and `PRIVACY.md` win
until this page is corrected.

- **No account, no analytics, no telemetry, no ads.** The analytics
  destination is hard-disabled in code for every build.
- **What can leave your device:** only what a consent card shows, to the
  exact provider/model/destination you approve — your goal/messages, page
  observations, tool errors, and only if you check them: earlier history,
  attachments, screenshots, profile name, approved memory facts.
  Remembered approval lasts 30 days for that exact scope; changes re-ask;
  denial sends nothing; redirects to another origin are refused.
- **Sensitive data:** password/card/one-time-code and identity fields are
  masked before observation; sign-in pages are never captured; payment,
  sign-in and codes are always your step. Never type secrets into chat.
- **Local storage:** settings, provider configs/API keys, history, memory
  facts, watches and (optionally) vault ciphertext live in your Chrome
  profile. Ordinary profile storage is not a device-protected vault. The
  optional passphrase vault is experimental and unaudited.
- **Reader:** the standalone Reader and mobile Reader PWA make no network
  requests except, in the PWA, a URL you explicitly fetch. Pasted/shared
  text stays in memory and is never stored.
- **Watches:** user-created, read-only checks of URLs you enter, on-device
  extraction, no model by default, bounded interval/expiry/max runs.
- **Connectors:** none connected in this build; calendar is designed
  availability-only and disabled until configured.
- **Your controls:** revoke remembered approvals, erase conversations,
  memory facts, profile, watches and vault, or delete everything, in
  Settings. Exports you save are your files.
- **Third parties:** the model provider you configure receives the
  consented data under its own policy. A local server may forward data
  onward — locality is resolved from the address, not the name.
- Contact: [owner adds public contact before publishing].

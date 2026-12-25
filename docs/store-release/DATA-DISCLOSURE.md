# Web Store data disclosure — DRAFT answers

For the store's privacy-practices form. Owner must confirm each line
against the exact submitted build before answering.

- **Single purpose:** user-directed AI browser agent in the side panel,
  with consent-gated model access; standalone Reader reads a chosen tab
  locally.
- **Data collected by the developer:** none. No analytics/telemetry.
  No account unless the user configures their own sync server (then
  ciphertext envelopes + account email/session metadata go to that
  server, not the developer).
- **Data transmitted:** only to the user-configured model endpoint after
  the consent card (goal/messages, page observations, tool errors; opt-in
  history/attachments/screenshots/profile/memory). Categories for the form:
  "website content" and "user activity" only in that consented, user-
  directed sense — disclose, do not claim "no data" while a model feature
  exists. Authentication data: provider API keys are stored locally (or in
  the experimental vault) and sent only to that provider as its credential;
  page passwords/codes are masked and never transmitted.
- **Sold/shared for advertising:** no. **Used for unrelated purposes:** no.
- **Connectors (opt-in):** calendar free/busy, Gmail metadata, Drive
  metadata/selected file, GitHub repo read — user-configured OAuth,
  own consent category each, tokens vault-only.
- **Remote code:** none.
- **Certifications to make only if true at submission:** data use limited
  to the single purpose; no sale; no creditworthiness/lending use.
- Reader listing (if separate): no data collected or transmitted; CSP
  `connect-src 'none'`; permissions activeTab/scripting/sidePanel/storage.

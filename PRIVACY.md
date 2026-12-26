# LumaTrail privacy

- **No analytics/telemetry.** The analytics destination is hard-disabled in
  code for every build; no environment variable or key can re-enable it.
  No uninstall page/survey, no rating prompt, no tracking parameters.
- **Model data flow.** Before any data is released to a model, a consent card
  names the provider, model and resolved destination, what is always sent
  (your current goal and messages, page observations, tool errors), and
  offers earlier conversation history, attachments, screenshots, your
  profile name (if you set one) and your approved long-term memory facts
  (if any) as unchecked opt-ins. Earlier messages
  are sent only with history checked; history alone is enough for the
  agent to remember them, and screenshots/attachments are never bundled
  with it. When history is off the panel says so and offers one-tap
  enable, which re-asks the card rather than widening a grant silently.
  "Allow" remembers that exact provider, model, destination and checked
  boxes for 30 days, so matching runs do not ask again; "Allow
  once" covers one run for up to 30 minutes. Remembered approvals are
  listed and revocable in Settings → Data → Privacy, and "Revoke model
  access" during a run also forgets them; Stop only stops the run.
  Denial sends nothing. Every request — first call, retry, compaction
  summary, final synthesis, restored run — is checked against that
  grant, and a changed provider, model, endpoint or scope blocks the
  call and asks again before anything is sent. Redirects to
  another origin are refused. A provider name does not prove locality: the
  destination is resolved from the configured address (custom Ollama/LM
  Studio addresses included), and a loopback address is only the first hop —
  a local server may forward data onward. Removing the chosen model refuses
  the run — there is no silent fallback to another provider.
- **Screenshots** are off by default for every provider, local ones included,
  and are sent only when you check them on the consent card. A detected sensitive sign-in view (a password, one-time-code
  or card field on the page) is never captured at all, even with screenshots
  on: the capture is refused before any image exists.
- **Sensitive values.** Password/card/one-time-code fields and identity
  fields (email/username) are masked in page observations, reads, receipts
  and prompts, including a prefilled email beside a password field;
  sign-in/payment/secret steps are handed to you with the tab's real origin
  shown (only HTTPS counts as verified), and observation and model calls are
  suspended until you press Done or Cancel. Never type passwords or codes
  into chat.
- **Local reader** (standalone and in-agent page) makes no network requests,
  uses no model, ignores hidden text and form values, refuses sensitive
  pages, and forgets the page on tab switch/navigation/expiry/End.
- **Storage.** Settings, provider configs, API keys and history are stored in
  this Chrome profile (`chrome.storage.local`, IndexedDB, session storage).
  This is ordinary browser storage, **not** a device-protected vault. Use a
  dedicated clean profile; avoid real keys in development builds.
- **Experimental vault (opt-in, unaudited).** Settings → Memory can move
  provider API keys and saved site logins into a passphrase-encrypted local vault (AES-GCM,
  PBKDF2; ciphertext only in storage, manual unlock, 5-minute auto-lock,
  erase any time). It is **not** a password-manager replacement and has
  had no security audit — keep real passwords in your browser's password
  manager. Vault contents are never sent to a model. Deleting a
  conversation or "delete everything" removes local records; exports you saved
  are your files.
- **Memory.** Profile name and custom instructions are what you write in
  Settings → Memory. Long-term facts are stored only after you approve
  each one on a card (or type it in Settings): the agent may propose a
  fact you stated about yourself, never page content, and credential,
  code, payment, health, ID and precise-location facts are refused.
  Every fact has a scope and expiry; view, edit, erase or export them in
  Settings → Memory. Facts are sent to a model only when the consent
  card's memory box is checked. Settings → Memory also lists each
  conversation's user-written messages and exports memory redacted.
- **Connectors (opt-in, none connected by default).** Calendar is
  availability-only (busy/free, no event details); Gmail search returns
  metadata only (subject/from/date/snippet; bodies are never fetched),
  but Google requires the `gmail.readonly` scope for search, which at
  Google's layer can read mail — that grant is disclosed in Settings;
  Drive is
  metadata search plus reading a file you select; GitHub is read-only
  repository metadata/README via device flow. All use your own OAuth
  client (no LumaTrail secret), tokens live only in the vault, results
  are redacted and capped, and each connector needs its own consent
  category — a model approval never covers one. Disconnect/revoke in
  Settings (GitHub token removal is local; revoke on GitHub too).
- **Permissions.** The agent needs broad access to act in your tabs
  (debugger, tabs, scripting, host access) — treat the development build as
  privileged and run it in a clean profile. The standalone reader asks only
  for activeTab, scripting, sidePanel and storage.
- **Sync & account (opt-in).** If you configure a sync server, only
  end-to-end-encrypted ciphertext envelopes and an opaque recovery wrap
  leave the device; the sync passphrase and vault plaintext never do.
  Account sign-in (email/password, Google, or magic link when the
  server operator configures SMTP) proves identity only and cannot
  decrypt synced data. Saved-login passwords are never shown to anyone
  — no reveal, copy or plaintext export, only edit/delete.

- **Model fallback (opt-in, off by default).** If you configure a fallback
  chain in Settings, a failed model call may continue with the next model
  in your chain — only after that destination passes the same provider
  consent (remembered exact grant or the panel card). A local usage ledger
  (request/token counts and estimates from prices you enter) stays in this
  browser; no keys, prompts or replies are recorded in it.
- **Cloud relay (opt-in).** The phone relay is LAN-only unless you deploy
  it with TLS and tick explicit consent for that exact origin in Settings.
  Phone chat/stop text and run status/result events then transit that
  relay; approvals, consent, sign-in and payment stay in the panel. Push
  notifications are disabled until VAPID keys are configured on the relay.

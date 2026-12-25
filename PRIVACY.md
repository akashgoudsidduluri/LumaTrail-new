# LumaTrail privacy

- **No analytics/telemetry.** The analytics destination is hard-disabled in
  code for every build; no environment variable or key can re-enable it.
  No uninstall page/survey, no rating prompt, no tracking parameters.
- **Model data flow.** Before any data is released to a model, a consent card
  names the provider, model and resolved destination, what is always sent
  (your current goal and messages, page observations, tool errors), and
  offers earlier conversation history, attachments, screenshots and your
  profile name (if you set one) as unchecked opt-ins. Earlier messages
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
  provider API keys into a passphrase-encrypted local vault (AES-GCM,
  PBKDF2; ciphertext only in storage, manual unlock, 5-minute auto-lock,
  erase any time). It is **not** a password-manager replacement and has
  had no security audit — keep real passwords in your browser's password
  manager. Vault contents are never sent to a model. Deleting a
  conversation or "delete everything" removes local records; exports you saved
  are your files.
- **Memory** that the agent writes itself is off/not in this release; only
  what you write in Settings → Memory is kept: your profile name and
  custom instructions, stored locally, never inferred from chats or
  pages. The profile name is sent only when its consent box is checked;
  clear the field to erase it. Settings → Memory also lists each
  conversation's user-written messages, exports memory redacted, and
  erases one or all conversations plus profile/instructions.
- **Permissions.** The agent needs broad access to act in your tabs
  (debugger, tabs, scripting, host access) — treat the development build as
  privileged and run it in a clean profile. The standalone reader asks only
  for activeTab, scripting, sidePanel and storage.

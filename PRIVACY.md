# LumaTrail privacy

- **No analytics/telemetry.** The analytics destination is hard-disabled in
  code for every build; no environment variable or key can re-enable it.
  No uninstall page/survey, no rating prompt, no tracking parameters.
- **Model data flow.** Messages, page observations and attachments go only to
  the provider/model you choose. The recipient origin (no credentials, path or
  query) is shown in the model picker. Removing the chosen model refuses the
  run — there is no silent fallback to another provider. Remote providers can
  see what they receive; a gateway can forward data further.
- **Screenshots** are not sent to remote models unless you opt in
  (Settings → Data → Privacy). Localhost models (Ollama/LM Studio) may
  receive them.
- **Sensitive values.** Password/card/one-time-code fields are masked in page
  observations, receipts and prompts; sign-in/payment/secret steps are handed
  to you. Never type passwords or codes into chat.
- **Local reader** (standalone and in-agent page) makes no network requests,
  uses no model, ignores hidden text and form values, refuses sensitive
  pages, and forgets the page on tab switch/navigation/expiry/End.
- **Storage.** Settings, provider configs, API keys and history are stored in
  this Chrome profile (`chrome.storage.local`, IndexedDB, session storage).
  This is ordinary browser storage, **not** a device-protected vault. Use a
  dedicated clean profile; avoid real keys in development builds. Deleting a
  conversation or "delete everything" removes local records; exports you saved
  are your files.
- **Memory** that the agent writes itself is off/not in this release; only
  custom instructions you write in Settings are kept.
- **Permissions.** The agent needs broad access to act in your tabs
  (debugger, tabs, scripting, host access) — treat the development build as
  privileged and run it in a clean profile. The standalone reader asks only
  for activeTab, scripting, sidePanel and storage.

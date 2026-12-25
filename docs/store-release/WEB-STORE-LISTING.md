# Chrome Web Store listing — DRAFT (not published)

Status: draft for owner review. Nothing here has been submitted.

## Name
LumaTrail — privacy-first browser agent

## Short description (≤132 chars)
AI browser agent with consent before data leaves: you approve the provider, model, destination and data scope first.

## Detailed description (draft)
LumaTrail works in your Chrome tabs: research with cited briefs, compare
pages across tabs, fill forms without submitting, add to cart, save cited
reports/PDFs, and watch pages for changes — with privacy controls first:

- **Consent before release.** A card names the exact provider, model,
  destination and data categories before anything is sent. "Allow"
  remembers that exact scope for 30 days; change the model, destination or
  scope and it asks again. Denial sends nothing.
- **You approve consequential actions.** Submit/send/delete/upload/order
  need your approval card (keyboard shortcuts included). Payment, sign-in
  and one-time codes are always your step, with the tab's real origin shown.
- **Sensitive values masked.** Password/card/code and identity fields are
  masked in observations; sign-in pages are never screenshotted.
- **Memory you control.** Long-term facts are stored only after you approve
  each one; view/edit/erase/export any time. Optional passphrase-encrypted
  vault (experimental, unaudited) for provider API keys.
- **Bring your own model.** OpenAI-compatible endpoints, Anthropic, Google,
  Bedrock, or a local Ollama/LM Studio server, with an optional
  consent-gated fallback chain. No account required, no analytics, no
  telemetry.
- **Optional connectors & sync.** Calendar free/busy, Gmail metadata,
  Drive selected-file read, GitHub repo read (your OAuth client, vault
  tokens); end-to-end-encrypted sync to a server you configure;
  phone relay on your LAN or your TLS deployment.
- **Standalone Reader** (separate listing candidate): reads the tab you
  choose locally, answers with citations, zero network.

Honest limits to keep in the listing: it is a development/beta build;
storage is ordinary Chrome profile storage unless you use the experimental
vault; a local model server may forward data onward; task success depends
on the model you configure.

## Category / language
Productivity. English (UI also Simplified/Traditional Chinese).

## Support / homepage
Repository issues URL (owner to confirm). Privacy policy URL must be a
public page — see PRIVACY-POLICY.md; hosting it is an owner step.

# LumaTrail architecture & harness

## Shape
One agent, one bounded loop, deterministic action layer. The model proposes
typed tool calls; it never gets selectors, coordinates-as-identity, page
script, credentials or cookies. Page content is fenced untrusted data.

```
User ─ panel (Ask/Auto, Stop, steer, approvals) ─► RunManager
Planner (chosen provider/model) ◄─ masked observation ─ browser-control layer
   └─ typed proposal ─► classify/gate ─► preflight (ref, visibility, overlay)
                        └─ dispatch ─► receipt: dispatched / reacted / expected
```

## Inherited from Nanobrowser 09ffdf4 (working, upstream-tested)
- Browser-control layer: accessibility+layout perception per frame, refs bound
  to document/node and **failing closed** when stale/replaced, preflight
  actionability (visible/enabled/hit-target), classification of writes,
  confirmation gate (submit/pay/delete, secret fields = user step, no
  Approve), masking of sensitive values + result secret filter, receipts
  separating dispatched/reacted/expected, diffs, frame topology via Puppeteer
  over `chrome.debugger` only.
- Agent loop: turn cap, loop guards (repeat/no-effect/error stops), steering,
  stop/abort, compaction, context elision, restore/checkpoint after worker
  restart, debt for unverified calls, attachments, save-file, voice.
- Providers (OpenAI/Anthropic/Gemini/OpenRouter/Bedrock/Ollama/LM Studio/
  OpenAI-compatible), tool-calling probe, history, shortcuts, i18n, optional
  permissions (tabGroups/notifications/downloads).

## Built by LumaTrail (this fork)
- **Reader** (`src/reader/`, `reader/`, `entrypoints/reader/`): bounded
  visible-text/table extraction in the isolated world, hidden/form values
  excluded, sensitive-page refusal, cited answers ([S1], [T1 R2]), status
  filtering + count + validated sum, truncation shown, 15-min session
  invalidated on tab switch/navigation/End. Standalone build: exactly
  activeTab+scripting+sidePanel+storage, zero network (CSP connect-src none,
  verified by grep + build script).
- **Policy layer** (`src/lumatrail/`, pure + unit-tested): run budgets
  (30 turns/80 tools/5 min/2 safe-read retries/cost ceiling/repeat-state
  stop), one-use approval ledger bound to action+target+SHA-256 digest+
  recipient+expiry+nonce (changed target burns the token), provider consent
  (recipient origin stripping, scope/screenshot change = new consent, no
  silent fallback), PII redaction (email/phone/OTP/password/card/API keys),
  uncertain-outcome journal (never auto-replay, reconcile by receipt),
  mock scheduler + availability-only calendar (both disabled by default).
- **Wired enforcement**: Ask default, turn cap 30, analytics/uninstall/rating
  hard-off, no silent model fallback (panel + run path), screenshots to
  remote models off by default, visible recipient origin, prompt rules for
  look-alike controls / bounded sliders / dispatched≠verified.

## Working vs simulated vs roadmap (honest)
- Working + tested here: everything above marked wired; reader answer logic;
  policy modules (unit level).
- Simulated/disabled: scheduler and calendar connector are pure state
  machines with `ENABLED=false`; no OAuth, no real calendar, no scheduling.
- Not yet wired: approval ledger / budget / redaction modules are not yet the
  enforcement path inside the loop (the inherited gate/guards/masking are).
  Blanket redaction of user text is deliberately not applied — it would break
  user-directed typing; sensitive-field masking is the enforced layer.
- Roadmap (disabled): device-protected storage/credential vault, sign-in
  handoff surface beyond inherited takeover, connector broker, isolated
  executor/native companion, long-term memory. No password storage.

## Known limits
- Full agent is a privileged development build (debugger + host access);
  a clean profile limits exposure but is not process isolation.
- Approval classification is best-effort detection with strict enforcement;
  a write the classifier misses in Auto mode can run unasked. Ask is default.
- Live-model quality and real-site behaviour are not measured by the kit
  fixtures; scripted/fixture proof is infrastructure proof only.
- Skyvern (AGPL) was inspiration only; no AGPL code is included.

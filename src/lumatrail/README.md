# LumaTrail harness-policy layer

Pure policy modules for the LumaTrail fork: no `chrome.*` APIs, no imports
outside this folder, injectable clock/nonce for tests. They sit above the
inherited browser-control layer (which already provides fail-closed refs,
effect classification/gating, masking and loop guards) and implement the
policy the kit specification adds. Nothing here is wired into the agent loop
yet; the coordinator integrates these at the controller/provider boundary.

| Module | What it does | Spec | Acceptance | Status |
|---|---|---|---|---|
| `budget.ts` | `RunBudget`: 30 turns / 80 tool calls / 5 min wall clock / 2 retries per safe read by default, optional cost ceiling, repeated-identical-state stop. Typed `ok`/`exceeded(reason)` results. | §3 budgets | B2 (bounded run), B7 | Working (unit-tested) |
| `approvals.ts` | One-use approval ledger bound to action + targetRef + content digest (SHA-256 via `crypto.subtle`) + recipient + expiry + nonce. Reuse, expiry, denial, changed binding (burns the token) and `invalidateAll()` (Stop/steer) all fail closed. Deny records a zero-effect decision. | §1, §2, §3.6, §3.8 | B6, P6 | Working (unit-tested) |
| `provider-consent.ts` | `recipientOrigin()` strips credentials/path/query; `ProviderGrant` (screenshots off by default); `needsNewConsent()` on provider/origin/data-scope/screenshot change or expiry; `assertNoSilentFallback()`. | §4 | P1, B3, B11 | Working (unit-tested) |
| `redaction.ts` | On-device `redactText`/`redactMessages`: email, international + Indian mobile, labelled OTP, password assignments, Luhn-valid cards, `sk-…`/`Bearer`/api-key tokens. Prices, dates and unlabelled numbers are left alone. For history resend after compaction/provider switch. | §3.3, §4 | P1, B10 | Working (unit-tested) |
| `outcome.ts` | Outcome journal: dispatched / reacted / expected recorded separately; lost ack → `uncertain`; `canReplay` always false for uncertain or consequential writes; `reconcile()` against a receipt; duplicate dispatch refused by idempotency key. | §3.7 | B7, P6 | Working (unit-tested) |
| `scheduler.ts` | `MockScheduler` state machine: dedupe key, missed/duplicate tick, expired one-time approval and cancellation cause no extra effects. Produces effect descriptors only; runs nothing. | §6 | P5 | Simulated, `SCHEDULER_ENABLED = false` |
| `signin.ts` | Trusted origin facts (HTTPS only counts as verified; HTTP/localhost shown unverified), masked account, takeover state machine with observation suspended until Done/Cancel. Origin is wired from the tab's real URL into handover/takeover cards. | §5 | P3 | Working (unit + autorun fixture, simulation) |
| `protected-storage.ts` | Protected-storage / long-term-memory gate: refuses every put/get; stores nothing. | §6 | P2 | Simulated, `PROTECTED_STORAGE_ENABLED = false`, `LONG_TERM_MEMORY_ENABLED = false` |
| `calendar.ts` | `MockCalendarConnector`: availability-only (no create/update/delete-event or send method exists), read-only scope, revoke-while-queued cancels the queue, `fallbackChannel = null`, grant rechecked at dispatch. | §6 | P4 | Simulated, `CALENDAR_CONNECTOR_ENABLED = false` |

## Working vs simulated

- **Working** = real logic with unit tests in `__tests__/` (56 tests). Still
  not integrated into the live agent loop or proven in a browser — that is
  the coordinator's wiring plus fixture/autorun evidence.
- **Simulated/disabled** = later-phase mocks for P4/P5 evidence. Both export
  an `ENABLED = false` flag and refuse to act unless a test explicitly
  constructs them with `{ enabled: true }`. No real calendar OAuth, no real
  scheduler, no fallback channel.

## Not covered here

Device-protected storage/history/memory (P2, gate only — no vault), the local
reader, and live provider transport are separate slices. Redaction is a
safety net, not a guarantee: stop when masking is uncertain (§4) remains the
controller's job.

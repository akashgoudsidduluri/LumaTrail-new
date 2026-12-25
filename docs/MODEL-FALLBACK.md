# Model fallback routing + local usage (build .18)

Settings -> Providers -> "Model fallback & usage". The user orders a chain
of provider/model destinations (max 8) and may set a per-attempt timeout
and per-model prices. Off by default; no chain = today's behaviour.

## When fallback fires

Only when the chosen model fails **before anything streamed** with a
billing (402), timeout (408 or the local per-attempt timeout), rate-limit
(429), server (5xx) or network error. Auth (401/403), bad-request
(400/404/422), context-overflow and content refusals never fall back.
A partial reply is never replayed to another destination. The existing
same-provider retry/backoff inside a turn runs first; fallback is what
happens after it gives up.

## Consent per destination (never silent)

Every fallback destination is a new data release and is checked before
sending, exactly like the primary:

- A remembered grant covers it only on exact provider + model + endpoint
  + data categories + screenshot binding, within its 30-day expiry.
- Otherwise the panel consent card asks, naming the provider, model,
  origin and categories. Denial — or leaving a present category
  unchecked — **stops the chain**: later entries are not tried, because
  skipping past a refused destination would widen the release beyond
  the ask. The run reports that fallback stopped and nothing extra was
  sent.
- A configured-but-removed or vault-locked fallback model is skipped
  (it cannot receive anything); the skip is not a consent decision.
- A per-run grant is asked once per destination per run, not per turn.
- The panel shows a notice naming the fallback model that continued the
  run, and the reply is recorded under that model, not the primary.

Pseudocode:

```
reply = primaryTurn()
if eligible(reply.error) and nothing streamed and chain enabled:
  for entry in chain (user order, primary excluded):
    if not consent(entry): stop chain, report   # remembered exact grant or card
    reply = attempt(entry)
    if ok: continue run with reply
    if not eligible(reply.error): stop
  exhausted: surface the primary error
```

## Usage / cost tracking (local only)

Every model call (primary, failed fallback attempts, successful
fallback) appends to a local ledger in `chrome.storage.local`:
provider/model/day, request + error counts, input/output tokens the
provider returned, and an estimated cost **only** from prices the user
entered (per 1M input/output tokens, with currency). No price entered =
no cost shown; nothing is fetched from a pricing API. No API keys,
prompts or reply text are recorded. Settings shows totals + recent rows
and a Clear button. Ledger is capped at 500 rows; malformed stored rows
are dropped on read.

## Limitations

- Fallback covers agent turns. Compaction/summary and chat-mode calls
  keep the primary model (their consent scope differs); a failure there
  surfaces as before.
- The fallback model inherits the run's tools/system prompt; a model
  without vision receiving screenshot categories is blocked by the
  consent check rather than silently stripped.
- Cost is an estimate from user prices and returned token counts;
  provider-reported cost, where present, still shows on the run record.

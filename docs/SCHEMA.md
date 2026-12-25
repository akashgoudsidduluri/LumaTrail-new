# Schema & auth — senior review (2026-12-25)

Scope: sync/auth server only. Rule that outranks scale: **ciphertext
only** — no plaintext, sync passphrase, vault contents or saved-login
passwords ever reach the server.

## Schema (migrations 001 → 003, tracked in `schema_migrations`)
| Table | Key | Notes |
|---|---|---|
| `accounts` | `id UUID` | `lower(email)` unique; status; `last_login_at`; password hash nullable (Google/magic-only accounts) |
| `identities` | PK `(provider, subject)` | One account, many providers; replaces single `google_sub` column (kept deprecated/backfilled) |
| `sessions` | PK `token_hash` (SHA-256) | Device label, auth method, hashed IP, UA, created/last-seen/expires/revoked; partial index on active sessions per account |
| `blobs` | PK `(account_id, category)` | Monotonic version, tombstone, writer session, generated `envelope_bytes`; atomic conditional upsert (`WHERE version < excluded`) — stale writers lose in SQL, not app races |
| `recovery_wraps` | PK `account_id` | Opaque envelope + version |
| `magic_links` | PK `token_hash` | Single-use, expiry indexes for cleanup |
| `audit_events` | identity PK | Append-only security events, hashed IP, no secrets |
| `schema_migrations` | PK `name` | Each migration applied once, in a transaction |

Tenancy: every query is scoped by `account_id` from the session —
never from client input. RLS enabled with no policies (deny-all) so
Supabase `anon`/`authenticated` roles see nothing; the server connects
as owner. Pool capped (`PG_POOL_MAX`, default 10) with statement
timeout — use PgBouncer/Neon pooler before scaling instances.

## Auth logic
- Passwords: versioned scrypt `scrypt$v1$…` (N=32768, r=8, p=1),
  legacy hashes still verify; unknown accounts pay dummy-hash cost
  (no email enumeration by timing); generic errors.
- Google: PKCE + server-side ID-token verification (JWKS RS256,
  iss/aud/exp, verified email), identity-table linking.
- Magic link: SMTP-gated honest 501; hashed single-use 15-min tokens.
- Rate limits: token bucket per route+IP+email (login/register 10,
  magic 5, Google 20 per 15 min) → 429 + `Retry-After`. In-memory =
  single instance; **move to Redis before multi-instance deploy**.
- Sessions: 30-day absolute expiry, revocable per device, audit on
  register/login/failed/revoke/recovery-wrap changes.
- Transport: JSON content-type enforced, 2 MB body cap, `nosniff` +
  `no-store` headers, no CORS grant (extension host permissions only).

## Known scale limits (honest)
1. Rate limiter + JWKS cache are per-instance; Redis/shared cache next.
2. No email verification/reset flow for password accounts yet.
3. Blob conflict = last-writer-wins per category with explicit 409;
   per-item CRDT merge is a product decision, not a schema accident.
4. Audit/magic/session cleanup jobs not scheduled yet (indexes ready).
5. File storage fallback is dev-only and labelled; Postgres is the
   production path. No live Postgres was available in the test VM —
   migrations are source-reviewed + file-store parity tested, not
   executed against Postgres here.

## Skills applied (2026-12-25 production pass, migration 004)
- **production-software-engineering** (master): modular monolith kept
  (microservices/CQRS/saga/k8s deliberately not adopted — unjustified
  at this scale), request-id + structured access logs (no bodies/
  tokens/emails), `/ready` separate from `/health`, graceful SIGTERM
  shutdown draining the pool.
- **postgresql-table-design**: length CHECKs, FK/access-path indexes,
  TEXT/TIMESTAMPTZ/JSONB choices reviewed.
- **supabase**: RLS deny-all plus REVOKE of `anon`/`authenticated`
  table grants when those roles exist; no service-role key in clients.
- **api-design-principles**: additive machine-readable error `code`
  beside the human string (no breaking change), sessions list capped.
- **architecture-patterns**: ports/adapters already present as the
  store adapter (Postgres/file); domain stays framework-free.

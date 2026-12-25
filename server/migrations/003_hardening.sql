-- Senior-review hardening: identities, tenancy indexes, audit, constraints.
-- Idempotent; safe to re-run. Ciphertext-only rule unchanged.

CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Accounts: normalized email is enforced in app + unique index on lower().
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'
  CHECK (status IN ('active','disabled'));
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS accounts_email_lower_idx ON accounts (lower(email));

-- External identities: one account, many providers (google today).
-- Replaces the single google_sub column (kept, deprecated, backfilled).
CREATE TABLE IF NOT EXISTS identities (
  provider TEXT NOT NULL CHECK (provider IN ('google')),
  subject TEXT NOT NULL,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  email_verified BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS identities_account_idx ON identities(account_id);
INSERT INTO identities(provider, subject, account_id, email, email_verified)
  SELECT 'google', google_sub, id, email, email_verified FROM accounts
  WHERE google_sub IS NOT NULL
  ON CONFLICT (provider, subject) DO NOTHING;

-- Sessions/devices: lookup by token hash (PK), list/revoke by account.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS auth_method TEXT NOT NULL DEFAULT 'password'
  CHECK (auth_method IN ('password','google','magic-link'));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip_hash TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS user_agent TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS sessions_account_active_idx
  ON sessions(account_id, created_at) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions(expires_at);

-- Sync blobs: integrity constraints + writer provenance.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'blobs_version_positive') THEN
    ALTER TABLE blobs ADD CONSTRAINT blobs_version_positive CHECK (version > 0);
  END IF;
END $$;
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS updated_by_session TEXT;
ALTER TABLE blobs ADD COLUMN IF NOT EXISTS envelope_bytes INT
  GENERATED ALWAYS AS (octet_length(envelope::text)) STORED;

-- Recovery wrap versioning.
ALTER TABLE recovery_wraps ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;

-- Magic links: lookup/cleanup indexes.
CREATE INDEX IF NOT EXISTS magic_links_email_idx ON magic_links(email, expires_at);
CREATE INDEX IF NOT EXISTS magic_links_expires_idx ON magic_links(expires_at);

-- Append-only security audit (no secrets, no plaintext, hashed IP only).
CREATE TABLE IF NOT EXISTS audit_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id UUID REFERENCES accounts(id) ON DELETE SET NULL,
  event TEXT NOT NULL,
  auth_method TEXT,
  ip_hash TEXT,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_events_account_idx ON audit_events(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_created_idx ON audit_events(created_at DESC);

-- If hosted on Supabase, anon/authenticated roles must see nothing:
-- the sync server connects as table owner and enforces tenancy by
-- account_id on every query. RLS with no policies = deny-all for others.
ALTER TABLE accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE recovery_wraps ENABLE ROW LEVEL SECURITY;
ALTER TABLE magic_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;

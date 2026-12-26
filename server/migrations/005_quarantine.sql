-- Account-claim quarantine (.24): when a verified identity explicitly
-- claims an unverified password account without password proof, the old
-- registration's ciphertext blobs + recovery wrap + password hash are
-- quarantined here for 30 days instead of deleted, so a legitimate owner
-- who proves the old password can restore them. Ciphertext only, as ever.
CREATE TABLE IF NOT EXISTS account_quarantine (
  account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  blobs JSONB NOT NULL DEFAULT '[]'::jsonb,
  recovery JSONB,
  password_hash TEXT,
  quarantined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '30 days'
);
ALTER TABLE account_quarantine ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON account_quarantine FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON account_quarantine FROM authenticated';
  END IF;
END $$;

-- Production pass (skills: postgresql-table-design, supabase):
-- length checks, FK/access-path indexes, revoke Data-API role grants.
ALTER TABLE accounts ADD CONSTRAINT accounts_email_len
  CHECK (length(email) BETWEEN 3 AND 254);
ALTER TABLE sessions ADD CONSTRAINT sessions_device_label_len
  CHECK (length(device_label) <= 80);
ALTER TABLE blobs ADD CONSTRAINT blobs_envelope_size
  CHECK (envelope_bytes IS NULL OR envelope_bytes <= 2097152);
CREATE INDEX IF NOT EXISTS sessions_account_idx ON sessions(account_id);
CREATE INDEX IF NOT EXISTS blobs_updated_idx ON blobs(account_id, updated_at DESC);

-- Supabase: tables in public schema must not be reachable by Data-API
-- roles. RLS deny-all is already on (003); also revoke table grants
-- when those roles exist. The sync server connects as owner.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON accounts, sessions, blobs, identities, recovery_wraps, magic_links, audit_events, schema_migrations FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON accounts, sessions, blobs, identities, recovery_wraps, magic_links, audit_events, schema_migrations FROM authenticated';
  END IF;
END $$;

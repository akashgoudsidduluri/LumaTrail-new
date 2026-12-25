-- LumaTrail sync server schema (Postgres). Ciphertext blobs only:
-- no plaintext, no sync passphrase, no vault contents ever reach here.
CREATE TABLE IF NOT EXISTS accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,          -- scrypt, account auth only
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,          -- SHA-256 of bearer token
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS blobs (
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('vault','memory','settings','history')),
  version BIGINT NOT NULL,
  device_id TEXT NOT NULL,
  envelope JSONB NOT NULL,              -- AES-GCM ciphertext envelope only
  tombstone BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, category)
);
CREATE INDEX IF NOT EXISTS blobs_account_idx ON blobs(account_id);

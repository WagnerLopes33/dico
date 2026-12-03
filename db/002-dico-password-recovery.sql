ALTER TABLE dico_accounts
  ADD COLUMN reset_hash text,
  ADD COLUMN reset_expires_at timestamptz,
  ADD COLUMN reset_requested_at timestamptz;

CREATE UNIQUE INDEX dico_accounts_reset_hash_idx ON dico_accounts (reset_hash) WHERE reset_hash IS NOT NULL;

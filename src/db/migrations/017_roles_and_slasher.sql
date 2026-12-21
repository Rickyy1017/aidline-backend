-- #212: record role grants, revocations and slasher changes so anyone can audit
-- who held which role and when. role_holders mirrors the current state so the
-- /roles route can answer without replaying the whole event log.
CREATE TABLE IF NOT EXISTS role_history (
  event_id TEXT PRIMARY KEY,
  contract_id TEXT NOT NULL,
  account TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('Admin', 'VerifierManager', 'Slasher')),
  action TEXT NOT NULL CHECK (action IN ('granted', 'revoked')),
  ledger INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS role_history_account_idx ON role_history (account, created_at DESC);
CREATE INDEX IF NOT EXISTS role_history_role_idx ON role_history (role, created_at DESC);

CREATE TABLE IF NOT EXISTS role_holders (
  contract_id TEXT NOT NULL,
  account TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('Admin', 'VerifierManager', 'Slasher')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (contract_id, account, role)
);
CREATE INDEX IF NOT EXISTS role_holders_role_idx ON role_holders (role);

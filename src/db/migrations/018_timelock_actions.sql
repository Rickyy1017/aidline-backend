-- #213: sensitive admin actions waiting out the contract's time lock, from `tl_queue`,
-- `tl_cancel` and `tl_exec`. One row per action, holding its latest state. The queue columns
-- are null when the action was queued before the indexer's history starts, because the
-- cancel and execute events carry only the action id.
CREATE TABLE timelock_actions (
  contract_id      TEXT NOT NULL,
  action_id        BIGINT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('queued', 'cancelled', 'executed')),
  eta              TIMESTAMPTZ,
  queued_at        TIMESTAMPTZ,
  queued_ledger    INTEGER,
  queued_tx_hash   TEXT,
  resolved_at      TIMESTAMPTZ,
  resolved_ledger  INTEGER,
  resolved_tx_hash TEXT,
  PRIMARY KEY (contract_id, action_id)
);
CREATE INDEX timelock_actions_status_idx ON timelock_actions (status, action_id DESC);

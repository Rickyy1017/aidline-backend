-- #208: on-chain verifier profile URI from `vf_prof`
ALTER TABLE verifiers ADD COLUMN profile_uri TEXT;

-- #209: campaign metadata updates and URI history from `meta_upd`
ALTER TABLE campaigns ADD COLUMN metadata_updated_at TIMESTAMPTZ;

CREATE TABLE campaign_metadata_history (
  event_id        TEXT PRIMARY KEY,
  campaign_id     BIGINT NOT NULL REFERENCES campaigns (id),
  old_uri         TEXT NOT NULL,
  new_uri         TEXT NOT NULL,
  old_metadata_id UUID REFERENCES campaign_metadata (id) ON DELETE SET NULL,
  new_metadata_id UUID REFERENCES campaign_metadata (id) ON DELETE SET NULL,
  ledger          INTEGER NOT NULL,
  tx_hash         TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX campaign_metadata_history_campaign_idx
  ON campaign_metadata_history (campaign_id, created_at DESC, event_id DESC);

-- #210: campaign deadline extension history from `dl_ext` / `cmp_ext`
CREATE TABLE deadline_extensions (
  event_id     TEXT PRIMARY KEY,
  campaign_id  BIGINT NOT NULL REFERENCES campaigns (id),
  old_deadline TIMESTAMPTZ NOT NULL,
  new_deadline TIMESTAMPTZ NOT NULL,
  ledger       INTEGER NOT NULL,
  tx_hash      TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX deadline_extensions_campaign_idx
  ON deadline_extensions (campaign_id, created_at DESC, event_id DESC);

-- #211: current platform fee (basis points) and treasury address from `fee_upd` / `tres_upd`
ALTER TABLE contract_state
  ADD COLUMN platform_fee_bps INTEGER,
  ADD COLUMN treasury TEXT;

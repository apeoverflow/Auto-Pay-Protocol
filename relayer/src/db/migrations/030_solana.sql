-- Migration 030: Solana settlement (Subscriptions program)
--
-- Solana subscriptions are reconciled from on-chain accounts into the
-- existing `policies` table (id = SubscriptionDelegation PDA, base58,
-- case-sensitive; chain_id = 101 mainnet-beta / 103 devnet). The columns
-- below are NULL for EVM rows. No protocol fee is charged on Solana:
-- charges.protocol_fee is always '0' for these chain ids.

CREATE TABLE IF NOT EXISTS solana_plans (
  plan_pda          TEXT        NOT NULL,
  chain_id          INTEGER     NOT NULL,
  merchant          TEXT        NOT NULL,
  plan_id           TEXT        NOT NULL,          -- on-chain u64 (decimal)
  metadata_plan_id  TEXT,                          -- plan_metadata.id (display)
  mint              TEXT        NOT NULL,
  token_program     TEXT        NOT NULL,
  amount            TEXT        NOT NULL,          -- base units per period
  period_hours      INTEGER     NOT NULL,
  created_at_ts     BIGINT      NOT NULL,          -- on-chain terms.created_at
  end_ts            BIGINT      NOT NULL DEFAULT 0,
  status            TEXT        NOT NULL DEFAULT 'active', -- active | sunset | closed
  destination       TEXT        NOT NULL,
  metadata_uri      TEXT        NOT NULL DEFAULT '',
  created_tx        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (plan_pda, chain_id)
);

CREATE INDEX IF NOT EXISTS idx_solana_plans_merchant ON solana_plans (merchant);
CREATE INDEX IF NOT EXISTS idx_solana_plans_metadata ON solana_plans (merchant, metadata_plan_id);

ALTER TABLE policies ADD COLUMN IF NOT EXISTS plan_pda        TEXT;
ALTER TABLE policies ADD COLUMN IF NOT EXISTS token_mint      TEXT;
ALTER TABLE policies ADD COLUMN IF NOT EXISTS token_program   TEXT;
ALTER TABLE policies ADD COLUMN IF NOT EXISTS receiver        TEXT;
ALTER TABLE policies ADD COLUMN IF NOT EXISTS expires_at      TIMESTAMPTZ;
ALTER TABLE policies ADD COLUMN IF NOT EXISTS period_start_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_policies_plan_pda ON policies (plan_pda) WHERE plan_pda IS NOT NULL;

ALTER TABLE solana_plans ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'CREATE POLICY solana_plans_service_all ON solana_plans FOR ALL TO service_role USING (true) WITH CHECK (true)';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'CREATE POLICY solana_plans_anon_select ON solana_plans FOR SELECT TO anon USING (true)';
  END IF;
END $$;

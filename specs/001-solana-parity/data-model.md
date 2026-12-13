# Data Model: AutoPay on Solana

## New table `solana_plans`

| Column | Type | Notes |
|---|---|---|
| `plan_pda` | TEXT | PK with `chain_id`. Base58 |
| `chain_id` | INTEGER | 101 or 103 |
| `merchant` | TEXT | Plan owner wallet (base58, verbatim) |
| `plan_id` | TEXT | On-chain `u64` plan id (decimal string) |
| `metadata_plan_id` | TEXT NULL | Links to `plan_metadata.id` (display metadata) |
| `mint` | TEXT | Token mint |
| `token_program` | TEXT | SPL Token or Token-2022 |
| `amount` | TEXT | Base units per period |
| `period_hours` | INTEGER | 1–8760 |
| `created_at_ts` | BIGINT | On-chain `terms.created_at` (needed for subscribe consent) |
| `end_ts` | BIGINT | 0 means no end |
| `status` | TEXT | `active` / `sunset` / `closed` |
| `destination` | TEXT | Receiving wallet (first destination, or the merchant) |
| `metadata_uri` | TEXT | ≤ 128 bytes |
| `created_tx` | TEXT NULL | |
| `created_at`, `updated_at` | TIMESTAMPTZ | |

## `policies` additions (nullable; EVM rows unaffected)

| Column | Meaning on Solana |
|---|---|
| `plan_pda` | The plan the subscription references |
| `token_mint` | Mint |
| `token_program` | Token program |
| `receiver` | Destination wallet the pulls go to |
| `expires_at` | On-chain `expires_at_ts` (a pending cancellation) |
| `period_start_at` | On-chain `current_period_start_ts` |

## Account → `policies` mapping

| `policies` column | Solana source |
|---|---|
| `id` | SubscriptionDelegation PDA (base58) |
| `chain_id` | 101 or 103 |
| `payer` | `header.delegator` |
| `merchant` | Plan owner |
| `charge_amount` | `terms.amount` |
| `interval_seconds` | `terms.period_hours × 3600` |
| `spending_cap` | AutoPay-enforced lifetime cap (0 = unlimited) |
| `next_charge_at` | `max(now, current_period_start + period)` when the current period's amount is already pulled; otherwise `now` |
| `active` | The account exists and (`expires_at_ts == 0` or now < `expires_at_ts`) |
| `ended_at` | `expires_at_ts`, or the close time |
| `metadata_url` | `plan.metadata_uri` |
| `created_block` / `created_tx` | Slot and signature of the oldest signature for the PDA |
| `charges.protocol_fee` | always `0` |

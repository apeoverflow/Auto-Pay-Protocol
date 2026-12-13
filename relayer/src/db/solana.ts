// Solana plan registry + Solana-specific policy writes. Addresses are stored
// verbatim (base58 is case-sensitive).

import { getDb } from './index.js'
import type { PolicyRow } from '../types.js'

export interface SolanaPlanRow {
  plan_pda: string
  chain_id: number
  merchant: string
  plan_id: string
  metadata_plan_id: string | null
  mint: string
  token_program: string
  amount: string
  period_hours: number
  created_at_ts: string
  end_ts: string
  status: 'active' | 'sunset' | 'closed'
  destination: string
  metadata_uri: string
  created_tx: string | null
  created_at: Date
  updated_at: Date
}

export interface UpsertSolanaPlan {
  planPda: string
  chainId: number
  merchant: string
  planId: string
  metadataPlanId?: string | null
  mint: string
  tokenProgram: string
  amount: string
  periodHours: number
  createdAtTs: bigint
  endTs: bigint
  status: 'active' | 'sunset' | 'closed'
  destination: string
  metadataUri: string
  createdTx?: string | null
}

export async function upsertSolanaPlan(databaseUrl: string, p: UpsertSolanaPlan): Promise<void> {
  const db = getDb(databaseUrl)
  await db`
    INSERT INTO solana_plans (
      plan_pda, chain_id, merchant, plan_id, metadata_plan_id, mint, token_program,
      amount, period_hours, created_at_ts, end_ts, status, destination, metadata_uri, created_tx
    ) VALUES (
      ${p.planPda}, ${p.chainId}, ${p.merchant}, ${p.planId}, ${p.metadataPlanId ?? null}, ${p.mint}, ${p.tokenProgram},
      ${p.amount}, ${p.periodHours}, ${p.createdAtTs.toString()}, ${p.endTs.toString()}, ${p.status}, ${p.destination},
      ${p.metadataUri}, ${p.createdTx ?? null}
    )
    ON CONFLICT (plan_pda, chain_id) DO UPDATE SET
      metadata_plan_id = COALESCE(EXCLUDED.metadata_plan_id, solana_plans.metadata_plan_id),
      end_ts = EXCLUDED.end_ts,
      status = EXCLUDED.status,
      metadata_uri = EXCLUDED.metadata_uri,
      created_tx = COALESCE(solana_plans.created_tx, EXCLUDED.created_tx),
      updated_at = NOW()
  `
}

export async function markSolanaPlanStatus(databaseUrl: string, chainId: number, planPda: string, status: SolanaPlanRow['status']): Promise<void> {
  const db = getDb(databaseUrl)
  await db`UPDATE solana_plans SET status = ${status}, updated_at = NOW() WHERE plan_pda = ${planPda} AND chain_id = ${chainId}`
}

export async function getSolanaPlan(databaseUrl: string, chainId: number, planPda: string): Promise<SolanaPlanRow | null> {
  const db = getDb(databaseUrl)
  const rows = await db<SolanaPlanRow[]>`SELECT * FROM solana_plans WHERE plan_pda = ${planPda} AND chain_id = ${chainId}`
  return rows[0] ?? null
}

export async function findSolanaPlanByPda(databaseUrl: string, planPda: string): Promise<SolanaPlanRow | null> {
  const db = getDb(databaseUrl)
  const rows = await db<SolanaPlanRow[]>`SELECT * FROM solana_plans WHERE plan_pda = ${planPda} LIMIT 1`
  return rows[0] ?? null
}

export async function listSolanaPlans(databaseUrl: string, chainId: number, includeClosed = false): Promise<SolanaPlanRow[]> {
  const db = getDb(databaseUrl)
  return includeClosed
    ? db<SolanaPlanRow[]>`SELECT * FROM solana_plans WHERE chain_id = ${chainId} ORDER BY created_at`
    : db<SolanaPlanRow[]>`SELECT * FROM solana_plans WHERE chain_id = ${chainId} AND status <> 'closed' ORDER BY created_at`
}

export async function listSolanaPlansForMerchant(databaseUrl: string, merchant: string): Promise<SolanaPlanRow[]> {
  const db = getDb(databaseUrl)
  return db<SolanaPlanRow[]>`SELECT * FROM solana_plans WHERE merchant = ${merchant} ORDER BY created_at DESC`
}

export async function findSolanaPlanByMetadata(
  databaseUrl: string,
  merchant: string,
  metadataPlanId: string,
  chainId?: number
): Promise<SolanaPlanRow | null> {
  const db = getDb(databaseUrl)
  const rows = chainId === undefined
    ? await db<SolanaPlanRow[]>`
        SELECT * FROM solana_plans WHERE merchant = ${merchant} AND metadata_plan_id = ${metadataPlanId} AND status = 'active'
        ORDER BY created_at DESC LIMIT 1`
    : await db<SolanaPlanRow[]>`
        SELECT * FROM solana_plans WHERE merchant = ${merchant} AND metadata_plan_id = ${metadataPlanId} AND status = 'active' AND chain_id = ${chainId}
        ORDER BY created_at DESC LIMIT 1`
  return rows[0] ?? null
}

// ---------------------------------------------------------------------------
// policies (Solana rows)
// ---------------------------------------------------------------------------

export interface SolanaPolicyInsert {
  subscriptionPda: string
  chainId: number
  payer: string
  merchant: string
  planPda: string
  amount: string
  intervalSeconds: number
  spendingCap: string
  metadataUrl: string | null
  planId: string | null
  planMerchant: string | null
  mint: string
  tokenProgram: string
  receiver: string
  periodStartAt: Date
  /** Whether the current period's amount has already been pulled. */
  pulledThisPeriod: boolean
  createdAt: Date
  createdSlot: number
  createdTx: string
}

/** Insert a Solana subscription. Returns true when the row is new. */
export async function insertSolanaPolicy(databaseUrl: string, p: SolanaPolicyInsert): Promise<boolean> {
  const db = getDb(databaseUrl)
  const nextChargeAt = p.pulledThisPeriod ? new Date(p.periodStartAt.getTime() + p.intervalSeconds * 1000) : new Date()
  const rows = await db`
    INSERT INTO policies (
      id, chain_id, payer, merchant, charge_amount, spending_cap,
      interval_seconds, last_charged_at, next_charge_at, charge_count,
      total_spent, active, metadata_url, plan_id, plan_merchant,
      created_at, created_block, created_tx,
      plan_pda, token_mint, token_program, receiver, period_start_at
    ) VALUES (
      ${p.subscriptionPda}, ${p.chainId}, ${p.payer}, ${p.merchant}, ${p.amount}, ${p.spendingCap},
      ${p.intervalSeconds}, ${p.pulledThisPeriod ? p.createdAt : null}, ${nextChargeAt}, ${p.pulledThisPeriod ? 1 : 0},
      ${p.pulledThisPeriod ? p.amount : '0'}, ${true}, ${p.metadataUrl}, ${p.planId}, ${p.planMerchant},
      ${p.createdAt}, ${p.createdSlot}, ${p.createdTx},
      ${p.planPda}, ${p.mint}, ${p.tokenProgram}, ${p.receiver}, ${p.periodStartAt}
    )
    ON CONFLICT (id, chain_id) DO NOTHING
    RETURNING id
  `
  return rows.length > 0
}

export async function getActiveSolanaPolicies(databaseUrl: string, chainId: number): Promise<PolicyRow[]> {
  const db = getDb(databaseUrl)
  return db<PolicyRow[]>`SELECT * FROM policies WHERE chain_id = ${chainId} AND active = true AND plan_pda IS NOT NULL`
}

export async function getSolanaPoliciesForPlan(databaseUrl: string, chainId: number, planPda: string): Promise<PolicyRow[]> {
  const db = getDb(databaseUrl)
  return db<PolicyRow[]>`SELECT * FROM policies WHERE chain_id = ${chainId} AND plan_pda = ${planPda}`
}

/** Sync on-chain period/cancellation state onto a policy row. */
export async function syncSolanaPolicyState(
  databaseUrl: string,
  chainId: number,
  id: string,
  s: { periodStartAt: Date; expiresAt: Date | null; nextChargeAt: Date | null }
): Promise<void> {
  const db = getDb(databaseUrl)
  if (s.nextChargeAt) {
    await db`
      UPDATE policies SET period_start_at = ${s.periodStartAt}, expires_at = ${s.expiresAt}, next_charge_at = ${s.nextChargeAt}
      WHERE id = ${id} AND chain_id = ${chainId}`
  } else {
    await db`
      UPDATE policies SET period_start_at = ${s.periodStartAt}, expires_at = ${s.expiresAt}
      WHERE id = ${id} AND chain_id = ${chainId}`
  }
}

/** Mark a Solana subscription ended (cancellation took effect or account closed). */
export async function endSolanaPolicy(databaseUrl: string, chainId: number, id: string, endedAt: Date): Promise<boolean> {
  const db = getDb(databaseUrl)
  const rows = await db`
    UPDATE policies SET active = false, ended_at = ${endedAt}
    WHERE id = ${id} AND chain_id = ${chainId} AND active = true
    RETURNING id`
  return rows.length > 0
}

export async function reactivateSolanaPolicy(databaseUrl: string, chainId: number, id: string): Promise<void> {
  const db = getDb(databaseUrl)
  await db`UPDATE policies SET expires_at = NULL WHERE id = ${id} AND chain_id = ${chainId}`
}

export async function setSolanaSpendingCap(databaseUrl: string, chainId: number, id: string, cap: string): Promise<void> {
  const db = getDb(databaseUrl)
  await db`UPDATE policies SET spending_cap = ${cap} WHERE id = ${id} AND chain_id = ${chainId}`
}

export async function getSolanaPoliciesByPayer(databaseUrl: string, payer: string): Promise<PolicyRow[]> {
  const db = getDb(databaseUrl)
  return db<PolicyRow[]>`SELECT * FROM policies WHERE payer = ${payer} AND plan_pda IS NOT NULL ORDER BY created_at DESC`
}

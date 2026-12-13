// Solana charge driver: the Solana side of executor/charge.ts::chargePolicy.
//
// Returns the same ChargeResult contract the executor already understands:
//   success   -> charge recorded, charge.succeeded webhook
//   skipped   -> period already paid on-chain (timing race), no-op
//   softFailed-> insufficient balance / authority revoked; counts toward
//                max consecutive failures -> policy.cancelled_by_failure
//   terminal  -> 'Spending cap exceeded' (completed) or 'not active'
//
// No protocol fee: the full amount goes to the plan destination.

import { address } from '@solana/kit'
import { fetchMaybeSubscriptionDelegation } from '@solana/subscriptions'
import type { ChargeResult, PolicyRow } from '../types.js'
import type { SolanaChainConfig } from './config.js'
import { getRelayerSolanaSigner } from './keys.js'
import { getRpc, buildSendAndConfirm, SolanaTxError } from './rpc.js'
import { buildChargeInstructions, getAuthorityState, loadPlan } from './transactions.js'
import { effectivePeriod } from './reconciler.js'
import { syncSolanaPolicyState } from '../db/solana.js'
import { createLogger } from '../utils/logger.js'

const logger = createLogger('solana:charge')

const nowSec = () => BigInt(Math.floor(Date.now() / 1000))

export async function chargeSolanaPolicy(
  policy: PolicyRow,
  chain: SolanaChainConfig,
  databaseUrl: string
): Promise<ChargeResult> {
  const policyId = policy.id
  const rpc = getRpc(chain)
  const programAddress = address(chain.solana.programId)
  const planPda = policy.plan_pda
  if (!planPda) return { success: false, terminal: true, policyId, error: 'Policy not active (missing plan PDA)' }

  const [sub, plan] = await Promise.all([
    fetchMaybeSubscriptionDelegation(rpc, address(policyId)),
    loadPlan(chain, planPda),
  ])
  if (!sub.exists) return { success: false, terminal: true, policyId, error: 'Policy not active (subscription closed)' }
  if (!plan) return { success: false, terminal: true, policyId, error: 'Policy not active (plan closed)' }

  const d = sub.data
  const now = nowSec()
  if (d.expiresAtTs !== 0n && now >= d.expiresAtTs) {
    return { success: false, terminal: true, policyId, error: 'Policy not active (cancelled)' }
  }
  if (plan.data.data.endTs !== 0n && now > plan.data.data.endTs) {
    return { success: false, terminal: true, policyId, error: 'Policy not active (plan ended)' }
  }

  const amount = d.terms.amount
  const eff = effectivePeriod(d, now)
  if (eff.pulled >= amount) {
    // Already paid this period: realign the schedule to the on-chain grid.
    await syncSolanaPolicyState(databaseUrl, chain.chainId, policyId, {
      periodStartAt: new Date(Number(eff.start) * 1000),
      expiresAt: d.expiresAtTs !== 0n ? new Date(Number(d.expiresAtTs) * 1000) : null,
      nextChargeAt: new Date(Number(eff.end) * 1000),
    })
    return { success: false, skipped: true, policyId, error: 'Too soon: period already charged' }
  }

  // Lifetime spending cap (service-enforced; the program has no lifetime cap).
  const cap = BigInt(policy.spending_cap || '0')
  if (cap > 0n && BigInt(policy.total_spent || '0') + amount > cap) {
    return { success: false, terminal: true, policyId, error: 'Spending cap exceeded' }
  }

  const auth = await getAuthorityState(rpc, address(policy.payer), plan.data.data.mint, plan.tokenProgram, programAddress)
  if (!auth.exists || !auth.delegateOk) {
    return { success: false, softFailed: true, policyId, error: 'Insufficient allowance: subscription authority revoked' }
  }
  if (auth.balance < amount) {
    return { success: false, softFailed: true, policyId, error: 'Insufficient balance' }
  }

  const relayer = await getRelayerSolanaSigner()
  if (!plan.data.data.pullers.includes(relayer.address)) {
    return { success: false, policyId, error: 'Relayer is not an authorized puller for this plan' }
  }

  try {
    const ixs = await buildChargeInstructions(chain, relayer, {
      planPda,
      subscriptionPda: policyId,
      subscriber: policy.payer,
      amount,
      plan,
    })
    const { signature } = await buildSendAndConfirm(chain, relayer, ixs, { computeUnitLimit: 120_000 })
    logger.info({ policyId, signature, amount: amount.toString() }, 'Solana charge succeeded')
    return { success: true, policyId, txHash: signature, amount: amount.toString() }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const signature = err instanceof SolanaTxError ? err.signature : undefined
    if (/exceeds period limit|AmountExceedsPeriodLimit|PeriodNotElapsed/i.test(msg)) {
      return { success: false, skipped: true, policyId, error: 'Too soon: ' + msg }
    }
    if (/insufficient funds/i.test(msg)) {
      return { success: false, softFailed: true, policyId, txHash: signature, error: 'Insufficient balance' }
    }
    logger.error({ policyId, err: msg }, 'Solana charge failed')
    return { success: false, policyId, txHash: signature, error: msg }
  }
}

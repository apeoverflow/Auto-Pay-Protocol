// Solana "indexer": reconciles on-chain Plan / SubscriptionDelegation accounts
// into the policies table and queues the same webhooks the EVM indexer emits.
//
// Account state (not event logs) is the source of truth: it is idempotent,
// replayable, and detects cancel / resume / close even if logs were pruned.

import { address, type Address } from '@solana/kit'
import {
  PLAN_SIZE,
  SUBSCRIPTION_SIZE,
  DELEGATEE_OFFSET,
  PlanStatus,
  decodePlan,
  decodeSubscriptionDelegation,
  toEncodedAccount,
  type SubscriptionDelegation,
} from '@solana/subscriptions'
import type { SolanaChainConfig } from './config.js'
import { getRelayerSolanaSigner } from './keys.js'
import { getRpc, type SolanaRpc } from './rpc.js'
import { loadPlan } from './transactions.js'
import {
  endSolanaPolicy,
  getSolanaPlan,
  getSolanaPoliciesForPlan,
  insertSolanaPolicy,
  listSolanaPlans,
  markSolanaPlanStatus,
  reactivateSolanaPolicy,
  syncSolanaPolicyState,
  upsertSolanaPlan,
  type SolanaPlanRow,
} from '../db/solana.js'
import { queueWebhook } from '../db/webhooks.js'
import type { PolicyRow, WebhookPayload } from '../types.js'
import { createLogger } from '../utils/logger.js'
import { sleep } from '../utils/sleep.js'

const logger = createLogger('solana:reconciler')

const nowSec = () => BigInt(Math.floor(Date.now() / 1000))
const toDate = (sec: bigint) => new Date(Number(sec) * 1000)

/** Where the on-chain period grid currently is, accounting for lazy rollover. */
export function effectivePeriod(sub: Pick<SubscriptionDelegation, 'terms' | 'currentPeriodStartTs' | 'amountPulledInPeriod'>, now: bigint) {
  const len = sub.terms.periodHours * 3600n
  let start = sub.currentPeriodStartTs
  let pulled = sub.amountPulledInPeriod
  if (len > 0n && now >= start + len) {
    start = start + ((now - start) / len) * len
    pulled = 0n
  }
  return { start, end: start + len, pulled, len }
}

interface RawAccount { pubkey: Address; account: { data: [string, string]; owner: Address; lamports: bigint; executable: boolean; space?: bigint } }

async function getProgramAccountsRaw(rpc: SolanaRpc, programId: Address, filters: unknown[]): Promise<RawAccount[]> {
  const res = await rpc
    .getProgramAccounts(programId, { encoding: 'base64', commitment: 'confirmed', filters: filters as never })
    .send()
  return res as unknown as RawAccount[]
}

function toEncoded(raw: RawAccount, programId: Address) {
  return toEncodedAccount(raw as never, programId)
}

/** Plans on-chain that authorise this relayer as a puller (auto-discovery). */
async function discoverPlans(chain: SolanaChainConfig, rpc: SolanaRpc, relayer: Address) {
  const programId = address(chain.solana.programId)
  const raws = await getProgramAccountsRaw(rpc, programId, [{ dataSize: BigInt(PLAN_SIZE) }])
  const out = []
  for (const raw of raws) {
    try {
      const plan = decodePlan(toEncoded(raw, programId))
      if (plan.data.data.pullers.includes(relayer)) out.push(plan)
    } catch {
      /* not a plan */
    }
  }
  return out
}

async function fetchSubscriptionsForPlan(chain: SolanaChainConfig, rpc: SolanaRpc, planPda: string) {
  const programId = address(chain.solana.programId)
  const raws = await getProgramAccountsRaw(rpc, programId, [
    { dataSize: BigInt(SUBSCRIPTION_SIZE) },
    { memcmp: { offset: BigInt(DELEGATEE_OFFSET), bytes: planPda, encoding: 'base58' } },
  ])
  const out: Array<{ address: Address; data: SubscriptionDelegation }> = []
  for (const raw of raws) {
    try {
      const decoded = decodeSubscriptionDelegation(toEncoded(raw, programId))
      out.push({ address: decoded.address, data: decoded.data })
    } catch {
      /* skip */
    }
  }
  return out
}

async function creationInfo(rpc: SolanaRpc, account: Address): Promise<{ signature: string; slot: number; time: Date | null }> {
  try {
    const sigs = await rpc.getSignaturesForAddress(account, { limit: 1000, commitment: 'confirmed' }).send()
    const oldest = sigs[sigs.length - 1]
    if (oldest) {
      return { signature: oldest.signature, slot: Number(oldest.slot), time: oldest.blockTime ? toDate(BigInt(oldest.blockTime)) : null }
    }
  } catch (err) {
    logger.debug({ account, err }, 'getSignaturesForAddress failed')
  }
  return { signature: '', slot: 0, time: null }
}

export function planRefFromMetadata(metadataUri: string): { planId: string | null; planMerchant: string | null } {
  try {
    const segments = new URL(metadataUri).pathname.split('/').filter(Boolean)
    if (segments[0] === 'metadata' && segments.length >= 3) return { planMerchant: segments[1], planId: segments[2] }
  } catch {
    /* not a URL */
  }
  return { planId: null, planMerchant: null }
}

function webhook(event: WebhookPayload['event'], chainId: number, p: { id: string; payer: string; merchant: string }, extra: Partial<WebhookPayload['data']> = {}): WebhookPayload {
  return {
    event,
    timestamp: new Date().toISOString(),
    data: { policyId: p.id, chainId, payer: p.payer, merchant: p.merchant, ...extra },
  }
}

export interface ReconcileStats {
  plans: number
  created: number
  cancelled: number
  resumed: number
  ended: number
}

export async function reconcileSolanaChain(
  chain: SolanaChainConfig,
  databaseUrl: string,
  merchantFilter: Set<string> | null,
  opts: { discover?: boolean } = {}
): Promise<ReconcileStats> {
  const rpc = getRpc(chain)
  const relayer = await getRelayerSolanaSigner()
  const stats: ReconcileStats = { plans: 0, created: 0, cancelled: 0, resumed: 0, ended: 0 }
  const now = nowSec()

  // 1. Discover plans that list us as a puller (merchants may create plans
  //    outside the AutoPay UI) and register them.
  if (opts.discover) {
    const discovered = await discoverPlans(chain, rpc, relayer.address)
    for (const plan of discovered) {
      if (merchantFilter && !merchantFilter.has(plan.data.owner)) continue
      const dest = plan.data.data.destinations.find((d) => d !== '11111111111111111111111111111111') ?? plan.data.owner
      const mintInfo = await rpc.getAccountInfo(plan.data.data.mint, { encoding: 'base64' }).send()
      await upsertSolanaPlan(databaseUrl, {
        planPda: plan.address,
        chainId: chain.chainId,
        merchant: plan.data.owner,
        planId: plan.data.data.planId.toString(),
        mint: plan.data.data.mint,
        tokenProgram: (mintInfo.value?.owner ?? chain.solana.tokenProgram) as string,
        amount: plan.data.data.terms.amount.toString(),
        periodHours: Number(plan.data.data.terms.periodHours),
        createdAtTs: plan.data.data.terms.createdAt,
        endTs: plan.data.data.endTs,
        status: plan.data.status === PlanStatus.Active ? 'active' : 'sunset',
        destination: dest,
        metadataUri: plan.data.data.metadataUri,
      })
    }
  }

  // 2. Reconcile each known plan's subscriptions.
  const plans = await listSolanaPlans(databaseUrl, chain.chainId)
  for (const planRow of plans) {
    if (merchantFilter && !merchantFilter.has(planRow.merchant)) continue
    stats.plans++
    try {
      await reconcilePlan(chain, rpc, databaseUrl, planRow, now, stats)
    } catch (err) {
      logger.error({ plan: planRow.plan_pda, err: err instanceof Error ? err.message : err }, 'Plan reconcile failed')
    }
  }
  return stats
}

async function reconcilePlan(
  chain: SolanaChainConfig,
  rpc: SolanaRpc,
  databaseUrl: string,
  planRow: SolanaPlanRow,
  now: bigint,
  stats: ReconcileStats
) {
  const plan = await loadPlan(chain, planRow.plan_pda)
  const known = await getSolanaPoliciesForPlan(databaseUrl, chain.chainId, planRow.plan_pda)
  const knownById = new Map<string, PolicyRow>(known.map((p) => [p.id, p]))

  if (!plan) {
    // Plan account closed: every subscription under it is over.
    await markSolanaPlanStatus(databaseUrl, chain.chainId, planRow.plan_pda, 'closed')
    for (const p of known) {
      if (p.active && (await endSolanaPolicy(databaseUrl, chain.chainId, p.id, new Date()))) {
        stats.ended++
        await queueWebhook(databaseUrl, p.id, 'policy.revoked', webhook('policy.revoked', chain.chainId, p, { endTime: Math.floor(Date.now() / 1000), reason: 'Plan closed' }))
      }
    }
    return
  }

  // Keep plan status / end date / metadata fresh.
  const status = plan.data.status === PlanStatus.Active ? 'active' : 'sunset'
  if (status !== planRow.status || plan.data.data.endTs.toString() !== String(planRow.end_ts) || plan.data.data.metadataUri !== planRow.metadata_uri) {
    await upsertSolanaPlan(databaseUrl, {
      planPda: planRow.plan_pda, chainId: chain.chainId, merchant: planRow.merchant, planId: planRow.plan_id,
      mint: planRow.mint, tokenProgram: planRow.token_program, amount: planRow.amount, periodHours: planRow.period_hours,
      createdAtTs: BigInt(planRow.created_at_ts), endTs: plan.data.data.endTs, status, destination: planRow.destination,
      metadataUri: plan.data.data.metadataUri,
    })
  }

  const planEnd = plan.data.data.endTs
  const onChain = await fetchSubscriptionsForPlan(chain, rpc, planRow.plan_pda)
  const seen = new Set<string>()

  for (const sub of onChain) {
    const id = sub.address as string
    seen.add(id)
    const d = sub.data
    const subscriber = d.header.delegator as string
    const eff = effectivePeriod(d, now)
    const intervalSeconds = Number(eff.len)
    const existing = knownById.get(id)

    if (!existing) {
      // New subscription (checkout, or subscribed outside AutoPay).
      const info = await creationInfo(rpc, sub.address)
      const ref = planRefFromMetadata(plan.data.data.metadataUri)
      const pulledThisPeriod = eff.pulled >= d.terms.amount
      const inserted = await insertSolanaPolicy(databaseUrl, {
        subscriptionPda: id,
        chainId: chain.chainId,
        payer: subscriber,
        merchant: planRow.merchant,
        planPda: planRow.plan_pda,
        amount: d.terms.amount.toString(),
        intervalSeconds,
        spendingCap: '0',
        metadataUrl: plan.data.data.metadataUri || null,
        planId: ref.planId,
        planMerchant: ref.planMerchant,
        mint: planRow.mint,
        tokenProgram: planRow.token_program,
        receiver: planRow.destination,
        periodStartAt: toDate(eff.start),
        pulledThisPeriod,
        createdAt: info.time ?? toDate(d.currentPeriodStartTs),
        createdSlot: info.slot,
        createdTx: info.signature,
      })
      if (inserted) {
        stats.created++
        await queueWebhook(databaseUrl, id, 'policy.created', webhook('policy.created', chain.chainId, { id, payer: subscriber, merchant: planRow.merchant }, {
          chargeAmount: d.terms.amount.toString(),
          interval: intervalSeconds,
          spendingCap: '0',
          metadataUrl: plan.data.data.metadataUri,
          planPda: planRow.plan_pda,
          txHash: info.signature || undefined,
        }))
        if (d.expiresAtTs !== 0n) {
          await syncSolanaPolicyState(databaseUrl, chain.chainId, id, { periodStartAt: toDate(eff.start), expiresAt: toDate(d.expiresAtTs), nextChargeAt: null })
        }
      }
      continue
    }

    if (!existing.active) continue // ended / cancelled-by-failure / completed: terminal in AutoPay

    // Cancellation scheduled or resumed?
    const expiresAt = d.expiresAtTs !== 0n ? toDate(d.expiresAtTs) : null
    const hadExpiry = !!existing.expires_at
    if (expiresAt && !hadExpiry) {
      stats.cancelled++
      await queueWebhook(databaseUrl, id, 'policy.revoked', webhook('policy.revoked', chain.chainId, existing, { endTime: Number(d.expiresAtTs) }))
    } else if (!expiresAt && hadExpiry) {
      stats.resumed++
      await reactivateSolanaPolicy(databaseUrl, chain.chainId, id)
      await queueWebhook(databaseUrl, id, 'policy.resumed', webhook('policy.resumed', chain.chainId, existing))
    }

    // Effective end: cancellation time, or one second past the plan end.
    const endSec = d.expiresAtTs !== 0n ? d.expiresAtTs : planEnd !== 0n ? planEnd + 1n : 0n
    if (endSec !== 0n && now >= endSec) {
      if (await endSolanaPolicy(databaseUrl, chain.chainId, id, toDate(endSec))) stats.ended++
      continue
    }

    // Keep next_charge_at on the on-chain period grid once this period is paid.
    // While unpaid, the executor owns next_charge_at (retry backoff).
    const paid = eff.pulled >= d.terms.amount
    await syncSolanaPolicyState(databaseUrl, chain.chainId, id, {
      periodStartAt: toDate(eff.start),
      expiresAt,
      nextChargeAt: paid ? toDate(eff.end) : null,
    })
  }

  // Subscription accounts that disappeared (revoked/closed by the subscriber).
  for (const p of known) {
    if (!p.active || seen.has(p.id)) continue
    if (await endSolanaPolicy(databaseUrl, chain.chainId, p.id, new Date())) {
      stats.ended++
      if (!p.expires_at) {
        await queueWebhook(databaseUrl, p.id, 'policy.revoked', webhook('policy.revoked', chain.chainId, p, { endTime: Math.floor(Date.now() / 1000), reason: 'Subscription closed' }))
      }
    }
  }
}

/** Reconcile one plan right away (used after a checkout is submitted). */
export async function reconcileSolanaPlanNow(chain: SolanaChainConfig, databaseUrl: string, planPda: string): Promise<ReconcileStats> {
  const stats: ReconcileStats = { plans: 1, created: 0, cancelled: 0, resumed: 0, ended: 0 }
  const row = await getSolanaPlan(databaseUrl, chain.chainId, planPda)
  if (!row) return { ...stats, plans: 0 }
  await reconcilePlan(chain, getRpc(chain), databaseUrl, row, nowSec(), stats)
  return stats
}

export async function startSolanaReconcilerLoop(
  chain: SolanaChainConfig,
  databaseUrl: string,
  merchantFilter: Set<string> | null,
  signal: AbortSignal
): Promise<void> {
  const discoverEvery = Math.max(1, parseInt(process.env.SOLANA_DISCOVER_EVERY_TICKS ?? '15', 10))
  // Off by default: plans are registered when published through the API and
  // on first checkout. Discovery scans every Plan account of the program,
  // which is expensive on mainnet.
  const discoverEnabled = (process.env.SOLANA_DISCOVER_PLANS ?? 'false').toLowerCase() === 'true'
  logger.info({ chainId: chain.chainId, pollIntervalMs: chain.pollIntervalMs, rpc: redact(chain.solana.rpcUrl) }, 'Starting Solana reconciler loop')
  let tick = 0
  while (!signal.aborted) {
    try {
      const stats = await reconcileSolanaChain(chain, databaseUrl, merchantFilter, { discover: discoverEnabled && tick % discoverEvery === 0 })
      if (stats.created || stats.cancelled || stats.resumed || stats.ended) logger.info({ chainId: chain.chainId, ...stats }, 'Solana reconcile')
    } catch (err) {
      logger.error({ chainId: chain.chainId, err: err instanceof Error ? err.message : err }, 'Solana reconcile error')
    }
    tick++
    await sleep(chain.pollIntervalMs, signal)
  }
  logger.info({ chainId: chain.chainId }, 'Solana reconciler loop stopped')
}

/** Hide API keys embedded in RPC URLs when logging. */
export function redact(url: string): string {
  try {
    const u = new URL(url)
    if (u.search) u.search = '?…'
    if (u.pathname.length > 20) u.pathname = u.pathname.slice(0, 8) + '…'
    return u.toString()
  } catch {
    return '[rpc]'
  }
}


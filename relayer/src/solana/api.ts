// HTTP routes for AutoPay on Solana. Mounted by api/index.ts under /solana/*.
//
// The relayer builds every transaction and pays the network fee (and, for
// first-time subscribers, the authority + subscription rent). Wallets only
// sign. Nothing here charges a fee: the full plan amount reaches the merchant.
//
//   GET  /solana/config
//   POST /solana/plans/prepare           -> tx for the merchant to sign
//   POST /solana/plans/register          -> index a plan that lists us as puller
//   GET  /solana/plans/:planPda          -> plan terms (on-chain) + metadata URI
//   GET  /solana/merchants/:addr/plans   -> merchant's plans
//   POST /solana/checkout/prepare        -> subscribe + first payment tx
//   POST /solana/submit                  -> broadcast a tx we built, once signed
//   GET  /solana/subscriptions/:pda      -> subscription (DB + on-chain)
//   GET  /solana/payers/:addr/subscriptions
//   POST /solana/subscriptions/cancel/prepare
//   POST /solana/subscriptions/resume/prepare
//   POST /solana/authority/revoke/prepare -> wallet-wide kill switch
//   POST /solana/subscriptions/:pda/cap  -> lifetime cap (payer-signed message)

import type { IncomingMessage, ServerResponse } from 'node:http'
import { address, getBase64Encoder, getTransactionDecoder, getPublicKeyFromAddress, verifySignature } from '@solana/kit'
import { fetchMaybeSubscriptionDelegation, PlanStatus } from '@solana/subscriptions'
import type { RelayerConfig } from '../types.js'
import { getEnabledChains, isMerchantAllowed } from '../config.js'
import { isSolanaChain, explorerTxUrl, type SolanaChainConfig } from './config.js'
import { getRelayerSolanaSigner, hasSolanaKey } from './keys.js'
import { getRpc, messageOf, isFullySigned, sendAndConfirm, SolanaTxError, type BuiltTransaction } from './rpc.js'
import {
  CheckoutError,
  buildCheckoutTransaction,
  buildCreatePlanTransaction,
  buildCancelTransaction,
  buildResumeTransaction,
  buildRevokeAuthorityTransaction,
  loadPlan,
} from './transactions.js'
import { effectivePeriod, planRefFromMetadata, reconcileSolanaPlanNow } from './reconciler.js'
import {
  getSolanaPlan,
  listSolanaPlansForMerchant,
  getSolanaPoliciesByPayer,
  setSolanaSpendingCap,
  upsertSolanaPlan,
} from '../db/solana.js'
import { getPolicy } from '../db/policies.js'
import { verifySolanaMessage } from '../api/auth.js'
import { isSolanaAddress } from '../utils/address.js'
import { SlidingWindowRateLimiter } from '../api/rate-limit.js'
import { createLogger } from '../utils/logger.js'

const logger = createLogger('solana:api')

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

const prepareLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 30 })
const submitLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 20 })
const readLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 120 })

/** Smallest per-period amount (base units) we will sponsor a checkout for. */
const MIN_AMOUNT = BigInt(process.env.SOLANA_MIN_CHARGE_AMOUNT ?? '1000000') // 1 USDC

/** Approximate rent the relayer fronts for a first-time subscriber. */
const SUBSCRIBER_SPONSOR_LAMPORTS = 3_700_000n
const SUBSCRIPTION_ONLY_LAMPORTS = 2_000_000n

// Daily sponsorship budget per chain (UTC day), reserved at prepare time.
const sponsorSpend = new Map<number, { day: string; lamports: bigint }>()
function reserveSponsor(chain: SolanaChainConfig, lamports: bigint): boolean {
  const day = new Date().toISOString().slice(0, 10)
  const cur = sponsorSpend.get(chain.chainId)
  const spent = cur && cur.day === day ? cur.lamports : 0n
  if (spent + lamports > chain.solana.dailySponsorCapLamports) return false
  sponsorSpend.set(chain.chainId, { day, lamports: spent + lamports })
  return true
}

// Messages we built recently. /solana/submit only relays these, so the
// endpoint can't be used to broadcast arbitrary transactions.
const BUILT_TTL_MS = 3 * 60_000
const built = new Map<string, { chainId: number; expires: number; kind: string; planPda?: string; subscriptionPda?: string }>()
function remember(chain: SolanaChainConfig, tx: BuiltTransaction, kind: string, extra: { planPda?: string; subscriptionPda?: string } = {}) {
  const now = Date.now()
  for (const [k, v] of built) if (v.expires < now) built.delete(k)
  built.set(tx.messageBase64, { chainId: chain.chainId, expires: now + BUILT_TTL_MS, kind, ...extra })
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > 64 * 1024) {
        req.destroy()
        reject(new CheckoutError('Body too large', 'BODY_TOO_LARGE', 413))
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      try {
        const s = Buffer.concat(chunks).toString()
        resolve(s ? JSON.parse(s) : {})
      } catch {
        reject(new CheckoutError('Invalid JSON body', 'INVALID_JSON'))
      }
    })
    req.on('error', reject)
  })
}

function ip(req: IncomingMessage) {
  return req.socket.remoteAddress || 'unknown'
}

function limited(res: ServerResponse, limiter: SlidingWindowRateLimiter, key: string): boolean {
  const r = limiter.check(key)
  if (r.allowed) return false
  res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(Math.ceil((r.retryAfterMs ?? 60_000) / 1000)) })
  res.end(JSON.stringify({ error: 'Too many requests' }))
  return true
}

function enabledSolanaChains(config: RelayerConfig): SolanaChainConfig[] {
  return getEnabledChains(config).filter(isSolanaChain)
}

function chainFrom(config: RelayerConfig, raw: unknown): SolanaChainConfig {
  const chains = enabledSolanaChains(config)
  if (chains.length === 0) throw new CheckoutError('Solana is not enabled on this relayer', 'SOLANA_DISABLED', 503)
  if (raw === undefined || raw === null || raw === '') {
    if (chains.length === 1) return chains[0]
    throw new CheckoutError('chainId is required', 'CHAIN_REQUIRED')
  }
  const id = typeof raw === 'number' ? raw : parseInt(String(raw), 10)
  const chain = chains.find((c) => c.chainId === id)
  if (!chain) throw new CheckoutError(`Solana chain ${raw} is not enabled`, 'UNKNOWN_CHAIN')
  return chain
}

function solAddr(v: unknown, field: string): string {
  if (typeof v !== 'string' || !isSolanaAddress(v)) throw new CheckoutError(`${field} must be a Solana address`, 'INVALID_ADDRESS')
  return v
}

function bigIntFrom(v: unknown, field: string): bigint {
  if (typeof v === 'bigint') return v
  if ((typeof v === 'number' && Number.isInteger(v) && v >= 0) || (typeof v === 'string' && /^\d+$/.test(v))) return BigInt(v)
  throw new CheckoutError(`${field} must be a non-negative integer (base units)`, 'INVALID_NUMBER')
}

function txResponse(chain: SolanaChainConfig, tx: BuiltTransaction, extra: Record<string, unknown> = {}) {
  return {
    chainId: chain.chainId,
    transaction: tx.transaction,
    lastValidBlockHeight: tx.lastValidBlockHeight,
    ...extra,
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/** Returns true when the request was handled. */
export async function handleSolanaRoute(
  config: RelayerConfig,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  params: URLSearchParams
): Promise<boolean> {
  if (!path.startsWith('/solana/') && path !== '/solana') return false
  try {
    await route(config, req, res, path, params)
  } catch (err) {
    if (err instanceof CheckoutError) {
      json(res, err.status, { error: err.message, code: err.code })
    } else {
      const msg = err instanceof Error ? err.message : String(err)
      logger.error({ path, err: msg }, 'Solana API error')
      json(res, 500, { error: 'Internal error' })
    }
  }
  return true
}

async function route(config: RelayerConfig, req: IncomingMessage, res: ServerResponse, path: string, params: URLSearchParams) {
  const method = req.method

  if (path === '/solana/config' && method === 'GET') {
    const chains = enabledSolanaChains(config)
    const puller = hasSolanaKey() ? (await getRelayerSolanaSigner()).address : null
    json(res, 200, {
      enabled: chains.length > 0,
      relayer: puller,
      fees: { protocolFeeBps: 0 },
      chains: chains.map((c) => ({
        chainId: c.chainId,
        name: c.name,
        programId: c.solana.programId,
        usdcMint: c.solana.usdcMint,
        tokenProgram: c.solana.tokenProgram,
        explorer: c.solana.explorer,
        explorerSuffix: c.solana.explorerSuffix,
        // Never expose a keyed provider URL: browsers get a public endpoint.
        publicRpcUrl: process.env[c.chainId === 101 ? 'SOLANA_PUBLIC_RPC_URL' : 'SOLANA_DEVNET_PUBLIC_RPC_URL'] || null,
      })),
    })
    return
  }

  // ---- Plans ---------------------------------------------------------------

  if (path === '/solana/plans/prepare' && method === 'POST') {
    if (limited(res, prepareLimiter, ip(req))) return
    const body = await readJson(req)
    const chain = chainFrom(config, body.chainId)
    const merchant = solAddr(body.merchant, 'merchant')
    if (!isMerchantAllowed(merchant, config)) throw new CheckoutError('Merchant not allowed on this relayer', 'MERCHANT_NOT_ALLOWED', 403)
    const amount = bigIntFrom(body.amount, 'amount')
    if (amount < MIN_AMOUNT) throw new CheckoutError(`amount must be at least ${MIN_AMOUNT} base units`, 'AMOUNT_TOO_SMALL')
    const periodHours = Number(body.periodHours)
    const metadataUri = typeof body.metadataUri === 'string' ? body.metadataUri : ''
    const relayer = await getRelayerSolanaSigner()
    const tx = await buildCreatePlanTransaction(chain, relayer, {
      merchant,
      amount,
      periodHours,
      endTs: body.endTs !== undefined ? bigIntFrom(body.endTs, 'endTs') : undefined,
      destination: body.destination ? solAddr(body.destination, 'destination') : undefined,
      metadataUri,
      planId: body.planId !== undefined ? bigIntFrom(body.planId, 'planId') : undefined,
    })
    remember(chain, tx, 'plan', { planPda: tx.planPda })
    json(res, 200, txResponse(chain, tx, { planPda: tx.planPda, planId: tx.planId, signers: [merchant] }))
    return
  }

  if (path === '/solana/plans/register' && method === 'POST') {
    if (limited(res, prepareLimiter, ip(req))) return
    const body = await readJson(req)
    const chain = chainFrom(config, body.chainId)
    const planPda = solAddr(body.planPda, 'planPda')
    const row = await registerPlan(config, chain, planPda, typeof body.signature === 'string' ? body.signature : null)
    json(res, 200, { plan: row })
    return
  }

  const merchantPlans = path.match(/^\/solana\/merchants\/([1-9A-HJ-NP-Za-km-z]{32,44})\/plans$/)
  if (merchantPlans && method === 'GET') {
    if (limited(res, readLimiter, ip(req))) return
    const plans = await listSolanaPlansForMerchant(config.databaseUrl, merchantPlans[1])
    json(res, 200, { plans })
    return
  }

  const planMatch = path.match(/^\/solana\/plans\/([1-9A-HJ-NP-Za-km-z]{32,44})$/)
  if (planMatch && method === 'GET') {
    if (limited(res, readLimiter, ip(req))) return
    const chain = chainFrom(config, params.get('chainId'))
    const plan = await loadPlan(chain, planMatch[1])
    if (!plan) throw new CheckoutError('Plan not found', 'PLAN_NOT_FOUND', 404)
    const relayer = await getRelayerSolanaSigner()
    const d = plan.data
    json(res, 200, {
      chainId: chain.chainId,
      planPda: plan.address,
      merchant: d.owner,
      onchainPlanId: d.data.planId,
      mint: d.data.mint,
      tokenProgram: plan.tokenProgram,
      amount: d.data.terms.amount,
      periodHours: d.data.terms.periodHours,
      intervalSeconds: Number(d.data.terms.periodHours) * 3600,
      endTs: d.data.endTs,
      status: d.status === PlanStatus.Active ? 'active' : 'sunset',
      destination: plan.destination,
      metadataUri: d.data.metadataUri,
      ...planRefFromMetadata(d.data.metadataUri),
      relayerIsPuller: d.data.pullers.includes(relayer.address),
      protocolFeeBps: 0,
    })
    return
  }

  // ---- Checkout -------------------------------------------------------------

  if (path === '/solana/checkout/prepare' && method === 'POST') {
    if (limited(res, prepareLimiter, ip(req))) return
    const body = await readJson(req)
    const chain = chainFrom(config, body.chainId)
    const planPda = solAddr(body.planPda, 'planPda')
    const subscriber = solAddr(body.subscriber, 'subscriber')
    if (limited(res, prepareLimiter, `sub:${subscriber}`)) return
    const relayer = await getRelayerSolanaSigner()
    const tx = await buildCheckoutTransaction(chain, relayer, { planPda, subscriber })
    if (!isMerchantAllowed(tx.merchant, config)) throw new CheckoutError('Merchant not allowed on this relayer', 'MERCHANT_NOT_ALLOWED', 403)
    if (BigInt(tx.amount) < MIN_AMOUNT) throw new CheckoutError('Plan amount is below the sponsorship minimum', 'AMOUNT_TOO_SMALL')
    const cost = tx.initializesAuthority ? SUBSCRIBER_SPONSOR_LAMPORTS : SUBSCRIPTION_ONLY_LAMPORTS
    if (!reserveSponsor(chain, cost)) {
      throw new CheckoutError('Daily sponsorship budget reached, please try again later', 'SPONSOR_CAP', 503)
    }
    // Register the plan if we haven't seen it yet so the reconciler tracks it.
    if (!(await getSolanaPlan(config.databaseUrl, chain.chainId, planPda))) {
      await registerPlan(config, chain, planPda, null)
    }
    remember(chain, tx, 'checkout', { planPda, subscriptionPda: tx.subscriptionPda })
    json(res, 200, txResponse(chain, tx, {
      subscriptionPda: tx.subscriptionPda,
      planPda: tx.planPda,
      merchant: tx.merchant,
      amount: tx.amount,
      periodHours: tx.periodHours,
      mint: tx.mint,
      initializesAuthority: tx.initializesAuthority,
      signers: [subscriber],
    }))
    return
  }

  if (path === '/solana/submit' && method === 'POST') {
    if (limited(res, submitLimiter, ip(req))) return
    const body = await readJson(req)
    const chain = chainFrom(config, body.chainId)
    const wire = body.transaction
    if (typeof wire !== 'string' || wire.length > 4096) throw new CheckoutError('transaction must be base64', 'INVALID_TX')
    let message: string
    try {
      // Validate it decodes as a transaction before looking it up.
      getTransactionDecoder().decode(getBase64Encoder().encode(wire))
      message = messageOf(wire)
    } catch {
      throw new CheckoutError('transaction must be a base64 wire transaction', 'INVALID_TX')
    }
    // Accept transactions this relayer built: either remembered by this
    // instance, or carrying a valid relayer (fee payer) signature, which only
    // this relayer can produce. The second path keeps submit working across
    // multiple relayer replicas.
    let entry = built.get(message)
    if (entry && (entry.chainId !== chain.chainId || entry.expires < Date.now())) entry = undefined
    if (!entry) {
      if (!(await hasValidRelayerSignature(wire))) {
        throw new CheckoutError('Unknown or expired transaction; prepare it again', 'UNKNOWN_TX', 409)
      }
      entry = { chainId: chain.chainId, expires: Date.now(), kind: 'relayed' }
    }
    if (!isFullySigned(wire)) throw new CheckoutError('Transaction is missing a wallet signature', 'NOT_SIGNED')
    try {
      const { signature, slot } = await sendAndConfirm(chain, wire as never)
      built.delete(message)
      if (entry.kind === 'plan' && entry.planPda) {
        await registerPlan(config, chain, entry.planPda, signature).catch((err) =>
          logger.warn({ err: err instanceof Error ? err.message : err }, 'Plan registration after submit failed')
        )
      } else if (entry.planPda) {
        await reconcileSolanaPlanNow(chain, config.databaseUrl, entry.planPda).catch((err) =>
          logger.warn({ err: err instanceof Error ? err.message : err }, 'Immediate reconcile failed')
        )
      }
      json(res, 200, {
        signature,
        slot,
        kind: entry.kind,
        planPda: entry.planPda,
        subscriptionPda: entry.subscriptionPda,
        // Field names shared with the EVM checkout redirect contract.
        policyId: entry.subscriptionPda,
        txHash: signature,
        explorerUrl: explorerTxUrl(chain, signature),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const sig = err instanceof SolanaTxError ? err.signature : undefined
      json(res, 422, { error: msg, code: 'TX_FAILED', signature: sig })
    }
    return
  }

  // ---- Subscriptions ---------------------------------------------------------

  const payerSubs = path.match(/^\/solana\/payers\/([1-9A-HJ-NP-Za-km-z]{32,44})\/subscriptions$/)
  if (payerSubs && method === 'GET') {
    if (limited(res, readLimiter, ip(req))) return
    const rows = await getSolanaPoliciesByPayer(config.databaseUrl, payerSubs[1])
    json(res, 200, { subscriptions: rows.map(policyView) })
    return
  }

  if (path === '/solana/subscriptions/cancel/prepare' && method === 'POST') {
    if (limited(res, prepareLimiter, ip(req))) return
    const body = await readJson(req)
    const chain = chainFrom(config, body.chainId)
    const { sub, subscriber, planPda } = await loadSubscription(chain, solAddr(body.subscriptionPda, 'subscriptionPda'))
    if (sub.expiresAtTs !== 0n) throw new CheckoutError('Subscription is already cancelled', 'ALREADY_CANCELLED')
    const tx = await buildCancelTransaction(chain, await getRelayerSolanaSigner(), { subscriber, planPda })
    remember(chain, tx, 'cancel', { planPda, subscriptionPda: body.subscriptionPda as string })
    const eff = effectivePeriod(sub, BigInt(Math.floor(Date.now() / 1000)))
    json(res, 200, txResponse(chain, tx, { signers: [subscriber], accessUntil: eff.end }))
    return
  }

  if (path === '/solana/subscriptions/resume/prepare' && method === 'POST') {
    if (limited(res, prepareLimiter, ip(req))) return
    const body = await readJson(req)
    const chain = chainFrom(config, body.chainId)
    const subscriptionPda = solAddr(body.subscriptionPda, 'subscriptionPda')
    const { sub, subscriber, planPda } = await loadSubscription(chain, subscriptionPda)
    if (sub.expiresAtTs === 0n) throw new CheckoutError('Subscription is not cancelled', 'NOT_CANCELLED')
    const plan = await loadPlan(chain, planPda)
    if (!plan) throw new CheckoutError('Plan no longer exists', 'PLAN_NOT_FOUND', 404)
    const tx = await buildResumeTransaction(chain, await getRelayerSolanaSigner(), {
      subscriber,
      planPda,
      subscriptionPda,
      mint: plan.data.data.mint,
      expectedExpiresAtTs: sub.expiresAtTs,
    })
    remember(chain, tx, 'resume', { planPda, subscriptionPda })
    json(res, 200, txResponse(chain, tx, { signers: [subscriber] }))
    return
  }

  if (path === '/solana/authority/revoke/prepare' && method === 'POST') {
    if (limited(res, prepareLimiter, ip(req))) return
    const body = await readJson(req)
    const chain = chainFrom(config, body.chainId)
    const user = solAddr(body.user, 'user')
    const tx = await buildRevokeAuthorityTransaction(chain, await getRelayerSolanaSigner(), {
      user,
      mint: body.mint ? solAddr(body.mint, 'mint') : undefined,
    })
    remember(chain, tx, 'revoke')
    json(res, 200, txResponse(chain, tx, { signers: [user] }))
    return
  }

  const capMatch = path.match(/^\/solana\/subscriptions\/([1-9A-HJ-NP-Za-km-z]{32,44})\/cap$/)
  if (capMatch && method === 'POST') {
    if (limited(res, prepareLimiter, ip(req))) return
    const body = await readJson(req)
    const chain = chainFrom(config, body.chainId)
    const id = capMatch[1]
    const cap = bigIntFrom(body.spendingCap, 'spendingCap')
    const issuedAt = typeof body.issuedAt === 'string' ? body.issuedAt : ''
    const signature = typeof body.signature === 'string' ? body.signature : ''
    const ts = Date.parse(issuedAt)
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 5 * 60_000) {
      throw new CheckoutError('issuedAt must be an ISO timestamp within 5 minutes', 'STALE_SIGNATURE', 401)
    }
    const policy = await getPolicy(config.databaseUrl, chain.chainId, id)
    if (!policy) throw new CheckoutError('Subscription not found', 'NOT_FOUND', 404)
    const message = capMessage(id, cap, issuedAt)
    if (!(await verifySolanaMessage(policy.payer, message, signature))) {
      throw new CheckoutError('Invalid signature', 'INVALID_SIGNATURE', 401)
    }
    await setSolanaSpendingCap(config.databaseUrl, chain.chainId, id, cap.toString())
    json(res, 200, { ok: true, spendingCap: cap.toString(), message })
    return
  }

  const subMatch = path.match(/^\/solana\/subscriptions\/([1-9A-HJ-NP-Za-km-z]{32,44})$/)
  if (subMatch && method === 'GET') {
    if (limited(res, readLimiter, ip(req))) return
    const chain = chainFrom(config, params.get('chainId'))
    const id = subMatch[1]
    const [row, onchain] = await Promise.all([
      getPolicy(config.databaseUrl, chain.chainId, id),
      fetchMaybeSubscriptionDelegation(getRpc(chain), address(id)),
    ])
    if (!row && !onchain.exists) throw new CheckoutError('Subscription not found', 'NOT_FOUND', 404)
    const now = BigInt(Math.floor(Date.now() / 1000))
    const live = onchain.exists
      ? (() => {
          const d = onchain.data
          const eff = effectivePeriod(d, now)
          return {
            exists: true,
            subscriber: d.header.delegator,
            planPda: d.header.delegatee,
            amount: d.terms.amount,
            periodHours: d.terms.periodHours,
            currentPeriodStart: eff.start,
            currentPeriodEnd: eff.end,
            paidThisPeriod: eff.pulled >= d.terms.amount,
            cancelled: d.expiresAtTs !== 0n,
            expiresAt: d.expiresAtTs === 0n ? null : d.expiresAtTs,
            // Access continues through a cancelled subscription's paid period.
            hasAccess: d.expiresAtTs === 0n ? eff.pulled >= d.terms.amount || now < eff.end : now < d.expiresAtTs,
          }
        })()
      : { exists: false }
    json(res, 200, { chainId: chain.chainId, subscription: row ? policyView(row) : null, onchain: live })
    return
  }

  json(res, 404, { error: 'Not found' })
}

export function capMessage(subscriptionPda: string, cap: bigint, issuedAt: string): string {
  return `AutoPay: set lifetime spending cap\nSubscription: ${subscriptionPda}\nCap: ${cap.toString()}\nIssued At: ${issuedAt}`
}

async function hasValidRelayerSignature(wire: string): Promise<boolean> {
  try {
    const relayer = await getRelayerSolanaSigner()
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire))
    const sig = tx.signatures[relayer.address]
    if (!sig) return false
    const key = await getPublicKeyFromAddress(relayer.address)
    return await verifySignature(key, sig, tx.messageBytes)
  } catch {
    return false
  }
}

async function loadSubscription(chain: SolanaChainConfig, subscriptionPda: string) {
  const acct = await fetchMaybeSubscriptionDelegation(getRpc(chain), address(subscriptionPda))
  if (!acct.exists) throw new CheckoutError('Subscription not found on-chain', 'NOT_FOUND', 404)
  return { sub: acct.data, subscriber: acct.data.header.delegator as string, planPda: acct.data.header.delegatee as string }
}

async function registerPlan(config: RelayerConfig, chain: SolanaChainConfig, planPda: string, signature: string | null) {
  const plan = await loadPlan(chain, planPda)
  if (!plan) throw new CheckoutError('Plan not found on-chain', 'PLAN_NOT_FOUND', 404)
  const relayer = await getRelayerSolanaSigner()
  if (!plan.data.data.pullers.includes(relayer.address)) {
    throw new CheckoutError(`Plan must list the AutoPay relayer (${relayer.address}) as a puller`, 'RELAYER_NOT_PULLER')
  }
  if (!isMerchantAllowed(plan.data.owner, config)) throw new CheckoutError('Merchant not allowed on this relayer', 'MERCHANT_NOT_ALLOWED', 403)
  const ref = planRefFromMetadata(plan.data.data.metadataUri)
  await upsertSolanaPlan(config.databaseUrl, {
    planPda,
    chainId: chain.chainId,
    merchant: plan.data.owner,
    planId: plan.data.data.planId.toString(),
    metadataPlanId: ref.planId,
    mint: plan.data.data.mint,
    tokenProgram: plan.tokenProgram,
    amount: plan.data.data.terms.amount.toString(),
    periodHours: Number(plan.data.data.terms.periodHours),
    createdAtTs: plan.data.data.terms.createdAt,
    endTs: plan.data.data.endTs,
    status: plan.data.status === PlanStatus.Active ? 'active' : 'sunset',
    destination: plan.destination,
    metadataUri: plan.data.data.metadataUri,
    createdTx: signature,
  })
  return getSolanaPlan(config.databaseUrl, chain.chainId, planPda)
}

function policyView(p: Awaited<ReturnType<typeof getSolanaPoliciesByPayer>>[number]) {
  return {
    id: p.id,
    subscriptionPda: p.id,
    chainId: p.chain_id,
    payer: p.payer,
    merchant: p.merchant,
    planPda: p.plan_pda,
    amount: p.charge_amount,
    intervalSeconds: p.interval_seconds,
    spendingCap: p.spending_cap,
    totalSpent: p.total_spent,
    chargeCount: p.charge_count,
    active: p.active,
    nextChargeAt: p.next_charge_at,
    lastChargedAt: p.last_charged_at,
    expiresAt: p.expires_at ?? null,
    endedAt: p.ended_at,
    metadataUrl: p.metadata_url,
    planId: p.plan_id,
    planMerchant: p.plan_merchant,
    createdAt: p.created_at,
    createdTx: p.created_tx,
  }
}



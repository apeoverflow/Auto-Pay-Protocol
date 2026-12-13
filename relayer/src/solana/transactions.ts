// Transaction builders for AutoPay on Solana. The relayer builds every
// transaction; wallets only sign. Builders return partially-signed wire
// transactions (relayer signatures applied, wallet slots empty).

import {
  address,
  createNoopSigner,
  isSome,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from '@solana/kit'
import {
  fetchMaybeToken,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
} from '@solana-program/token'
import {
  PlanStatus,
  UNKNOWN_INIT_ID,
  fetchMaybePlan,
  fetchMaybeSubscriptionAuthority,
  fetchMaybeSubscriptionDelegation,
  findPlanPda,
  findSubscriptionAuthorityPda,
  findSubscriptionDelegationPda,
  getCancelSubscriptionOverlayInstructionAsync,
  getCreatePlanOverlayInstructionAsync,
  getInitSubscriptionAuthorityOverlayInstructionAsync,
  getResumeSubscriptionOverlayInstructionAsync,
  getRevokeSubscriptionAuthorityOverlayInstructionAsync,
  getSubscribeOverlayInstructionAsync,
  getTransferSubscriptionOverlayInstructionAsync,
  type Plan,
} from '@solana/subscriptions'
import type { SolanaChainConfig } from './config.js'
import { buildTransaction, getRpc, simulate, type BuiltTransaction, type SolanaRpc } from './rpc.js'

const ZERO = '11111111111111111111111111111111'

export class CheckoutError extends Error {
  constructor(message: string, readonly code: string, readonly status = 400) {
    super(message)
    this.name = 'CheckoutError'
  }
}

export async function ataOf(owner: Address, mint: Address, tokenProgram: Address): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram })
  return ata
}

export interface LoadedPlan {
  address: Address
  data: Plan
  /** First configured destination, or the owner when none are set. */
  destination: Address
  tokenProgram: Address
}

export async function loadPlan(chain: SolanaChainConfig, planPda: string): Promise<LoadedPlan | null> {
  const rpc = getRpc(chain)
  const maybe = await fetchMaybePlan(rpc, address(planPda))
  if (!maybe.exists) return null
  const data = maybe.data
  const dest = data.data.destinations.find((d) => d !== ZERO) ?? data.owner
  // Token program = owner of the mint account
  const mintInfo = await rpc.getAccountInfo(data.data.mint, { encoding: 'base64' }).send()
  const tokenProgram = (mintInfo.value?.owner ?? chain.solana.tokenProgram) as Address
  return { address: maybe.address, data, destination: dest as Address, tokenProgram }
}

export function planIsChargeable(plan: Plan, nowSec: bigint): { ok: boolean; reason?: string } {
  if (plan.status !== PlanStatus.Active) return { ok: false, reason: 'Plan is not accepting new subscribers (sunset)' }
  if (plan.data.endTs !== 0n && nowSec > plan.data.endTs) return { ok: false, reason: 'Plan has ended' }
  return { ok: true }
}

export interface AuthorityState {
  pda: Address
  exists: boolean
  initId: bigint | null
  /** Subscriber ATA exists and has the SA as its SPL delegate. */
  delegateOk: boolean
  ata: Address
  ataExists: boolean
  balance: bigint
}

export async function getAuthorityState(
  rpc: SolanaRpc,
  user: Address,
  mint: Address,
  tokenProgram: Address,
  programId: Address
): Promise<AuthorityState> {
  const [pda] = await findSubscriptionAuthorityPda({ user, tokenMint: mint }, { programAddress: programId })
  const ata = await ataOf(user, mint, tokenProgram)
  const [sa, token] = await Promise.all([
    fetchMaybeSubscriptionAuthority(rpc, pda),
    fetchMaybeToken(rpc, ata),
  ])
  const delegateOk = token.exists && isSome(token.data.delegate) && token.data.delegate.value === pda
  return {
    pda,
    exists: sa.exists,
    initId: sa.exists ? sa.data.initId : null,
    delegateOk,
    ata,
    ataExists: token.exists,
    balance: token.exists ? token.data.amount : 0n,
  }
}

// ---------------------------------------------------------------------------
// Checkout: [init authority?] + subscribe + first pull — one wallet signature
// ---------------------------------------------------------------------------

export interface CheckoutTx extends BuiltTransaction {
  subscriptionPda: string
  planPda: string
  subscriber: string
  merchant: string
  amount: string
  periodHours: number
  mint: string
  initializesAuthority: boolean
}

export async function buildCheckoutTransaction(
  chain: SolanaChainConfig,
  relayer: KeyPairSigner,
  params: { planPda: string; subscriber: string; /** Subscribe only; the executor collects the first payment. */ deferFirstPull?: boolean }
): Promise<CheckoutTx> {
  const rpc = getRpc(chain)
  const programAddress = address(chain.solana.programId)
  const subscriberAddr = address(params.subscriber)
  const plan = await loadPlan(chain, params.planPda)
  if (!plan) throw new CheckoutError('Plan not found on-chain', 'PLAN_NOT_FOUND', 404)

  const nowSec = BigInt(Math.floor(Date.now() / 1000))
  const chargeable = planIsChargeable(plan.data, nowSec)
  if (!chargeable.ok) throw new CheckoutError(chargeable.reason!, 'PLAN_INACTIVE')
  if (plan.data.owner !== relayer.address && !plan.data.data.pullers.includes(relayer.address)) {
    throw new CheckoutError('This plan does not authorise AutoPay to collect payments (relayer is not a puller)', 'NOT_PULLER')
  }

  const mint = plan.data.data.mint
  const amount = plan.data.data.terms.amount
  const subscriber = createNoopSigner(subscriberAddr)

  const auth = await getAuthorityState(rpc, subscriberAddr, mint, plan.tokenProgram, programAddress)
  if (!auth.ataExists) throw new CheckoutError('Your wallet has no token account for this currency. Fund it with USDC first.', 'NO_TOKEN_ACCOUNT')
  if (!params.deferFirstPull && auth.balance < amount) throw new CheckoutError('Insufficient balance for the first payment', 'INSUFFICIENT_BALANCE')

  const [subscriptionPda] = await findSubscriptionDelegationPda({ planPda: plan.address, subscriber: subscriberAddr }, { programAddress })
  const existing = await fetchMaybeSubscriptionDelegation(rpc, subscriptionPda)
  if (existing.exists) throw new CheckoutError('This wallet is already subscribed to this plan', 'ALREADY_SUBSCRIBED', 409)

  const ixs: Instruction[] = []
  const receiverAta = await ataOf(plan.destination, mint, plan.tokenProgram)
  ixs.push(
    getCreateAssociatedTokenIdempotentInstruction({
      payer: relayer,
      ata: receiverAta,
      owner: plan.destination,
      mint,
      tokenProgram: plan.tokenProgram,
    })
  )

  let initializesAuthority = false
  if (!auth.exists) {
    initializesAuthority = true
    ixs.push(
      await getInitSubscriptionAuthorityOverlayInstructionAsync({
        owner: subscriber,
        payer: relayer,
        tokenMint: mint,
        tokenProgram: plan.tokenProgram,
        userAta: auth.ata,
        programAddress,
      })
    )
  } else if (!auth.delegateOk) {
    throw new CheckoutError(
      'AutoPay charging was turned off for this wallet (token delegate revoked). Re-enable it from the AutoPay app, then retry.',
      'AUTHORITY_REVOKED'
    )
  }

  ixs.push(
    await getSubscribeOverlayInstructionAsync({
      subscriber,
      merchant: plan.data.owner,
      payer: relayer,
      planId: plan.data.data.planId,
      tokenMint: mint,
      expectedAmount: amount,
      expectedPeriodHours: plan.data.data.terms.periodHours,
      expectedCreatedAt: plan.data.data.terms.createdAt,
      expectedSubscriptionAuthorityInitId: auth.exists ? auth.initId! : UNKNOWN_INIT_ID,
      programAddress,
    })
  )

  if (!params.deferFirstPull) ixs.push(
    await getTransferSubscriptionOverlayInstructionAsync({
      amount,
      caller: relayer,
      delegator: subscriberAddr,
      planPda: plan.address,
      receiverAta,
      subscriptionPda,
      tokenMint: mint,
      tokenProgram: plan.tokenProgram,
      programAddress,
    })
  )

  const built = await buildTransaction(chain, relayer, ixs)
  const sim = await simulate(chain, built.transaction)
  if (!sim.ok) throw new CheckoutError(`Checkout simulation failed: ${sim.error}`, 'SIMULATION_FAILED')

  return {
    ...built,
    subscriptionPda,
    planPda: plan.address,
    subscriber: subscriberAddr,
    merchant: plan.data.owner,
    amount: amount.toString(),
    periodHours: Number(plan.data.data.terms.periodHours),
    mint,
    initializesAuthority,
  }
}

// ---------------------------------------------------------------------------
// Recurring charge (relayer signs everything)
// ---------------------------------------------------------------------------

export async function buildChargeInstructions(
  chain: SolanaChainConfig,
  relayer: KeyPairSigner,
  params: { planPda: string; subscriptionPda: string; subscriber: string; amount: bigint; plan: LoadedPlan }
): Promise<Instruction[]> {
  const programAddress = address(chain.solana.programId)
  const { plan } = params
  const receiverAta = await ataOf(plan.destination, plan.data.data.mint, plan.tokenProgram)
  return [
    getCreateAssociatedTokenIdempotentInstruction({
      payer: relayer,
      ata: receiverAta,
      owner: plan.destination,
      mint: plan.data.data.mint,
      tokenProgram: plan.tokenProgram,
    }),
    await getTransferSubscriptionOverlayInstructionAsync({
      amount: params.amount,
      caller: relayer,
      delegator: address(params.subscriber),
      planPda: address(params.planPda),
      receiverAta,
      subscriptionPda: address(params.subscriptionPda),
      tokenMint: plan.data.data.mint,
      tokenProgram: plan.tokenProgram,
      programAddress,
    }),
  ]
}

// ---------------------------------------------------------------------------
// Merchant: publish a plan (merchant signs; relayer pays the fee only)
// ---------------------------------------------------------------------------

export interface PlanTx extends BuiltTransaction {
  planPda: string
  planId: string
}

export const MAX_PERIOD_HOURS = 8760
export const METADATA_URI_MAX_BYTES = 128

export async function buildCreatePlanTransaction(
  chain: SolanaChainConfig,
  relayer: KeyPairSigner,
  params: {
    merchant: string
    amount: bigint
    periodHours: number
    endTs?: bigint
    destination?: string
    metadataUri: string
    planId?: bigint
    mint?: string
  }
): Promise<PlanTx> {
  if (params.amount <= 0n) throw new CheckoutError('Amount must be greater than zero', 'INVALID_AMOUNT')
  if (!Number.isInteger(params.periodHours) || params.periodHours < 1 || params.periodHours > MAX_PERIOD_HOURS) {
    throw new CheckoutError('Billing period must be between 1 and 8760 hours', 'INVALID_PERIOD')
  }
  if (Buffer.byteLength(params.metadataUri, 'utf8') > METADATA_URI_MAX_BYTES) {
    throw new CheckoutError(`metadataUri must be at most ${METADATA_URI_MAX_BYTES} bytes`, 'METADATA_TOO_LONG')
  }
  const programAddress = address(chain.solana.programId)
  const merchant = address(params.merchant)
  const owner = createNoopSigner(merchant)
  const mint = address(params.mint ?? chain.solana.usdcMint)
  const rpc = getRpc(chain)
  const mintInfo = await rpc.getAccountInfo(mint, { encoding: 'base64' }).send()
  if (!mintInfo.value) throw new CheckoutError('Token mint not found', 'MINT_NOT_FOUND', 404)
  const tokenProgram = mintInfo.value.owner as Address
  const planId = params.planId ?? BigInt(Date.now())
  const [planPda] = await findPlanPda({ owner: merchant, planId }, { programAddress })

  const destination = address(params.destination ?? params.merchant)
  const ix = await getCreatePlanOverlayInstructionAsync({
    owner,
    // Merchant funds the plan rent (~0.0043 SOL): sponsored plan rent is not
    // refundable to a sponsor, so AutoPay only pays the transaction fee.
    payer: owner,
    planId,
    mint,
    amount: params.amount,
    periodHours: BigInt(params.periodHours),
    endTs: params.endTs ?? 0n,
    destinations: [destination],
    pullers: [relayer.address],
    metadataUri: params.metadataUri,
    tokenProgram,
    programAddress,
  })
  // Make sure the destination can receive from day one.
  const destAta = await ataOf(destination, mint, tokenProgram)
  const ataIx = getCreateAssociatedTokenIdempotentInstruction({ payer: relayer, ata: destAta, owner: destination, mint, tokenProgram })
  const built = await buildTransaction(chain, relayer, [ataIx, ix])
  return { ...built, planPda, planId: planId.toString() }
}

// ---------------------------------------------------------------------------
// Subscriber self-service (subscriber signs; relayer pays the fee)
// ---------------------------------------------------------------------------

export async function buildCancelTransaction(
  chain: SolanaChainConfig,
  relayer: KeyPairSigner,
  params: { subscriber: string; planPda: string }
): Promise<BuiltTransaction> {
  const programAddress = address(chain.solana.programId)
  const ix = await getCancelSubscriptionOverlayInstructionAsync({
    planPda: address(params.planPda),
    subscriber: createNoopSigner(address(params.subscriber)),
    programAddress,
  })
  return buildTransaction(chain, relayer, [ix], { computeUnitLimit: 100_000 })
}

export async function buildResumeTransaction(
  chain: SolanaChainConfig,
  relayer: KeyPairSigner,
  params: { subscriber: string; planPda: string; subscriptionPda: string; mint: string; expectedExpiresAtTs: bigint }
): Promise<BuiltTransaction> {
  const programAddress = address(chain.solana.programId)
  const ix = await getResumeSubscriptionOverlayInstructionAsync({
    planPda: address(params.planPda),
    subscriptionPda: address(params.subscriptionPda),
    subscriber: createNoopSigner(address(params.subscriber)),
    tokenMint: address(params.mint),
    expectedExpiresAtTs: params.expectedExpiresAtTs,
    programAddress,
  })
  return buildTransaction(chain, relayer, [ix], { computeUnitLimit: 100_000 })
}

/** Wallet-level kill switch: revoke the SPL delegate + close the authority. */
export async function buildRevokeAuthorityTransaction(
  chain: SolanaChainConfig,
  relayer: KeyPairSigner,
  params: { user: string; mint?: string }
): Promise<BuiltTransaction> {
  const rpc = getRpc(chain)
  const programAddress = address(chain.solana.programId)
  const user = address(params.user)
  const mint = address(params.mint ?? chain.solana.usdcMint)
  const mintInfo = await rpc.getAccountInfo(mint, { encoding: 'base64' }).send()
  const tokenProgram = (mintInfo.value?.owner ?? chain.solana.tokenProgram) as Address
  const [saPda] = await findSubscriptionAuthorityPda({ user, tokenMint: mint }, { programAddress })
  const sa = await fetchMaybeSubscriptionAuthority(rpc, saPda)
  if (!sa.exists) throw new CheckoutError('No AutoPay authorization exists for this wallet', 'NO_AUTHORITY', 404)
  const ix = await getRevokeSubscriptionAuthorityOverlayInstructionAsync({
    user: createNoopSigner(user),
    tokenMint: mint,
    tokenProgram,
    // Rent returns to whoever funded it (the relayer when sponsored).
    receiver: sa.data.payer !== user ? sa.data.payer : undefined,
    programAddress,
  })
  return buildTransaction(chain, relayer, [ix], { computeUnitLimit: 100_000 })
}

// Thin RPC + transaction plumbing on top of @solana/kit v7.

import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  partiallySignTransactionMessageWithSigners,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Base64EncodedWireTransaction,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
  type TransactionSigner,
} from '@solana/kit'
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from '@solana-program/compute-budget'
import type { SolanaChainConfig } from './config.js'
import { sleep } from '../utils/sleep.js'

export type SolanaRpc = Rpc<SolanaRpcApi>

const rpcCache = new Map<string, SolanaRpc>()

export function getRpc(chain: SolanaChainConfig): SolanaRpc {
  const url = chain.solana.rpcUrl
  let rpc = rpcCache.get(url)
  if (!rpc) {
    rpc = createSolanaRpc(url)
    rpcCache.set(url, rpc)
  }
  return rpc
}

export interface BuiltTransaction {
  /** Base64 wire transaction (may be partially signed). */
  transaction: Base64EncodedWireTransaction
  /** Base64 of the compiled message — used to whitelist relayer-built txs. */
  messageBase64: string
  /** Signature of the fee payer slot (the tx id once fully signed). */
  signature: string
  lastValidBlockHeight: bigint
}

/**
 * Compile instructions into a transaction, add a compute budget, and sign with
 * every real signer embedded in the instructions (noop signers stay empty for
 * the wallet to fill).
 */
export async function buildTransaction(
  chain: SolanaChainConfig,
  feePayer: TransactionSigner,
  instructions: Instruction[],
  opts: { computeUnitLimit?: number } = {}
): Promise<BuiltTransaction> {
  const rpc = getRpc(chain)
  const { value: latest } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()
  const budget: Instruction[] = [
    getSetComputeUnitLimitInstruction({ units: opts.computeUnitLimit ?? 400_000 }),
    getSetComputeUnitPriceInstruction({ microLamports: chain.solana.priorityFeeMicroLamports }),
  ]
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
    (m) => appendTransactionMessageInstructions([...budget, ...instructions], m)
  )
  const signed = await partiallySignTransactionMessageWithSigners(message)
  const wire = getBase64EncodedWireTransaction(signed)
  return {
    transaction: wire,
    messageBase64: Buffer.from(signed.messageBytes).toString('base64'),
    signature: getSignatureFromTransaction(signed as never),
    lastValidBlockHeight: latest.lastValidBlockHeight,
  }
}

/** Decode a base64 wire transaction into its message bytes (base64). */
export function messageOf(wireBase64: string): string {
  const bytes = getBase64Encoder().encode(wireBase64)
  const tx = getTransactionDecoder().decode(bytes)
  return Buffer.from(tx.messageBytes).toString('base64')
}

/** Signature in the fee-payer slot of a wire transaction. */
export function signatureOf(wireBase64: string): string {
  const bytes = getBase64Encoder().encode(wireBase64)
  const tx = getTransactionDecoder().decode(bytes)
  return getSignatureFromTransaction(tx as never)
}

/** True when every required signature slot is filled. */
export function isFullySigned(wireBase64: string): boolean {
  const bytes = getBase64Encoder().encode(wireBase64)
  const tx = getTransactionDecoder().decode(bytes)
  return Object.values(tx.signatures).every((s) => s !== null)
}

export interface SimulationResult {
  ok: boolean
  error?: string
  logs: string[]
  unitsConsumed?: bigint
}

export async function simulate(chain: SolanaChainConfig, wire: Base64EncodedWireTransaction): Promise<SimulationResult> {
  const rpc = getRpc(chain)
  const { value } = await rpc
    .simulateTransaction(wire, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed' })
    .send()
  const logs = (value.logs ?? []) as string[]
  if (value.err) {
    return { ok: false, error: describeError(value.err, logs), logs, unitsConsumed: value.unitsConsumed ?? undefined }
  }
  return { ok: true, logs, unitsConsumed: value.unitsConsumed ?? undefined }
}

/** Human-readable error from a simulation/transaction error + logs. */
export function describeError(err: unknown, logs: string[] = []): string {
  const programLog = [...logs].reverse().find((l) => /Error|failed|insufficient/i.test(l))
  const base = typeof err === 'string' ? err : JSON.stringify(err, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
  return programLog ? `${base} — ${programLog}` : base
}

/** Send a fully signed transaction and wait for `confirmed`. */
export async function sendAndConfirm(
  chain: SolanaChainConfig,
  wire: Base64EncodedWireTransaction,
  opts: { timeoutMs?: number; skipPreflight?: boolean } = {}
): Promise<{ signature: string; slot: bigint }> {
  const rpc = getRpc(chain)
  const signature = await rpc
    .sendTransaction(wire, { encoding: 'base64', skipPreflight: opts.skipPreflight ?? false, preflightCommitment: 'confirmed', maxRetries: 0n })
    .send()
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000)
  let resendAt = Date.now() + 2_000
  while (Date.now() < deadline) {
    const { value } = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: false }).send()
    const status = value[0]
    if (status) {
      if (status.err) {
        throw new SolanaTxError(`Transaction ${signature} failed: ${describeError(status.err)}`, signature)
      }
      if (status.confirmationStatus === 'confirmed' || status.confirmationStatus === 'finalized') {
        return { signature, slot: status.slot }
      }
    }
    // Rebroadcast periodically until confirmed (we disabled RPC-side retries).
    if (Date.now() >= resendAt) {
      await rpc.sendTransaction(wire, { encoding: 'base64', skipPreflight: true, maxRetries: 0n }).send().catch(() => {})
      resendAt = Date.now() + 2_000
    }
    await sleep(500)
  }
  throw new SolanaTxError(`Transaction ${signature} not confirmed within timeout`, signature, true)
}

export class SolanaTxError extends Error {
  constructor(message: string, readonly signature?: string, readonly timedOut = false) {
    super(message)
    this.name = 'SolanaTxError'
  }
}

/** Build, sign with embedded signers, send and confirm. */
export async function buildSendAndConfirm(
  chain: SolanaChainConfig,
  feePayer: TransactionSigner,
  instructions: Instruction[],
  opts: { computeUnitLimit?: number } = {}
): Promise<{ signature: string; slot: bigint }> {
  const built = await buildTransaction(chain, feePayer, instructions, opts)
  return sendAndConfirm(chain, built.transaction)
}

export { compileTransaction }

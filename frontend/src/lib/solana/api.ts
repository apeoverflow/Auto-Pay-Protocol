// Relayer client for AutoPay on Solana (see relayer/src/solana/api.ts).
const RELAYER_URL = (import.meta.env.VITE_RELAYER_URL || '').replace(/\/$/, '')

export class SolanaApiError extends Error {
  constructor(message: string, readonly code?: string, readonly status?: number) {
    super(message)
  }
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, base = RELAYER_URL): Promise<T> {
  if (!base) throw new SolanaApiError('No relayer URL configured (VITE_RELAYER_URL)')
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new SolanaApiError(json.error || `Request failed (${res.status})`, json.code, res.status)
  return json as T
}

export interface SolanaChainInfo {
  chainId: number
  name: string
  programId: string
  usdcMint: string
  explorer: string
  explorerSuffix: string
  publicRpcUrl: string | null
}

export interface SolanaConfig {
  enabled: boolean
  relayer: string | null
  chains: SolanaChainInfo[]
}

export interface SolanaPlanView {
  chainId: number
  planPda: string
  merchant: string
  mint: string
  amount: string
  periodHours: string
  intervalSeconds: number
  endTs: string
  status: 'active' | 'sunset'
  destination: string
  metadataUri: string
  planId: string | null
  planMerchant: string | null
  relayerIsPuller: boolean
  protocolFeeBps: number
}

export interface PreparedTx {
  chainId: number
  transaction: string
  lastValidBlockHeight: string
  [k: string]: unknown
}

export interface SubmitResult {
  signature: string
  policyId?: string
  txHash: string
  subscriptionPda?: string
  planPda?: string
  explorerUrl: string
}

export const solanaApi = {
  config: () => call<SolanaConfig>('GET', '/solana/config'),
  plan: (planPda: string, chainId: number) => call<SolanaPlanView>('GET', `/solana/plans/${planPda}?chainId=${chainId}`),
  prepareCheckout: (chainId: number, planPda: string, subscriber: string) =>
    call<PreparedTx & { subscriptionPda: string; initializesAuthority: boolean }>('POST', '/solana/checkout/prepare', { chainId, planPda, subscriber }),
  submit: (chainId: number, transaction: string) => call<SubmitResult>('POST', '/solana/submit', { chainId, transaction }),
  prepareCancel: (chainId: number, subscriptionPda: string) =>
    call<PreparedTx & { accessUntil: string }>('POST', '/solana/subscriptions/cancel/prepare', { chainId, subscriptionPda }),
  prepareResume: (chainId: number, subscriptionPda: string) =>
    call<PreparedTx>('POST', '/solana/subscriptions/resume/prepare', { chainId, subscriptionPda }),
  prepareRevokeAuthority: (chainId: number, user: string) =>
    call<PreparedTx>('POST', '/solana/authority/revoke/prepare', { chainId, user }),
  setCap: (chainId: number, subscriptionPda: string, spendingCap: string, issuedAt: string, signature: string) =>
    call<{ ok: boolean }>('POST', `/solana/subscriptions/${subscriptionPda}/cap`, { chainId, spendingCap, issuedAt, signature }),
  payerSubscriptions: (payer: string) => call<{ subscriptions: any[] }>('GET', `/solana/payers/${payer}/subscriptions`),
}

/** Must match relayer/src/solana/api.ts capMessage(). */
export function capMessage(subscriptionPda: string, cap: bigint, issuedAt: string): string {
  return `AutoPay: set lifetime spending cap\nSubscription: ${subscriptionPda}\nCap: ${cap.toString()}\nIssued At: ${issuedAt}`
}

/** `?chain=` values accepted on checkout links. */
export function solanaChainIdFromParam(chain: string | null): number | null {
  if (!chain) return null
  const c = chain.toLowerCase()
  if (c === 'solana' || c === 'solana-mainnet' || c === 'solana:mainnet') return 101
  if (c === 'solana-devnet' || c === 'solanadevnet' || c === 'solana:devnet') return 103
  return null
}

export function isSolanaCheckoutUrl(search: string): boolean {
  const p = new URLSearchParams(search)
  return solanaChainIdFromParam(p.get('chain')) !== null && !!p.get('plan')
}

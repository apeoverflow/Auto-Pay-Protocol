// The relayer's Solana signer. One key plays three roles:
//   1. puller   — listed in every AutoPay-served plan's `pullers`, signs charges
//   2. fee payer — pays transaction fees for sponsored checkout/charges
//   3. rent sponsor — funds SubscriptionAuthority / SubscriptionDelegation rent
// Keep it funded with SOL only; it never holds user tokens.

import { createKeyPairSignerFromBytes, getBase58Encoder, type KeyPairSigner } from '@solana/kit'

let cached: Promise<KeyPairSigner> | null = null

/**
 * Parse RELAYER_SOLANA_SECRET_KEY. Accepts either the 64-byte JSON array
 * written by `solana-keygen new` or the base58 string exported by wallets.
 */
export function parseSecretKey(raw: string): Uint8Array {
  const s = raw.trim()
  if (s.startsWith('[')) {
    const arr = JSON.parse(s) as number[]
    if (!Array.isArray(arr) || arr.length !== 64) throw new Error('RELAYER_SOLANA_SECRET_KEY JSON must be a 64-byte array')
    return Uint8Array.from(arr)
  }
  const bytes = new Uint8Array(getBase58Encoder().encode(s))
  if (bytes.length !== 64) throw new Error('RELAYER_SOLANA_SECRET_KEY base58 must decode to 64 bytes')
  return bytes
}

export function hasSolanaKey(): boolean {
  return !!process.env.RELAYER_SOLANA_SECRET_KEY?.trim()
}

export function getRelayerSolanaSigner(): Promise<KeyPairSigner> {
  if (!cached) {
    const raw = process.env.RELAYER_SOLANA_SECRET_KEY
    if (!raw) throw new Error('RELAYER_SOLANA_SECRET_KEY is required when a Solana chain is enabled')
    cached = createKeyPairSignerFromBytes(parseSecretKey(raw))
  }
  return cached
}

/** Test hook: reset the memoised signer. */
export function resetSolanaSignerCache(): void {
  cached = null
}

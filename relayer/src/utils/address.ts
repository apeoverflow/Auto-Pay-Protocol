// Address helpers shared by EVM and Solana code paths.
//
// EVM addresses are case-insensitive hex and are stored lowercase. Solana
// addresses are case-sensitive base58 and MUST be stored verbatim — lowercasing
// one produces a different (usually invalid) key.

const EVM_RE = /^0x[0-9a-fA-F]{40}$/
const SOLANA_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

export function isEvmAddress(value: string): boolean {
  return EVM_RE.test(value)
}

export function isSolanaAddress(value: string): boolean {
  return SOLANA_RE.test(value)
}

/** EVM or Solana address. */
export function isAnyAddress(value: string): boolean {
  return isEvmAddress(value) || isSolanaAddress(value)
}

/** Lowercase 0x addresses; leave everything else (base58) untouched. */
export function normalizeAddress(value: string): string {
  return value.startsWith('0x') || value.startsWith('0X') ? value.toLowerCase() : value
}

/** Regex source matching either address format (for route patterns). */
export const ANY_ADDRESS_PATTERN = '0x[a-fA-F0-9]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}'

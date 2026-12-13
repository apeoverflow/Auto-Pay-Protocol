// Minimal Wallet Standard client for Solana wallets (Phantom, Solflare,
// Backpack, Jupiter, ...). Implements the discovery handshake directly so the
// checkout needs no extra dependency and never touches wagmi/EVM state.
//
// Spec: https://github.com/wallet-standard/wallet-standard

export interface SolanaWalletAccount {
  address: string
  publicKey: Uint8Array
  chains: readonly string[]
  features: readonly string[]
}

export interface SolanaWallet {
  name: string
  icon: string
  chains: readonly string[]
  accounts: readonly SolanaWalletAccount[]
  features: Record<string, any>
}

type Listener = (wallets: SolanaWallet[]) => void

const registered = new Set<SolanaWallet>()
const listeners = new Set<Listener>()
let initialised = false

function notify() {
  const list = getSolanaWallets()
  listeners.forEach((l) => l(list))
}

function init() {
  if (initialised || typeof window === 'undefined') return
  initialised = true
  const api = {
    register(...wallets: SolanaWallet[]) {
      wallets.forEach((w) => registered.add(w))
      notify()
      return () => {
        wallets.forEach((w) => registered.delete(w))
        notify()
      }
    },
  }
  window.addEventListener('wallet-standard:register-wallet', ((event: CustomEvent) => {
    try {
      event.detail(api)
    } catch {
      /* ignore misbehaving wallet */
    }
  }) as EventListener)
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }))
}

/** Wallets that can connect and sign Solana transactions. */
export function getSolanaWallets(): SolanaWallet[] {
  init()
  return [...registered].filter(
    (w) =>
      w.features['standard:connect'] &&
      w.features['solana:signTransaction'] &&
      w.chains.some((c) => c.startsWith('solana:'))
  )
}

export function onSolanaWalletsChanged(listener: Listener): () => void {
  init()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export async function connectWallet(wallet: SolanaWallet): Promise<SolanaWalletAccount> {
  const { accounts } = await wallet.features['standard:connect'].connect()
  const account = (accounts?.[0] ?? wallet.accounts[0]) as SolanaWalletAccount | undefined
  if (!account) throw new Error('Wallet did not return an account')
  return account
}

export async function disconnectWallet(wallet: SolanaWallet): Promise<void> {
  await wallet.features['standard:disconnect']?.disconnect?.()
}

/** Wallet Standard chain id for a relayer chain id (101 mainnet, 103 devnet). */
export function walletChain(chainId: number): string {
  return chainId === 101 ? 'solana:mainnet' : 'solana:devnet'
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

/**
 * Ask the wallet to add its signature to a relayer-built, partially signed
 * transaction. Returns the signed wire transaction (base64).
 */
export async function signTransaction(
  wallet: SolanaWallet,
  account: SolanaWalletAccount,
  transactionBase64: string,
  chainId: number
): Promise<string> {
  const [result] = await wallet.features['solana:signTransaction'].signTransaction({
    account,
    transaction: base64ToBytes(transactionBase64),
    chain: walletChain(chainId),
  })
  return bytesToBase64(result.signedTransaction as Uint8Array)
}

/** ed25519 signature over a UTF-8 message (for off-chain authorisations). */
export async function signMessage(wallet: SolanaWallet, account: SolanaWalletAccount, message: string): Promise<Uint8Array> {
  const feature = wallet.features['solana:signMessage']
  if (!feature) throw new Error(`${wallet.name} does not support message signing`)
  const [result] = await feature.signMessage({ account, message: new TextEncoder().encode(message) })
  return result.signature as Uint8Array
}

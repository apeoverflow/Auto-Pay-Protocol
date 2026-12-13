// Solana cluster registry for the relayer.
//
// Solana settles through the audited Subscriptions program
// (De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44). AutoPay deploys no program of
// its own and takes no protocol fee on Solana.
//
// Chain ids follow the Solana cluster convention (101 = mainnet-beta,
// 103 = devnet) so they fit the existing INTEGER chain_id columns.

import type { ChainConfig } from '../types.js'

export const SUBSCRIPTIONS_PROGRAM_ID = 'De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44'
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'

export const SOLANA_MAINNET_CHAIN_ID = 101
export const SOLANA_DEVNET_CHAIN_ID = 103

// Circle USDC mints
const USDC_MAINNET = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const USDC_DEVNET = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU'

export interface SolanaClusterConfig {
  /** RPC endpoint (HTTP). Use a dedicated provider in production. */
  rpcUrl: string
  /** Settlement token mint (USDC by default). */
  usdcMint: string
  /** Token program owning the mint. */
  tokenProgram: string
  /** Subscriptions program id (override only for local testing). */
  programId: string
  /** Explorer base URL used in links. */
  explorer: string
  /** Cluster query suffix for explorer links (e.g. "?cluster=devnet"). */
  explorerSuffix: string
  /** Priority fee in micro-lamports per CU for relayer-sent transactions. */
  priorityFeeMicroLamports: bigint
  /** Max lamports the relayer will spend on rent sponsorship per UTC day. */
  dailySponsorCapLamports: bigint
}

export type SolanaChainConfig = ChainConfig & { kind: 'solana'; solana: SolanaClusterConfig }

function env(key: string, fallback: string): string {
  const v = process.env[key]
  return v && v.trim() ? v.trim() : fallback
}

function cluster(prefix: 'SOLANA' | 'SOLANA_DEVNET', defaults: { rpc: string; mint: string; suffix: string }): SolanaClusterConfig {
  return {
    rpcUrl: env(`${prefix}_RPC_URL`, defaults.rpc),
    usdcMint: env(`${prefix}_USDC_MINT`, defaults.mint),
    tokenProgram: env(`${prefix}_TOKEN_PROGRAM`, TOKEN_PROGRAM_ID),
    programId: env(`${prefix}_PROGRAM_ID`, SUBSCRIPTIONS_PROGRAM_ID),
    explorer: 'https://explorer.solana.com',
    explorerSuffix: env(`${prefix}_EXPLORER_SUFFIX`, defaults.suffix),
    priorityFeeMicroLamports: BigInt(env(`${prefix}_PRIORITY_FEE_MICROLAMPORTS`, '10000')),
    // 1 SOL/day default ≈ 280 new subscribers/day at ~0.0036 SOL each
    dailySponsorCapLamports: BigInt(env(`${prefix}_DAILY_SPONSOR_CAP_LAMPORTS`, '1000000000')),
  }
}

function solanaChain(key: 'solana' | 'solanaDevnet'): SolanaChainConfig {
  const isMainnet = key === 'solana'
  const solana = isMainnet
    ? cluster('SOLANA', { rpc: 'https://api.mainnet-beta.solana.com', mint: USDC_MAINNET, suffix: '' })
    : cluster('SOLANA_DEVNET', { rpc: 'https://api.devnet.solana.com', mint: USDC_DEVNET, suffix: '?cluster=devnet' })
  return {
    kind: 'solana',
    chainId: isMainnet ? SOLANA_MAINNET_CHAIN_ID : SOLANA_DEVNET_CHAIN_ID,
    name: isMainnet ? 'Solana' : 'Solana Devnet',
    rpcUrl: solana.rpcUrl,
    // The EVM-shaped fields below are unused for Solana; they carry the
    // program id / mint so generic logging stays meaningful.
    policyManagerAddress: solana.programId as `0x${string}`,
    usdcAddress: solana.usdcMint as `0x${string}`,
    startBlock: 0,
    pollIntervalMs: parseInt(env(isMainnet ? 'SOLANA_POLL_INTERVAL_MS' : 'SOLANA_DEVNET_POLL_INTERVAL_MS', '20000'), 10),
    batchSize: 100,
    confirmations: 0,
    // Solana is opt-in: enable with ENABLED_CHAINS=...,solana (or solanaDevnet)
    enabled: false,
    solana,
  }
}

/** Solana chains keyed like CHAIN_CONFIGS (use these keys in ENABLED_CHAINS). */
export const SOLANA_CHAIN_CONFIGS: Record<string, SolanaChainConfig> = {
  solana: solanaChain('solana'),
  solanaDevnet: solanaChain('solanaDevnet'),
}

export function isSolanaChain(c: ChainConfig | undefined | null): c is SolanaChainConfig {
  return !!c && (c as SolanaChainConfig).kind === 'solana'
}

export function isSolanaChainId(chainId: number): boolean {
  return chainId === SOLANA_MAINNET_CHAIN_ID || chainId === SOLANA_DEVNET_CHAIN_ID
}

export function getSolanaChainById(chainId: number): SolanaChainConfig | undefined {
  return Object.values(SOLANA_CHAIN_CONFIGS).find((c) => c.chainId === chainId)
}

export function explorerTxUrl(c: SolanaChainConfig, signature: string): string {
  return `${c.solana.explorer}/tx/${signature}${c.solana.explorerSuffix}`
}

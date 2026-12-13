import 'dotenv/config'
import type { RelayerConfig, ChainConfig, RetryConfig, RetryPreset } from './types.js'
import { CHAIN_CONFIGS, getEnabledChainConfigs, getChainConfigById } from './contracts.js'
import { normalizeAddress, isEvmAddress, isSolanaAddress } from './utils/address.js'
import { SOLANA_CHAIN_CONFIGS, getSolanaChainById, isSolanaChain } from './solana/config.js'
import { hasSolanaKey } from './solana/keys.js'

export type { RelayerConfig, ChainConfig, RetryConfig, RetryPreset }

// Retry presets
export const RETRY_PRESETS: Record<Exclude<RetryPreset, 'custom'>, Omit<RetryConfig, 'preset'>> = {
  aggressive: {
    maxRetries: 3,
    backoffMs: [30_000, 60_000, 120_000], // 30s, 1min, 2min
    maxConsecutiveFailures: 3,
  },
  standard: {
    maxRetries: 3,
    backoffMs: [60_000, 300_000, 900_000], // 1min, 5min, 15min
    maxConsecutiveFailures: 3,
  },
  conservative: {
    maxRetries: 5,
    backoffMs: [300_000, 900_000, 1_800_000, 3_600_000, 7_200_000], // 5min, 15min, 30min, 1hr, 2hr
    maxConsecutiveFailures: 5,
  },
}

function parseRetryConfig(): RetryConfig {
  const preset = (process.env.RETRY_PRESET || 'standard') as RetryPreset

  if (preset === 'custom') {
    // Custom config from env vars
    const maxRetries = parseInt(process.env.RETRY_MAX_RETRIES || '3', 10)
    const backoffStr = process.env.RETRY_BACKOFF_MS || '60000,300000,900000'
    const backoffMs = backoffStr.split(',').map((s) => parseInt(s.trim(), 10))
    const maxConsecutiveFailures = parseInt(process.env.RETRY_MAX_CONSECUTIVE_FAILURES || '3', 10)

    return {
      preset: 'custom',
      maxRetries,
      backoffMs,
      maxConsecutiveFailures,
    }
  }

  if (!(preset in RETRY_PRESETS)) {
    throw new Error(`Invalid RETRY_PRESET: ${preset}. Must be one of: aggressive, standard, conservative, custom`)
  }

  return {
    preset,
    ...RETRY_PRESETS[preset],
  }
}

function parseMerchantAddresses(): Set<string> | null {
  const raw = process.env.MERCHANT_ADDRESSES?.trim()
  if (!raw) return null

  // EVM addresses are lowercased; Solana (base58) addresses are case-sensitive.
  const addresses = raw
    .split(',')
    .map((addr) => normalizeAddress(addr.trim()))
    .filter((addr) => addr.length > 0)

  if (addresses.length === 0) return null

  for (const addr of addresses) {
    if (!isEvmAddress(addr) && !isSolanaAddress(addr)) {
      throw new Error(`Invalid merchant address in MERCHANT_ADDRESSES: ${addr}`)
    }
  }

  return new Set(addresses)
}

function getRequiredEnv(key: string): string {
  const value = process.env[key]
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`)
  }
  return value
}

function getOptionalEnv(key: string, defaultValue: string): string {
  return process.env[key] || defaultValue
}

export function loadConfig(): RelayerConfig {
  // Validate required env vars
  const databaseUrl = getRequiredEnv('DATABASE_URL')

  const enabled = enabledChainList()
  const needsEvm = enabled.some((c) => !isSolanaChain(c))
  const needsSolana = enabled.some((c) => isSolanaChain(c))

  // The EVM key is only required when an EVM chain is enabled.
  const privateKey = (process.env.RELAYER_PRIVATE_KEY || '') as `0x${string}`
  if (needsEvm && !privateKey) {
    throw new Error('Missing required environment variable: RELAYER_PRIVATE_KEY')
  }
  if (privateKey && !privateKey.startsWith('0x')) {
    throw new Error('RELAYER_PRIVATE_KEY must start with 0x')
  }
  if (needsSolana && !hasSolanaKey()) {
    throw new Error('A Solana chain is enabled but RELAYER_SOLANA_SECRET_KEY is not set')
  }

  return {
    chains: { ...CHAIN_CONFIGS, ...SOLANA_CHAIN_CONFIGS },
    privateKey,
    databaseUrl,
    indexer: {
      pollIntervalMs: 15000, // 15 seconds
      batchSize: 9000,
      confirmations: 2,
    },
    executor: {
      runIntervalMs: parseInt(getOptionalEnv('EXECUTOR_RUN_INTERVAL_MS', '60000'), 10), // 1 minute
      batchSize: 10,
    },
    retry: parseRetryConfig(),
    merchantAddresses: parseMerchantAddresses(),
    webhooks: {
      timeoutMs: 10000, // 10 seconds
      maxRetries: 3,
    },
    emailSender: parseEmailSenderConfig(),
    approvalMonitor: parseApprovalMonitorConfig(),
    publicBaseUrl: getOptionalEnv('PUBLIC_BASE_URL', 'https://relayer.autopayprotocol.com').replace(/\/$/, ''),
    frontendUrl: getOptionalEnv('FRONTEND_URL', 'https://autopayprotocol.com').replace(/\/$/, ''),
    port: parseInt(getOptionalEnv('PORT', '3001'), 10),
    logLevel: getOptionalEnv('LOG_LEVEL', 'info'),
  }
}

/**
 * Email sender / low-approval-notification config. All env vars optional
 * with production-safe defaults.
 *
 *   EMAIL_SENDER_ENABLED         'true' | 'false'  (default true — actual send
 *                                still gated by RESEND_API_KEY presence)
 *   EMAIL_SENDER_INTERVAL_MS     poll interval             (default 30_000)
 *   EMAIL_SENDER_BATCH_SIZE      rows claimed per tick     (default 20)
 *   EMAIL_SENDER_LEASE_SECONDS   claim lease duration      (default 60)
 *   EMAIL_SENDER_BACKOFF_MIN     comma-separated minutes   (default 1,5,15)
 *   EMAIL_SENDER_MAX_ATTEMPTS    give up after N attempts  (default 3)
 */
function parseEmailSenderConfig(): RelayerConfig['emailSender'] {
  const enabled = (process.env.EMAIL_SENDER_ENABLED ?? 'true').toLowerCase() !== 'false'
  const runIntervalMs = parseInt(process.env.EMAIL_SENDER_INTERVAL_MS ?? '30000', 10)
  const batchSize = parseInt(process.env.EMAIL_SENDER_BATCH_SIZE ?? '20', 10)
  const leaseSeconds = parseInt(process.env.EMAIL_SENDER_LEASE_SECONDS ?? '60', 10)
  const backoffMinutes = (process.env.EMAIL_SENDER_BACKOFF_MIN ?? '1,5,15')
    .split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0)
  const maxAttempts = parseInt(process.env.EMAIL_SENDER_MAX_ATTEMPTS ?? '3', 10)

  if (backoffMinutes.length === 0) {
    throw new Error('EMAIL_SENDER_BACKOFF_MIN must contain at least one positive number')
  }
  return { enabled, runIntervalMs, batchSize, leaseSeconds, backoffMinutes, maxAttempts }
}

/**
 * Approval-monitor config. Feature-flagged; requires RESEND_API_KEY
 * anyway because the sender it feeds is itself gated on Resend.
 *
 *   APPROVAL_MONITOR_ENABLED       'true' | 'false'  (default true)
 *   APPROVAL_MONITOR_INTERVAL_MS   poll interval          (default 3_600_000 / 1h)
 *   APPROVAL_MONITOR_BATCH_SIZE    payers per tick        (default 500)
 *   APPROVAL_MONITOR_THRESHOLD_BPS trip threshold in bps  (default 1000 / 10%)
 *   APPROVAL_MONITOR_BACKOFF_DAYS  comma-separated days   (default "0,3,5,15,30,30")
 *                                  supports fractional days for testing
 *                                  (e.g. "0,0.002,0.005" for minute-scale)
 */
function parseApprovalMonitorConfig(): RelayerConfig['approvalMonitor'] {
  const enabled = (process.env.APPROVAL_MONITOR_ENABLED ?? 'true').toLowerCase() !== 'false'
  const runIntervalMs = parseInt(process.env.APPROVAL_MONITOR_INTERVAL_MS ?? '3600000', 10)
  const batchSize = parseInt(process.env.APPROVAL_MONITOR_BATCH_SIZE ?? '500', 10)
  const thresholdBps = parseInt(process.env.APPROVAL_MONITOR_THRESHOLD_BPS ?? '1000', 10)
  const backoffDays = (process.env.APPROVAL_MONITOR_BACKOFF_DAYS ?? '0,3,5,15,30,30')
    .split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0)

  if (backoffDays.length === 0) {
    throw new Error('APPROVAL_MONITOR_BACKOFF_DAYS must contain at least one non-negative number')
  }
  if (thresholdBps < 0 || thresholdBps > 10000) {
    throw new Error('APPROVAL_MONITOR_THRESHOLD_BPS must be between 0 and 10000')
  }
  return { enabled, runIntervalMs, batchSize, thresholdBps, backoffDays }
}

/**
 * EVM chains follow the existing rules (ENABLED_CHAINS override, else the
 * `enabled` flag). Solana chains are opt-in only: list `solana` and/or
 * `solanaDevnet` in ENABLED_CHAINS, e.g. ENABLED_CHAINS=base,flowEvm,solana.
 */
function enabledChainList(): ChainConfig[] {
  const override = process.env.ENABLED_CHAINS?.split(',').map((s) => s.trim()).filter(Boolean) ?? []
  const solana = Object.entries(SOLANA_CHAIN_CONFIGS)
    .filter(([key]) => override.includes(key))
    .map(([, c]) => ({ ...c, enabled: true }))
  // With ENABLED_CHAINS=solana alone, the relayer runs Solana only.
  const evm = getEnabledChainConfigs()
  return [...evm, ...solana]
}

export function getEnabledChains(_config: RelayerConfig): ChainConfig[] {
  return enabledChainList()
}

export function getChainConfig(
  _config: RelayerConfig,
  chainId: number
): ChainConfig | undefined {
  return getChainConfigById(chainId) ?? getSolanaChainById(chainId)
}

export function isMerchantAllowed(merchant: string, config: RelayerConfig): boolean {
  if (!config.merchantAddresses) return true
  return config.merchantAddresses.has(normalizeAddress(merchant))
}

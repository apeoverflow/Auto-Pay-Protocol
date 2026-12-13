# Relayer Configuration Reference

## Overview

The AutoPay relayer is configured entirely through environment variables. This reference covers every configuration option, retry presets, merchant filtering, and the TypeScript interfaces that define the config shape.

---

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `DATABASE_URL` | Yes | - | PostgreSQL connection string |
| `RELAYER_PRIVATE_KEY` | Yes | - | Wallet private key (must start with `0x`) |
| `BASE_RPC` | No | `https://mainnet.base.org` | Base Mainnet RPC URL |
| `ARBITRUM_RPC` | No | `https://arb1.arbitrum.io/rpc` | Arbitrum One RPC URL |
| `FLOW_EVM_RPC` | No | `https://mainnet.evm.nodes.onflow.org` | Flow EVM Mainnet RPC URL |
| `POLKADOT_HUB_RPC` | No | `https://eth-rpc.polkadot.io/` | Polkadot Hub RPC URL |
| `TEMPO_RPC` | No | `https://rpc.tempo.xyz` | Tempo Mainnet RPC URL |
| `BASE_SEPOLIA_RPC` | No | `https://sepolia.base.org` | Base Sepolia (testnet) RPC URL |
| `ENABLED_CHAINS` | No | *(all enabled in chains.json)* | Override enabled chains (e.g., `base,arbitrum,flowEvm,polkadotHub,tempo`) |
| `RELAYER_SOLANA_SECRET_KEY` | If Solana enabled | - | Relayer Solana keypair (JSON byte array or base58). Add `solana`/`solanaDevnet` to `ENABLED_CHAINS` to enable Solana. All `SOLANA_*` options: [Solana setup guide](./solana-setup.md#3-railway-configuration-relayer) |
| `PORT` | No | `3001` | API server port |
| `LOG_LEVEL` | No | `info` | Log level: `debug`, `info`, `warn`, `error` |
| `RETRY_PRESET` | No | `standard` | Retry preset: `aggressive`, `standard`, `conservative`, `custom` |
| `RETRY_MAX_RETRIES` | No | `3` | Custom: max retries per charge period |
| `RETRY_BACKOFF_MS` | No | `60000,300000,900000` | Custom: comma-separated backoff delays (ms) |
| `RETRY_MAX_CONSECUTIVE_FAILURES` | No | `3` | Custom: consecutive soft-fails before on-chain cancel |
| `MERCHANT_ADDRESSES` | No | - | Comma-separated merchant addresses to filter by |
| `SUPABASE_URL` | No | - | Supabase project URL (required for logo uploads) |
| `SUPABASE_SERVICE_ROLE_KEY` | No | - | Supabase service role key (required for logo uploads) |
| `PINATA_JWT` | No | - | Pinata API JWT for IPFS pinning. DB stays authoritative; missing uploads are backfilled by the background retry worker. |
| `IPFS_GATEWAY` | No | `https://gateway.pinata.cloud` | IPFS gateway for resolving CIDs |
| `IPFS_RETRY_ENABLED` | No | `true` | Enable/disable the background IPFS retry worker |
| `IPFS_RETRY_INTERVAL_MS` | No | `300000` | How often the retry worker scans for un-pinned metadata (ms) |
| `IPFS_MAX_UPLOAD_ATTEMPTS` | No | `8` | Stops auto-retrying a plan after this many failures |
| `STATS_API_KEY` | No | - | Global API key for stats/subscriber endpoints (alternative to signature auth) |
| `AUTH_ENABLED` | No | `false` | Enable EIP-191 signature auth for plan management |

---

## Annotated .env.example

```bash
# Database (any Postgres - Supabase, Neon, Docker, local)
DATABASE_URL=postgres://autopay:password@localhost:5432/autopay

# Relayer wallet private key (must have native tokens for gas)
RELAYER_PRIVATE_KEY=0x...

# RPC URLs (all enabled consolidation chains fall back to public RPCs in chains.json)
BASE_RPC=https://mainnet.base.org
ARBITRUM_RPC=https://arb1.arbitrum.io/rpc
FLOW_EVM_RPC=https://mainnet.evm.nodes.onflow.org
POLKADOT_HUB_RPC=https://eth-rpc.polkadot.io/
TEMPO_RPC=https://rpc.tempo.xyz
# BASE_SEPOLIA_RPC=https://sepolia.base.org

# Optional: Override which chains to process (default: all enabled in chains.json)
# ENABLED_CHAINS=base,arbitrum,flowEvm,polkadotHub,tempo

# Optional: Health server port
PORT=3001

# Optional: Log level (debug, info, warn, error)
LOG_LEVEL=info

# Optional: Retry configuration
# Presets: aggressive (30s,1m,2m), standard (1m,5m,15m), conservative (5m,15m,30m,1h,2h), custom
RETRY_PRESET=standard

# Custom retry settings (only used when RETRY_PRESET=custom)
# RETRY_MAX_RETRIES=3
# RETRY_BACKOFF_MS=60000,300000,900000
# RETRY_MAX_CONSECUTIVE_FAILURES=3

# Optional: Only process policies for specific merchants (comma-separated)
# When unset/empty, all merchants are processed (default)
# MERCHANT_ADDRESSES=0xabc...,0xdef...

# Optional: Logo storage (S3-compatible, e.g. Supabase Storage)
# Required for logo uploads. Without these, the relayer starts but logos are disabled.
# SUPABASE_URL=https://your-project.supabase.co
# SUPABASE_SERVICE_ROLE_KEY=sb_secret_...

# Optional: Pinata for IPFS pinning of plan metadata & reports.
# DB is authoritative; uploads are non-blocking. A background retry worker
# (relayer/src/lib/ipfs-retry.ts) backfills CIDs once Pinata is reachable.
# PINATA_JWT=...
# IPFS_GATEWAY=https://gateway.pinata.cloud
# IPFS_RETRY_ENABLED=true
# IPFS_RETRY_INTERVAL_MS=300000
# IPFS_MAX_UPLOAD_ATTEMPTS=8

# Optional: Enable EIP-191 signature auth for plan management
# AUTH_ENABLED=true
```

---

## Chain Configuration

A **consolidation chain** is any EVM chain where a PolicyManager contract is deployed and subscriptions settle. The relayer supports multiple consolidation chains simultaneously, each with its own config entry in `CHAIN_CONFIGS`.

Currently live: **Base Mainnet** (primary), **Arbitrum One**, **Flow EVM Mainnet**, **Polkadot Hub**, and **Tempo Mainnet**. **Base Sepolia** is used for staging. Use the `ENABLED_CHAINS` env var to override which chains are processed (e.g., `ENABLED_CHAINS=baseSepolia` for staging, or `ENABLED_CHAINS=base,arbitrum` to run only two mainnets).

### Base Mainnet

| Property | Value |
|----------|-------|
| Chain ID | `8453` |
| RPC URL | `https://mainnet.base.org` |
| PolicyManager | `0x037A24595E96B10d9FB2c7c2668FE5e7F354c86a` |
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Start Block | `42554078` |
| Poll Interval | 2 seconds |
| Batch Size | 10 blocks |
| Confirmations | 5 blocks |

> **Note:** Base public RPC (`mainnet.base.org`) can be unreliable. Use Alchemy free tier for production. Note: it limits `eth_getLogs` to 10 blocks per request, which is why `batchSize` is set to 10.

### Arbitrum One

| Property | Value |
|----------|-------|
| Chain ID | `42161` |
| RPC URL | `https://arb1.arbitrum.io/rpc` |
| PolicyManager | `0xCE3550099De882607B50d6F57d4ECd3985dcd521` |
| USDC | `0xaf88d065e77c8cC2239327C5EDb3A432268e5831` |
| Native gas token | ETH |
| LiFi funding | Supported |

### Flow EVM Mainnet

| Property | Value |
|----------|-------|
| Chain ID | `747` |
| RPC URL | `https://mainnet.evm.nodes.onflow.org` |
| PolicyManager | `0x5EDAF928C94A249C5Ce1eaBaD0fE799CD294f345` |
| USDC | `0xF1815bd50389c46847f0Bda824eC8da914045D14` |
| Start Block | `56881090` |
| Poll Interval | 15 seconds |
| Batch Size | 9,000 blocks |
| Confirmations | 2 blocks |
| Native gas token | FLOW |
| LiFi funding | Supported |

### Polkadot Hub

| Property | Value |
|----------|-------|
| Chain ID | `420420419` |
| RPC URL | `https://eth-rpc.polkadot.io/` |
| PolicyManager | `0x5EDAF928C94A249C5Ce1eaBaD0fE799CD294f345` |
| USDC | `0x0000053900000000000000000000000001200000` |
| Poll Interval | 6 seconds |
| Batch Size | 1,000 blocks |
| Confirmations | 2 blocks |
| Native gas token | DOT |
| LiFi funding | Not supported (fund natively) |

### Tempo Mainnet

| Property | Value |
|----------|-------|
| Chain ID | `4217` |
| RPC URL | `https://rpc.tempo.xyz` |
| PolicyManager | `0x5EDAF928C94A249C5Ce1eaBaD0fE799CD294f345` |
| USDC.e | `0x20c000000000000000000000b9537d11c60e8b50` |
| Poll Interval | 2 seconds |
| Batch Size | 10,000 blocks |
| Confirmations | 1 block |
| Native gas token | USD (6 decimals) |
| Cross-chain funding | Stargate (LayerZero) — LiFi not yet supported |

### Base Sepolia (staging)

| Property | Value |
|----------|-------|
| Chain ID | `84532` |
| RPC URL | `https://sepolia.base.org` |
| PolicyManager | `0x5EDAF928C94A249C5Ce1eaBaD0fE799CD294f345` |
| USDC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` |
| Start Block | `38095092` |
| Batch Size | 10,000 blocks |
| Confirmations | 2 blocks |

> Base Sepolia is disabled by default. Enable it for staging with `ENABLED_CHAINS=baseSepolia`.

---

## Database Configuration

The relayer accepts a standard PostgreSQL connection string via `DATABASE_URL`. It works with any Postgres provider.

| Provider | Example Connection String |
|----------|--------------------------|
| Docker (local) | `postgres://autopay:password@localhost:5432/autopay` |
| Supabase | `postgresql://postgres.[ref]:[password]@aws-0-[region].pooler.supabase.com:6543/postgres` |
| Neon | `postgres://user:pass@ep-cool-rain.neon.tech/neondb` |
| Railway | Auto-injected as `DATABASE_URL` |

> **Note:** When using Supabase, use the **Transaction pooler** connection string (port `6543`) for best performance.

---

## Retry Configuration

The relayer supports configurable retry behavior for failed charges. Retry logic has two layers:

1. **Hard failures** (RPC errors, timeouts): retried within a single charge period using the backoff sequence.
2. **Soft failures** (insufficient balance/allowance): tracked on-chain via `consecutiveFailures`. After reaching the threshold, the relayer calls `cancelFailedPolicy()` on-chain.

### Presets

| Preset | Max Retries | Backoff Sequence | Cancel After |
|--------|-------------|------------------|--------------|
| `aggressive` | 3 | 30s, 1min, 2min | 3 consecutive failures |
| `standard` | 3 | 1min, 5min, 15min | 3 consecutive failures |
| `conservative` | 5 | 5min, 15min, 30min, 1hr, 2hr | 5 consecutive failures |
| `custom` | user-defined | user-defined | user-defined |

### Using a Preset

```bash
RETRY_PRESET=aggressive
```

### Custom Configuration

Set `RETRY_PRESET=custom` and define each value:

```bash
RETRY_PRESET=custom
RETRY_MAX_RETRIES=5
RETRY_BACKOFF_MS=10000,30000,60000,120000,300000
RETRY_MAX_CONSECUTIVE_FAILURES=4
```

### View Current Configuration

```bash
npm run cli -- config:retry
```

Output:

```
=== Retry Configuration ===

Current: standard (3 retries: 1min -> 5min -> 15min, cancel after 3 failures)

Available presets:
  aggressive: 3 retries (30s -> 1min -> 2min), cancel after 3 failures
  standard: 3 retries (1min -> 5min -> 15min), cancel after 3 failures
  conservative: 5 retries (5min -> 15min -> 30min -> 1hr -> 2hr), cancel after 5 failures
```

---

## Merchant Filtering

The `MERCHANT_ADDRESSES` environment variable restricts the relayer to only process policies for specified merchants. When unset or empty, all merchants are processed.

### Configuration

```bash
# Only process policies for these merchants
MERCHANT_ADDRESSES=0x742d35cc6634c0532925a3b844bc9e7595f2db4e,0x8ba1f109551bd432803012645ac136ddd64dba72
```

### How It Works

The filter is applied at two levels:

1. **Indexer**: Events for non-matching merchants are skipped during indexing. `PolicyCreated`, `PolicyRevoked`, `ChargeSucceeded`, and `PolicyCancelledByFailure` events are filtered by merchant address. `ChargeFailed` events (which lack a merchant field) are always processed.
2. **Executor**: The SQL query for due charges includes a `WHERE merchant IN (...)` clause.

### When to Use

| Scenario | Setting |
|----------|---------|
| Shared/demo relayer (process all merchants) | Leave unset (default) |
| Dedicated merchant relayer (self-hosted) | Set to merchant's address |
| Multi-merchant relayer (subset) | Comma-separated list |

### Startup Logging

```
# Filter active
INFO (relayer): Merchant filter ACTIVE - only processing listed merchants {"merchants":["0x742d..."],"count":1}

# No filter
INFO (relayer): Merchant filter INACTIVE - processing all merchants
```

### Validation

Invalid addresses cause an immediate startup error:

```
Error: Invalid merchant address in MERCHANT_ADDRESSES: not-an-address
```

---

## Indexer Settings

These are hardcoded defaults in the relayer config (not configurable via env vars):

| Setting | Value | Description |
|---------|-------|-------------|
| `pollIntervalMs` | `15000` | How often to poll for new events (15s) |
| `batchSize` | `9000` | Max blocks per `eth_getLogs` request |
| `confirmations` | `2` | Blocks to wait before considering events final |

---

## Executor Settings

| Setting | Value | Description |
|---------|-------|-------------|
| `runIntervalMs` | `60000` | How often the executor checks for due charges (1 min) |
| `batchSize` | `10` | Max policies to charge per executor run |

---

## Webhook Settings

| Setting | Value | Description |
|---------|-------|-------------|
| `timeoutMs` | `10000` | HTTP timeout for webhook delivery (10s) |
| `maxRetries` | `3` | Max delivery attempts per webhook |

---

## TypeScript Interfaces

These types define the config shape used throughout the relayer codebase.

```typescript
interface RelayerConfig {
  chains: Record<string, ChainConfig>
  privateKey: `0x${string}`
  databaseUrl: string
  indexer: {
    pollIntervalMs: number
    batchSize: number
    confirmations: number
  }
  executor: {
    runIntervalMs: number
    batchSize: number
  }
  retry: RetryConfig
  webhooks: {
    timeoutMs: number
    maxRetries: number
  }
  merchantAddresses: Set<string> | null // null = process all merchants
  port: number
  logLevel: string
}

interface ChainConfig {
  chainId: number
  name: string
  rpcUrl: string
  policyManagerAddress: `0x${string}`
  startBlock: number
  pollIntervalMs: number
  batchSize: number
  confirmations: number
  enabled: boolean
  minGasFees?: {
    maxPriorityFeePerGas: bigint
    maxFeePerGas: bigint
  }
}

type RetryPreset = 'aggressive' | 'standard' | 'conservative' | 'custom'

interface RetryConfig {
  preset: RetryPreset
  maxRetries: number
  backoffMs: number[]
  maxConsecutiveFailures: number
}
```

---

## Related Documentation

- [Running the Relayer Locally](./relayer-local-setup.md) - Development setup
- [Deploying the Relayer](./relayer-deployment.md) - Production deployment
- [Relayer Operations](./relayer-operations.md) - CLI commands, webhooks, metadata

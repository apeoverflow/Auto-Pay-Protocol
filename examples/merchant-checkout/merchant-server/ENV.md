# Merchant Server (Example) — Environment Variables

## Required

| Variable | Description | Example |
|----------|-------------|---------|
| `MERCHANT_ADDRESS` | Your wallet address (receives payments) | `0x2B8b...` |
| `SUPABASE_KEY` | Supabase service role key (for subscriber database) | `eyJ...` |

## Optional

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | HTTP server port | `3002` |
| `CHAIN` | Chain preset: `base`, `flowEvm`, or `baseSepolia`. Sets RPC_URL, POLICY_MANAGER, and checkout domain automatically. | `base` |
| `RELAYER_URL` | Relayer API URL (for plan metadata) | `http://localhost:3001` |
| `WEBHOOK_SECRET` | Shared secret for verifying relayer webhooks | `test-secret-123` |
| `RPC_URL` | RPC URL for on-chain verification (overrides `CHAIN` preset) | Derived from `CHAIN` |
| `POLICY_MANAGER` | PolicyManager contract address (overrides `CHAIN` preset) | Derived from `CHAIN` |
| `SUPABASE_URL` | Supabase project URL | `https://your-project.supabase.co` |
| `SUPABASE_ANON_KEY` | Supabase anon key (for frontend auth) | `eyJ...` |

## Environments

### Local Development (Base Sepolia testnet)

```env
MERCHANT_ADDRESS=0x...
CHAIN=baseSepolia
RELAYER_URL=http://localhost:3001
WEBHOOK_SECRET=test-secret-123
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=eyJ...
PORT=3002
```

### Production (Base mainnet)

```env
MERCHANT_ADDRESS=0x...
CHAIN=base
RELAYER_URL=https://relayer.autopayprotocol.com
WEBHOOK_SECRET=<strong-random-secret>
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=eyJ...
PORT=3002
```

### Production (Flow EVM)

```env
MERCHANT_ADDRESS=0x...
CHAIN=flowEvm
RELAYER_URL=https://relayer.autopayprotocol.com
WEBHOOK_SECRET=<strong-random-secret>
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=eyJ...
PORT=3002
```

### Solana (mainnet or devnet)

Set `CHAIN=solana` (mainnet) or `CHAIN=solanaDevnet`. The merchant address is
your base58 Solana wallet; plans are on-chain Plan accounts of the official
Solana Subscriptions program, published once with the relayer's
`scripts/solana-create-plan.ts` (see `documentation/solana-setup.md`).
There is no protocol fee and subscribers pay no network fees.

```env
CHAIN=solana
MERCHANT_ADDRESS=<your base58 wallet>
RELAYER_URL=https://relayer.autopayprotocol.com
CHECKOUT_URL=https://autopayprotocol.com/checkout
RPC_URL=https://<your-solana-rpc-provider>     # used to verify checkout transactions
WEBHOOK_SECRET=<strong-random-secret>
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=eyJ...
# Optional: only show these plans (on-chain plan PDAs or metadata plan ids)
SOLANA_PLAN_PDAS=
PLAN_IDS=
```

| Variable | Description | Default |
|----------|-------------|---------|
| `SOLANA_PLAN_PDAS` | Comma-separated plan PDAs to list (default: all active plans for the merchant on the relayer) | — |
| `EXPLORER_SUFFIX` | Explorer query suffix (e.g. `?cluster=devnet`) | From preset |

Solana differences the demo handles:
- `policy_id` in the success redirect is the subscription account address, `tx_hash` is the transaction signature.
- `policy.revoked` carries `endTime`: a cancelled subscriber keeps access until the end of the paid period.
- `policy.resumed` is sent if the subscriber undoes a cancellation before the period ends.
- Shortest billing period is 1 hour (the program's minimum), so the 60-second demo plans are EVM-only.

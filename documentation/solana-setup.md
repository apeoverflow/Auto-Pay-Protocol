# AutoPay on Solana: Mainnet Setup Guide

AutoPay on Solana runs on the official, audited **Solana Subscriptions program**
(`De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44`). There is no custom AutoPay
program, and **no protocol fee**: the full plan price goes to the merchant.

The AutoPay relayer fills three roles:

- **Puller.** It is listed on each plan and collects recurring payments.
- **Fee payer.** Subscribers and merchants need no SOL for network fees.
- **Rent sponsor.** It funds each new subscriber's on-chain accounts (about 0.0036 SOL per first-time subscriber).

This guide takes you from a merged PR to live mainnet subscriptions. Work through it in order.

| # | Step | Who | Time |
|---|------|-----|------|
| 1 | Create and fund the relayer's Solana key | Operator | 10 min |
| 2 | Get a Solana RPC provider | Operator | 10 min |
| 3 | Configure Railway (relayer) | Operator | 10 min |
| 4 | Deploy and run the migration | Operator | 5 min |
| 5 | Configure the frontend (checkout) | Operator | 5 min |
| 6 | Dry run on devnet | Operator | 20 min |
| 7 | Publish a merchant plan on mainnet | Merchant | 5 min |
| 8 | Merchant demo / integration on Solana | Merchant | 15 min |
| 9 | Go-live checklist and monitoring | Operator | – |

---

## 1. Relayer Solana key

Use a **dedicated** keypair. It must never hold user funds; it only holds SOL for fees and rent.

```bash
# Install the Solana CLI (https://docs.anza.xyz/cli/install), then:
solana-keygen new --no-bip39-passphrase -o relayer-solana.json
solana-keygen pubkey relayer-solana.json      # this is the relayer's puller address
```

**Funding:**

| Item | Cost |
|------|------|
| Per new subscriber (subscription authority + subscription rent, first checkout) | ≈ 0.0036 SOL |
| Per additional subscription for an existing subscriber | ≈ 0.0020 SOL |
| Per transaction (base fee + default priority fee 10,000 µlamports × ≤400k CU) | ≈ 0.000009 SOL |

**Starting balance:** 2–5 SOL covers several hundred new subscribers. Rent is refunded to the relayer when an authority it funded is closed.

**Daily budget:** sponsorship is capped per UTC day at `SOLANA_DAILY_SPONSOR_CAP_LAMPORTS`, default `1000000000` (1 SOL, about 280 new subscribers/day). When the cap is hit, checkout returns `503 SPONSOR_CAP` until the next UTC day.

Fund it:

```bash
solana transfer --url mainnet-beta <RELAYER_PUBKEY> 3 --allow-unfunded-recipient
```

> Secret format: `RELAYER_SOLANA_SECRET_KEY` accepts either the JSON byte
> array in `relayer-solana.json` or a base58 secret key. Store it only in Railway
> variables, never in git.

## 2. RPC provider

The public `api.mainnet-beta.solana.com` endpoint rate-limits and blocks
`getProgramAccounts`, which the relayer uses for indexing. **Use a dedicated provider**
(Helius, Triton, QuickNode, Alchemy, …), on a plan that allows `getProgramAccounts`.

You need **two** URLs:

- `SOLANA_RPC_URL`: the keyed, private URL for the relayer. It is never sent to browsers.
- `SOLANA_PUBLIC_RPC_URL`: optional. A domain-restricted or public URL that is safe to expose. The relayer advertises it in `GET /solana/config`. The checkout itself doesn't need it, because wallets use their own RPC.

## 3. Railway configuration (relayer)

The relayer service deploys from GitHub. In the relayer service, open
**Variables** and add:

| Variable | Value | Notes |
|----------|-------|-------|
| `ENABLED_CHAINS` | e.g. `base,flowEvm,solana` | **Required.** Solana is opt-in. List your current EVM chains *and* `solana`. If `ENABLED_CHAINS` is unset today, list the EVM chains you run explicitly; with only `solana` listed, the relayer runs Solana only. |
| `RELAYER_SOLANA_SECRET_KEY` | contents of `relayer-solana.json` | Required when a Solana chain is enabled. |
| `SOLANA_RPC_URL` | your provider's mainnet URL | Required in practice. |
| `SOLANA_PUBLIC_RPC_URL` | public URL | Optional. |
| `SOLANA_PRIORITY_FEE_MICROLAMPORTS` | `10000` | Raise during congestion. |
| `SOLANA_DAILY_SPONSOR_CAP_LAMPORTS` | `1000000000` | Daily rent sponsorship budget. |
| `SOLANA_MIN_CHARGE_AMOUNT` | `1000000` | Smallest plan price (base units; 1 USDC) the relayer will publish or sponsor. |
| `SOLANA_POLL_INTERVAL_MS` | `20000` | Reconciler poll interval. |
| `SOLANA_DISCOVER_PLANS` | `false` | Set `true` to scan for plans created outside AutoPay that list the relayer as puller (expensive on mainnet). |

Optional overrides, only if you know you need them:

- `SOLANA_USDC_MINT` (default: mainnet USDC `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`)
- `SOLANA_TOKEN_PROGRAM`
- `SOLANA_PROGRAM_ID`
- `SOLANA_EXPLORER_SUFFIX`

Devnet uses the same names with a `SOLANA_DEVNET_` prefix (for example `SOLANA_DEVNET_RPC_URL`), and is enabled with `ENABLED_CHAINS=...,solanaDevnet`.

**Leave these unchanged:**

- `RELAYER_PRIVATE_KEY` is still required while any EVM chain is enabled.
- `MERCHANT_ADDRESSES`, if set, now accepts base58 Solana addresses alongside `0x…` ones. Add your Solana merchants to it, or they will be rejected.

**Replicas:** one replica is recommended. More replicas work, with two caveats:

- `/solana/submit` verifies the relayer's own signature, so it works on any replica.
- The daily sponsorship budget is tracked per replica, so the effective cap is the per-replica cap multiplied by the number of replicas.

## 4. Deploy and migrate

Merge the PR into the branch Railway deploys from. On start, the relayer runs
migrations automatically, including `030_solana.sql`:

- a new `solana_plans` table
- nullable Solana columns on `policies`

The migration is additive and safe for existing EVM data. Then check the deploy:

```bash
curl https://<relayer>/solana/config
# → {"enabled":true,"relayer":"<RELAYER_PUBKEY>","fees":{"protocolFeeBps":0},"chains":[{"chainId":101,...}]}
```

In the Railway logs you should see:

- `Relayer Solana wallet (puller / fee payer)` with your pubkey
- `Starting Solana reconciler loop` with `chainId: 101`

If startup fails with `A Solana chain is enabled but RELAYER_SOLANA_SECRET_KEY is not set`, step 3 is incomplete.

## 5. Frontend (checkout)

The checkout is already deployed with the app. It must point at the relayer:

- Check `VITE_RELAYER_URL` (Vercel project, Environment Variables).
- Nothing else is Solana-specific: subscribers connect any Wallet Standard wallet (Phantom, Solflare, Backpack, …).

Solana checkout links have this shape:

```
https://autopayprotocol.com/checkout?chain=solana&plan=<PLAN_PDA>&success_url=<url>&cancel_url=<url>[&fields=email:r,name:o]
```

- The price and billing period are read from the **on-chain plan**, never from the URL.
- `chain=solana-devnet` selects devnet.
- On success the browser is redirected to `success_url` with these parameters:

| Parameter | Value |
|-----------|-------|
| `policy_id` | the subscription account address |
| `tx_hash` | the transaction signature |
| `chain` | the chain name |
| `chain_id` | `101` or `103` |

## 6. Devnet dry run (recommended)

Before mainnet:

1. Point a staging relayer at devnet, with `ENABLED_CHAINS=solanaDevnet` and `SOLANA_DEVNET_RPC_URL`.
2. Fund the relayer key on devnet with `solana airdrop 2 <pubkey> --url devnet`.
3. Get devnet USDC from https://faucet.circle.com (Solana Devnet). The devnet mint is `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`.
4. Follow steps 7–8 with `--chain-id 103` / `CHAIN=solanaDevnet`.

To test fully locally with no network at all, use the local validator. See
[`specs/001-solana-parity/quickstart.md`](../specs/001-solana-parity/quickstart.md).
`scripts/solana-e2e.ts` covers 20 checks: plan publish, sponsored checkout, indexing, executor charge, soft-fail, cancel/resume, cap, kill switch and forged-transaction rejection.

## 7. Publish a merchant plan (mainnet)

The merchant needs a Solana wallet keypair file with about 0.005 SOL for plan rent. The rent is refundable when the plan is deleted.

1. **Register plan metadata** (name, features, branding), as for EVM:

   ```bash
   cd relayer
   npm run cli -- metadata:add --id pro-plan --merchant <MERCHANT_PUBKEY> --file plan.json
   ```

2. **Create the on-chain plan.** The relayer builds the transaction and the merchant signs it locally:

   ```bash
   npx tsx scripts/solana-create-plan.ts \
     --relayer https://<relayer> \
     --keypair ~/merchant.json \
     --amount 9.99 --period-hours 720 \
     --metadata-uri https://<relayer>/metadata/<MERCHANT_PUBKEY>/pro-plan
   # optional: --destination <treasury wallet>  --end-ts <unix seconds>
   ```

   The command prints `planPda`. That is the plan's permanent address for checkout links.

Plan rules (enforced by the program):

- `--period-hours` is between 1 and 8760.
- The metadata URI is at most 128 bytes.
- Price and period are immutable. To change them, publish a new plan.
- Merchants can sunset a plan (no new subscribers) or delete it after its end date.

Merchants who build their own UI can call the API directly:

```http
POST /solana/plans/prepare   {"chainId":101,"merchant":"<pubkey>","amount":"9990000","periodHours":720,"metadataUri":"..."}
→ {"transaction":"<base64>","planPda":"..."}      # sign with the merchant wallet
POST /solana/submit          {"chainId":101,"transaction":"<signed base64>"}
```

The full API contract is in
[`specs/001-solana-parity/contracts/solana-api.md`](../specs/001-solana-parity/contracts/solana-api.md).

## 8. Merchant demo / integration

The example in `examples/merchant-checkout/merchant-server` supports Solana:

```env
CHAIN=solana
MERCHANT_ADDRESS=<MERCHANT_PUBKEY>
RELAYER_URL=https://<relayer>
CHECKOUT_URL=https://autopayprotocol.com/checkout
RPC_URL=https://<solana rpc>          # verifies checkout transactions
WEBHOOK_SECRET=...
SUPABASE_URL=...
SUPABASE_KEY=...
```

On Railway, set those variables on the merchant-demo service. Then:

1. It lists the merchant's on-chain plans.
2. "Subscribe" opens the Solana checkout.
3. `/success` verifies the transaction on-chain and claims the subscription.

**Webhooks** use the same events and signature scheme as EVM, with these Solana differences:

- `policy_id` is the subscription account address. `tx_hash` is a base58 signature, and is case-sensitive.
- `policy.revoked` includes `endTime`. A cancelled subscriber keeps access until the end of the period they paid for.
- `policy.resumed` is new. It fires when a subscriber undoes a cancellation before `endTime`.
- `charge.succeeded` includes `protocolFee: "0"` and `planPda`.
- `policy.cancelled_by_failure` fires after 3 consecutive failed charges, as on EVM. On Solana the relayer simply stops pulling; there is no on-chain transaction.

## 9. Go-live checklist and monitoring

- [ ] `GET /solana/config` shows `chainId: 101`, the expected relayer pubkey, and `protocolFeeBps: 0`.
- [ ] The relayer SOL balance has an alert below 1 SOL (rent sponsorship stops when the account cannot pay).
- [ ] The RPC plan allows `getProgramAccounts`, at the poll interval × number of plans.
- [ ] `MERCHANT_ADDRESSES` (if used) includes the Solana merchants.
- [ ] A small real subscription (for example a $1/hour test plan) has been charged twice by the executor. Look for `Solana charge succeeded` in the logs and a row in `charges` with `protocol_fee = '0'`.
- [ ] The merchant's webhook endpoint accepts `policy.resumed`.

Useful queries:

```sql
SELECT chain_id, count(*) FILTER (WHERE active) AS active, count(*) FROM policies WHERE chain_id IN (101,103) GROUP BY 1;
SELECT status, count(*) FROM charges WHERE chain_id = 101 AND created_at > now() - interval '1 day' GROUP BY 1;
SELECT * FROM solana_plans WHERE chain_id = 101 ORDER BY created_at DESC LIMIT 20;
```

**Security notes:**

- The relayer key can only pull amounts the subscriber agreed to, on plans that list it. The program enforces at most `amount` per period, so the relayer cannot overcharge even if compromised. Rotate the key by publishing new plans and setting the new key.
- `/solana/submit` relays only transactions the relayer itself built and signed. Arbitrary transactions are refused.
- Lifetime spending caps are **off-chain** (enforced by the relayer) and authorised by a payer-signed message. The per-period limit is on-chain.
- Subscribers can always stop all charges at once with the wallet kill switch, `revoke_subscription_authority` (`POST /solana/authority/revoke/prepare`).

## What ships in this release and what's next

**Shipped:**

- relayer Solana driver: reconciler, executor, sponsored API
- hosted checkout on Solana
- merchant plan CLI and API
- merchant demo on Solana
- lifetime caps, cancel/resume, kill switch
- webhooks, reports and charges reused, with a 0 fee

**Next** (tracked in [`tasks.md`](../specs/001-solana-parity/tasks.md)):

- **Phase B**
  - Solana subscriptions in the payer dashboard (cancel/resume/kill-switch buttons; the API exists)
  - merchant dashboard plan-publish UI (the API and CLI exist)
  - SDK `chain: 'solana'`
  - short `/pay` links
  - agent SDK / MCP / middleware
  - at-risk monitor for low token balances
- **Phase C**: paid custom branding (the only monetization), with logo remaining free.

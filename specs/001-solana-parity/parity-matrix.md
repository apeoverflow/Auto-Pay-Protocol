# Parity Matrix: AutoPay EVM → AutoPay on Solana

**Companion to**: [`spec.md`](./spec.md) · **Created**: 2026-12-13

**EVM baseline**: `apeoverflow/auto-pay-protocol` @ `19a0978`. This covers `contracts/src/PolicyManager.sol`, `relayer/`, `packages/{sdk,agent-sdk,mcp,middleware}`, `frontend/` and `examples/`.

**Solana target**: `solana-program/subscriptions` @ `7bfa273`, program `De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44` (Pinocchio, Codama IDL, client `@solana/subscriptions`). Sources are `program/src/**`, `docs/001–005`, and `schemas/plan-metadata.v1.json`.

**Legend**

| Mark | Meaning |
|------|---------|
| ✅ Native | Provided directly by the Solana subscriptions program. Trustless. |
| 🛠 Service | Provided by AutoPay off-chain (relayer/indexer/API/SDK). The behaviour matches EVM, but trust moves from contract to service. |
| ⚠️ Gap | No exact equivalent. The mitigation is stated, and it is an accepted difference. |
| ❌ Removed | Deliberately dropped by the fee-free / branding-only model. |
| ➕ New | Capability Solana gives that EVM did not have. |

---

## 1. On-chain: `PolicyManager.sol` → Subscriptions program

| # | EVM capability (source) | Solana equivalent | Status | Notes |
|---|---|---|---|---|
| 1.1 | `USDC.approve(PolicyManager, n)`: per-wallet ERC-20 allowance | `initialize_subscription_authority`: SA PDA `(user, mint)` set as the ATA delegate with `u64::MAX` | ✅ | One-time per wallet+mint. Rent 0.00162864 SOL, and an optional sponsor `payer` is supported. There is no "allowance running low" state (see 4.9). |
| 1.2 | `createPolicy(merchant, amount, interval, cap, metadataUrl)`: payer builds the terms | Merchant `create_plan` once (`amount`, `period_hours`, `end_ts`, `destinations[4]`, `pullers[4]`, `metadata_uri[128]`). Subscriber calls `subscribe(plan_id, expected_* terms, expected_init_id)` | ✅ | The model flips to merchant-published, immutable terms, and `subscribe` rejects on a terms mismatch. This is a trust upgrade over EVM, where the merchant had no on-chain say in the terms. |
| 1.3 | First charge executed inside `createPolicy` | One transaction: `[init SA?] + subscribe + transfer_subscription`. The subscriber signs and the AutoPay puller co-signs | 🛠 | The transaction is atomic: if the pull fails, the subscription is not created. It needs the charging service online at checkout. |
| 1.4 | `MIN_INTERVAL` 1 min … `MAX_INTERVAL` 365 d | `period_hours` 1 … 8760 | ⚠️ | Sub-hour plans are not possible. Mitigation: `create_recurring_delegation` takes `period_length_s` (1 s … 365 d) for agent and demo use (spec FR-022). |
| 1.5 | `spendingCap`: lifetime cap enforced in `charge()` | No per-subscription lifetime cap. A **per-period cap** (`amount`) is enforced on-chain, and `plan.end_ts` bounds the plan | ⚠️ | Mitigation: an off-chain cap signed by the payer and enforced by the charging service, so it is not trustless. Worst-case exposure is still bounded on-chain per period, and the payer kill-switch (1.7b) is always available. Decided (spec FR-010): AutoPay enforces the cap. |
| 1.6 | `updateSpendingCap(policyId, newCap)` | Payer-signed off-chain message (ed25519) to the API | 🛠 | Same rules: `newCap ≥ totalSpent`, and 0 = unlimited. |
| 1.7a | `revokePolicy()`: immediate stop | `cancel_subscription`: `expires_at_ts = end of current period` (grace). `cancel_subscription_now` gives an immediate stop with subscriber **and** merchant signatures. `revoke_delegation` closes and refunds rent after expiry | ✅ | The semantics differ. The paid period runs out instead of being cut off. This is fairer to the payer, since EVM charged up front and then cut service immediately. |
| 1.7b | (none) | Payer calls `revoke_subscription_authority`: it revokes the SPL token delegate and closes the SA, so every delegation for that mint dies at once (`close_subscription_authority` alone does **not** revoke the delegate) | ➕ | A wallet-level kill switch (spec FR-011). Exposed as `POST /solana/authority/revoke/prepare`. Rent returns to whoever funded it. |
| 1.8 | (none) | `resume_subscription` | ➕ | Undo a cancellation before it takes effect. There is no double charge, because the period accounting is preserved. |
| 1.9 | `charge(policyId)` by the relayer | `transfer_subscription(amount, delegator, mint)` by an authorized puller (the plan owner or `pullers[]`) | ✅ | "Too soon" is enforced by `amount_pulled_in_period ≤ amount`, with periods anchored to the subscribe time. EVM anchored to the last charge time instead, so its schedule drifted. |
| 1.10 | `batchCharge(ids[])` with try/catch isolation | Several `transfer_subscription` instructions per transaction, or one transaction per subscription | 🛠 | Solana transactions are atomic, so one failure reverts the whole transaction. The executor packs only pre-simulated, passing pulls into a batch and sends the rest singly. Isolation is preserved. |
| 1.11 | Soft-fail: `ChargeFailed` event plus `consecutiveFailures++` on-chain | A failed pull reverts, with no on-chain record | 🛠 | The executor records failures in the DB and emits `charge.failed` webhooks. |
| 1.12 | `cancelFailedPolicy()` after 3 failures, callable by anyone | No permissionless cancel | ⚠️ | Mitigation: the service marks the subscription `cancelled_by_failure`, stops pulling and notifies both parties. On-chain the subscription stays open until the payer cancels or the plan ends. It is harmless, because the service will not pull. A merchant can also remove AutoPay from `pullers`. |
| 1.13 | `canCharge()` with a reason | Client-side check: subscription + plan + ATA balance + ATA delegate == SA + cap record. Optionally `simulateTransaction` | 🛠 | Same reason strings; the SDK helper is `canCharge()`. |
| 1.14 | `getNextChargeTime()` | `current_period_start_ts + period` (rolled forward) | ✅ | Read from account data. |
| 1.15 | `getRemainingAllowance()` | Per-period: `amount − amount_pulled_in_period` ✅. Lifetime: the cap record 🛠 | ✅/🛠 | |
| 1.16 | `getStats()` (on-chain counters) | Indexer aggregates | 🛠 | |
| 1.17 | `PROTOCOL_FEE_BPS = 250`, `_calculateProtocolFee`, `accumulatedFees` | (none) | ❌ | The program takes no fee, so fee-free is the native state: the full `amount` goes to the destination ATA. |
| 1.18 | `setMerchantFee`, `withdrawFees`, `setFeeRecipient`, `Ownable` | (none) | ❌ | There are no admin keys on-chain. AutoPay holds no privileged on-chain role. |
| 1.19 | Events `PolicyCreated / PolicyRevoked / ChargeSucceeded / ChargeFailed / PolicyCancelledByFailure / SpendingCapUpdated / FeesWithdrawn / MerchantFeeSet` | `SubscriptionCreated / SubscriptionCancelled / SubscriptionResumed / SubscriptionTransfer / PlanUpdated / FixedTransfer / RecurringTransfer` (self-CPI, in the IDL) | ✅/🛠 | `ChargeFailed`, `CancelledByFailure` and `SpendingCapUpdated` become service-originated. The fee events are removed. |
| 1.20 | `metadataUrl` (any length, per policy) | `metadata_uri` 128 bytes, per **plan**. Recommended `plan-metadata.v1` JSON | ✅ | AutoPay hosts the full document and stores a short `https://…/m/<id>` or `ipfs://` reference. |
| 1.21 | Merchant = any address | `destinations[4]` allow-list (empty = any) | ✅➕ | Revenue split or multiple receiving wallets with no fee logic. |
| 1.22 | Many policies per payer→merchant | One subscription per `(plan, subscriber)` | ⚠️ | Different plans from the same merchant are fine. Seat-style "N copies" needs N plans or quantity in the amount. |
| 1.23 | Price change = new policy | Price change = new plan. `update_plan` covers status (Sunset), shortening `end_ts`, `pullers` and `metadata_uri`. `delete_plan` runs after expiry | ✅ | |
| 1.24 | (none) | Ghost-plan protection: terms snapshot plus `check_plan_terms()` | ➕ | |
| 1.25 | ERC-20 USDC (USDC.e on Tempo) | SPL Token and Token-2022 (incl. transfer hooks). Not supported: destinations with `MemoTransfer` | ✅ | Validate at plan creation. |
| 1.26 | Deployed on Base, Arbitrum, Flow EVM, Polkadot Hub, Tempo, Base Sepolia | Solana mainnet-beta and devnet (same program ID) | ✅ | Added to the chain selector. Fee-free applies to Solana only, and EVM chains keep the 2.5% fee (spec FR-033). |
| 1.27 | (none) | `create_fixed_delegation` / `create_recurring_delegation` + `transfer_fixed` / `transfer_recurring` | ➕ | Payer-defined allowances for agents and pay-per-use (spec FR-022). |

## 2. Relayer: indexer, executor and monitors

| # | EVM | Solana | Status | Notes |
|---|---|---|---|---|
| 2.1 | `indexer/poller.ts` polls `eth_getLogs` per chain | Subscribe to program events (inner-instruction self-CPI data) via a `logsSubscribe` / `getSignaturesForAddress` backfill or a provider webhook. Decode with the Codama IDL | 🛠 | The `indexer_state` cursor becomes the last processed slot/signature. |
| 2.2 | `policies` table keyed `(bytes32 id, chain_id)` | Key on the subscription PDA (base58) plus a cluster id. Add `plan_pda`, `period_start`, `pulled_in_period`, `expires_at` | 🛠 | Migration `03x_solana.sql`. |
| 2.3 | `executor/charge.ts`, `retry.ts`, `gas-estimator.ts` | Executor builds `transfer_subscription`, sets compute-budget priority fees and simulates before sending. Retry policy unchanged (3 strikes) | 🛠 | The puller keypair replaces the relayer EOA. |
| 2.4 | `charges.protocol_fee` column | Always `0`. The column is kept for API compatibility | ❌ | |
| 2.5 | `api/fee-payer.ts` (Tempo sponsorship, $50/day cap, allow-listed contracts) | Fee-payer co-signs transactions that touch only the Subscriptions program, Token, ATA and Compute Budget. It also funds `subscribe` and `init SA` rent through the program's `payer` account | 🛠 | Same rate limits and daily cap (spec FR-005). Subscription rent refunds to the sponsor on close. Plan rent does not (see `create_plan.rs` docs). |
| 2.6 | `monitors/approval.ts`: low-allowance state machine plus `payer_projections` | Re-target to **low balance vs 12-month projection**, **ATA delegate ≠ SA** (authorization removed) and **SA closed/rotated** | 🛠 | Webhook types are kept (`subscriber.low_approval`, `subscriber.approval_recovered`), with a `reason` field added. |
| 2.7 | `webhooks/` (signer, delivery, retries, purge) | Unchanged. Add `subscription.resumed` and `plan.updated` | 🛠 | `protocolFee: "0"`. |
| 2.8 | `reports/` (generate, receipt, upload to IPFS), `lib/pinata.ts`, `ipfs-retry.ts` | Unchanged. Receipts reference transaction signatures | 🛠 | Branded receipts are paid (§6). |
| 2.9 | `points/worker.ts` plus actions `charge_value_payer/merchant, referral_value, first_subscription, merchant_first_plan, merchant_first_subscriber, accept_terms, follow_x, join_telegram, share_x, daily_checkin` | Same catalogue, fed by Solana events | 🛠 | |
| 2.10 | `emails/` (verification, notifications, opt-out) | Unchanged | 🛠 | Merchant-branded templates are paid (§6). |

## 3. Relayer HTTP API (`relayer/src/api/index.ts`)

| Endpoint group | Solana | Status |
|---|---|---|
| `GET /auth/nonce`, `POST /auth/send-code`, `POST /auth/verify-code` | Nonce signed with ed25519 (`signMessage`, SIWS-style) instead of EIP-191 | 🛠 |
| `GET/POST /merchants/:a/account` | Address format becomes base58 | 🛠 |
| `GET /merchants/:a/stats`, `/charges`, `/subscribers(/at-risk)` | Same | 🛠 |
| `GET/POST/PUT/PATCH/DELETE /merchants/:a/plans(/:id)` | `POST` also returns an unsigned `create_plan` transaction for the merchant to sign. `PUT/PATCH` covers metadata only, and price changes create a new plan. `DELETE` maps to `update_plan(Sunset)`, then `delete_plan` after expiry | 🛠/✅ |
| `GET/PUT/DELETE /merchants/:a/webhook`, `POST …/rotate-secret` | Same | 🛠 |
| `GET/POST/DELETE /merchants/:a/api-keys(/:id)` | Same | 🛠 |
| `GET/POST/DELETE /merchants/:a/checkout-links(/:id)`, `GET /checkout-links/:id` | Same | 🛠 |
| `POST /merchants/:a/reports/generate`, `GET …/reports(/:ym)(/csv)`, receipts upload | Same | 🛠 |
| `GET /payers/:a/policies`, payer receipts | Same, returning subscriptions | 🛠 |
| `GET /metadata/:merchant/:id`, `/metadata`, `POST /logos`, `GET /logos/:id` | Same. Also serves the short URI used in `metadata_uri` | 🛠 |
| `POST /terms/accept`, `GET /terms/check/:a` | ed25519 signature | 🛠 |
| `POST /subscribers`, `GET /subscribers/verify`, `GET /subscribers/unsubscribe` | Same | 🛠 |
| `GET /points/*`, `POST /points/track`, referral routes | Same | 🛠 |
| `POST/GET /payments` | One-off SPL `transferChecked` with a memo, recorded via the signature | 🛠 |
| `GET /whitelist/:a`, `/admin/whitelist` (min-charge exemption) | Removed | ❌ |
| `POST /api/tempo/*` (Tempo fee payer, Privy wallets) | Solana fee-payer route (2.5) | 🛠 |
| (new) `GET /merchants/:a/branding`, `PUT …/branding`, `POST …/branding/domain` | Branding settings, gated by the entitlement | ➕ (paid) |
| (new) `PUT /payers/:a/subscriptions/:id/cap` | Signed lifetime-cap update (1.6) | 🛠 |

## 4. Packages

| # | EVM surface | Solana equivalent | Status |
|---|---|---|---|
| 4.1 | `@autopayprotocol/sdk`: checkout URL builder, intervals, amounts, webhook verify, metadata types, `FeeBreakdown` | Same API with `chain: 'solana' \| 'solana-devnet'`. `FeeBreakdown` returns `{fee: 0}` and is deprecated. `BillingInterval` `seconds/minutes` is rejected for plans | 🛠/❌ |
| 4.2 | `AutoPayAgent.subscribe/unsubscribe/getPolicy/isActive/canCharge/getBalance/getGasBalance/approveUsdc/bridgeUsdc/swapNativeToUsdc/createBearerToken` | `subscribe` (plan or recurring delegation), `unsubscribe` (cancel), `getSubscription`, `isActive`, `canCharge`, `getBalance`, `getSolBalance` (optional when sponsored), `enableCharging` (init SA), `bridgeUsdc` (to Solana), `swapSolToUsdc` (DEX aggregator), `createBearerToken` (ed25519) | 🛠 |
| 4.3 | `wrapFetchWithSubscription`, `MemoryStore`, `FileStore` | Same, with 402 bodies carrying `network: 'solana'`, `planPda` and `programId` | 🛠 |
| 4.4 | `@autopayprotocol/middleware`: `requireSubscription`, `createSubscriptionVerifier`, `parseBearerToken`, `createDiscoveryBody` | Same. The verifier checks the ed25519 signature, then the subscription account: active, terms match, not expired, last pull within the period | 🛠 |
| 4.5 | MCP tools `autopay_balance, _subscribe, _unsubscribe, _get_policy, _fetch, _approve_usdc, _bridge_usdc` | `autopay_balance, _subscribe, _unsubscribe, _get_subscription` (alias `_get_policy`), `_fetch`, `_enable_charging` (alias `_approve_usdc`), `_bridge_usdc`. New: `_resume`, `_grant_allowance` | 🛠 |
| 4.6 | `.mcp.json` (privy-docs) | Add `solana-docs: https://mcp.solana.com/mcp` as a dev-time documentation MCP | ➕ |
| 4.7 | `contracts/scripts/generate-*.js` sync of addresses and ABIs | Codama-generated client `@solana/subscriptions` (pinned; ≥0.5 needs `@solana/kit` 7). The program ID goes in the shared chain config | 🛠 |
| 4.8 | `shared/geoblock.ts` | Unchanged | 🛠 |
| 4.9 | `useSetMerchantFee`, admin fee hooks | Removed | ❌ |

## 5. Frontend routes (`frontend/src/hooks/useRoute.ts`)

| Route | Solana | Status |
|---|---|---|
| `/`, `/app`, `/docs`, `/demo`, `/terms`, `/privacy`, `/email-verified`, `/notifications-off` | Copy updated: "free, no fees". The "50% cheaper than Stripe / 2.5%" claims are removed | 🛠 |
| `/dashboard`, `/subscriptions`, `/activity` | Subscription cards show the period window, pulled-this-period, cancel/**resume** and cap | 🛠➕ |
| `/payments` | One-off SPL payments | 🛠 |
| `/bridge` | Funding to Solana (CCTP/LiFi) | 🛠 |
| `/settings` | Adds a "Stop all AutoPay charges" control (close SA) | ➕ |
| `/checkout`, `/pay` | Solana wallet adapter, Wallet Standard and embedded wallets. A single signature for `init SA + subscribe + first pull` | 🛠 |
| `/merchant`, `/merchant/plans(/new,/edit)` | The editor locks price and period after publish. "Edit price" becomes "Publish new plan". A sunset/end-date control is added | 🛠 |
| `/merchant/receipts`, `/merchant/reports`, `/merchant/subscribers`, `/merchant/settings` | Same. Settings gain a **Branding** tab (paid) | 🛠➕ |
| `/admin/fees` | Removed | ❌ |
| `/leaderboard`, points pages | Same | 🛠 |
| `/branding` (new) | Purchase/manage Custom Branding via subscription | ➕ (paid) |

## 6. Commercial model delta

| Item | EVM today | Solana (this spec) |
|---|---|---|
| Protocol fee | 2.5% default (`PROTOCOL_FEE_BPS`), per-merchant override down to 0 | **0%**, with no mechanism to add one |
| Minimum charge | 10 USDC (`MIN_CHARGE_AMOUNT`), with a whitelist exemption | **None** (> 0) |
| Gas / rent | Tempo sponsored; other chains paid by the user | Sponsored on the free tier, with abuse caps |
| Checkout theme | `display.color` / `badge` in metadata, free | **Paid**: Custom Branding |
| Merchant name, plan text, features | Free | Free |
| Merchant logo on checkout | Free | Free (spec FR-030) |
| "Powered by AutoPay" removal | Not available | **Paid** |
| Custom checkout domain | Not available | **Paid** |
| Merchant-branded emails / receipts | Not available (AutoPay-branded) | **Paid** |
| Everything else (webhooks, API keys, reports, CSV, agents, MCP, middleware, points, bridge, notifications) | Free, with fees on volume | **Free** |
| How Branding is billed | (none) | Merchant subscribes to an AutoPay-owned **Plan** on the same program, with AutoPay as the destination. The entitlement is "subscription active and last pull within the period" |

## 7. Risk summary

1. **Lifetime spending cap is no longer trustless (1.5).** This is the biggest semantic regression. The per-period cap and the payer kill switch bound the exposure.
2. **Permissionless failure cancellation is gone (1.12).** It is replaced by service state. No funds risk.
3. **First charge needs the service online at checkout (1.3).** EVM's `createPolicy` was self-contained.
4. **Sub-hour plans are not possible (1.4).** This affects demos and tests, and is mitigated with recurring delegations.
5. **One subscription per wallet per plan (1.22).**
6. **Plan rent sponsorship is unrecoverable (2.5).** Merchants should pay their own ≈0.0043 SOL plan deposit, or AutoPay accepts the cost per plan.
7. **Client/runtime version churn.** `@solana/subscriptions` 0.4 → 0.5 changed its `@solana/kit` peer dependency. Pin the versions.

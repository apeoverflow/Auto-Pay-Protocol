# Relayer HTTP contract: Solana

Base: the relayer URL. All amounts are strings in token base units (USDC: 6 decimals).
`chainId` is `101` (mainnet-beta) or `103` (devnet). It may be omitted when exactly one
Solana chain is enabled. Errors look like `{ "error": string, "code": string }`.

## Transaction flow

The relayer builds every transaction and signs it as fee payer. Endpoints that
return `transaction` give a base64 wire transaction that still lacks the wallet
signature(s) listed in `signers`. The client then:

1. has the wallet add its signature (Wallet Standard `solana:signTransaction`);
2. posts the result to `POST /solana/submit`.

Only transactions signed by the relayer are relayed. Prepared transactions
expire with their blockhash, about 60–90 s.

| Method & path | Body / query | Returns |
|---|---|---|
| `GET /solana/config` | | `{ enabled, relayer, fees:{protocolFeeBps:0}, chains:[{chainId,name,programId,usdcMint,tokenProgram,explorer,explorerSuffix,publicRpcUrl}] }` |
| `POST /solana/plans/prepare` | `{chainId, merchant, amount, periodHours, metadataUri, destination?, endTs?, planId?}` | `{transaction, planPda, planId, signers:[merchant]}` |
| `POST /solana/plans/register` | `{chainId, planPda, signature?}` | `{plan}`. Indexes an existing plan that lists the relayer as puller |
| `GET /solana/plans/:planPda?chainId=` | | On-chain terms: `{planPda, merchant, amount, periodHours, intervalSeconds, endTs, status, destination, metadataUri, planId, planMerchant, relayerIsPuller, protocolFeeBps}` |
| `GET /solana/merchants/:address/plans` | | `{plans: solana_plans rows}` |
| `POST /solana/checkout/prepare` | `{chainId, planPda, subscriber}` | `{transaction, subscriptionPda, amount, periodHours, initializesAuthority, signers:[subscriber]}`. One atomic tx: create the authority if missing, subscribe, collect the first payment. Simulated before it is returned. |
| `POST /solana/submit` | `{chainId, transaction}` | `{signature, txHash, policyId, subscriptionPda, planPda, explorerUrl}`. Waits for `confirmed`, then indexes immediately |
| `GET /solana/subscriptions/:pda?chainId=` | | `{subscription (DB view) \| null, onchain:{exists, subscriber, planPda, amount, currentPeriodStart, currentPeriodEnd, paidThisPeriod, cancelled, expiresAt, hasAccess}}` |
| `GET /solana/payers/:address/subscriptions` | | `{subscriptions}` |
| `POST /solana/subscriptions/cancel/prepare` | `{chainId, subscriptionPda}` | `{transaction, accessUntil, signers}` |
| `POST /solana/subscriptions/resume/prepare` | `{chainId, subscriptionPda}` | `{transaction, signers}` |
| `POST /solana/authority/revoke/prepare` | `{chainId, user, mint?}` | `{transaction, signers}`. Wallet-wide kill switch |
| `POST /solana/subscriptions/:pda/cap` | `{chainId, spendingCap, issuedAt, signature}` | `{ok}`. `signature` is the base58 ed25519 signature by the payer over the message below, with `issuedAt` within ±5 minutes |

Cap message (UTF-8, exact):

```
AutoPay: set lifetime spending cap
Subscription: <subscriptionPda>
Cap: <base units>
Issued At: <issuedAt ISO-8601>
```

## Existing endpoints that accept Solana

| Endpoint | Change |
|---|---|
| `POST /subscribers` | Unchanged. Use `policyId = subscriptionPda`. |
| `GET /metadata/:merchant/:id` | Accepts a base58 merchant. |
| Merchant-authenticated routes | `X-Address` may be base58. `X-Signature` is then the base58 ed25519 signature of the standard auth message. |

## Webhooks

The webhook event types are the same as on EVM, plus `policy.resumed`.

| Event | Solana-specific fields |
|---|---|
| `policy.revoked` | `endTime`: the end of the paid period |
| `charge.succeeded` | `protocolFee: "0"`, `planPda` |

## Rate limits

| Route group | Limit |
|---|---|
| Prepare | 30/min per IP and per subscriber |
| Submit | 20/min per IP |
| Reads | 120/min per IP |

Sponsorship is capped per UTC day. When the cap is reached, checkout returns `503 SPONSOR_CAP`.

# Implementation Plan: AutoPay on Solana — Fee-Free 1:1 Parity

**Branch**: `claude/solana-parity-spec` | **Date**: 2026-12-13 | **Spec**: [spec.md](./spec.md)

## Summary

Add Solana (mainnet-beta `101`, devnet `103`) as a settlement network on top of the unmodified, audited Solana Subscriptions program (`De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44`). The existing relayer gains a Solana chain driver. It reconciles on-chain plan and subscription accounts into the existing `policies` table, charges due subscriptions as an authorized *puller*, and builds and co-signs sponsored checkout transactions (`init authority? + subscribe + first pull`, atomic). Everything downstream of the `policies` / `charges` tables (retries, 3-strike cancellation, webhooks, reports, points, emails) is reused unchanged. Solana charges carry no protocol fee. The hosted checkout gets a Solana path that uses Wallet Standard wallets, and the merchant demo example accepts `CHAIN=solana` / `solana-devnet`.

## Technical Context

**Language/Version**: TypeScript 5.x on Node ≥ 20 (relayer, examples), React 18 + Vite (frontend)

**Primary Dependencies**: `@solana/subscriptions@0.5.0`, `@solana/kit@7.1.1`, `@solana-program/token@0.15.0`, `@solana-program/system@0.13.0`, `@solana-program/compute-budget@0.17.0` (pinned exactly, because `@solana/subscriptions` 0.5 peers on kit 7). The frontend implements the Wallet Standard discovery handshake directly (`frontend/src/lib/solana/wallet.ts`), so it needs no new dependency and no adapter framework.

**Storage**: the existing Postgres. Migration `030_solana.sql` adds the `solana_plans` table and Solana columns on `policies`.

**Testing**: vitest unit tests, plus an end-to-end script against `solana-test-validator` (Agave 4.0.0) running the program built from source at its canonical ID.

**Target Platform**: the Railway-hosted relayer (Docker), the Vercel-hosted frontend, and Solana mainnet-beta / devnet.

**Project Type**: web service + web app + examples

**Performance Goals**: due charges collected within 1 executor tick (60 s), and the reconciler converging within 1 poll (default 20 s).

**Constraints**: no custom on-chain program and no protocol fee. The relayer key is the only hot key. It pays transaction fees and the rent for subscriptions and wallet authorizations, and it is the only allowed puller.

**Scale/Scope**: v1 targets the low thousands of plans and subscriptions, with indexing via `getProgramAccounts` per known plan. A provider webhook indexer is a later optimisation.

## Constitution Check

The constitution (`.specify/memory/constitution.md`) is still the unfilled template, so there are no project gates to check against. The feature's own constraints act as gates:

| Gate | Status |
|------|--------|
| Builds only on the audited program (no custom program) | ✅ |
| No fee is taken anywhere on Solana | ✅ `protocol_fee = 0` and amounts are transferred in full |
| EVM behaviour unchanged (FR-033) | ✅ All Solana code is behind `chain kind === 'solana'`. EVM chain selection is untouched; Solana chains are opt-in via `ENABLED_CHAINS`. |

## Project Structure

### Documentation (this feature)

```text
specs/001-solana-parity/
├── plan.md            # this file
├── research.md        # decisions and rationale
├── data-model.md      # tables and account mapping
├── contracts/
│   └── solana-api.md  # relayer HTTP contract for Solana
├── quickstart.md      # local end-to-end run (validator + relayer + demo)
└── tasks.md           # task list
```

### Source Code

```text
relayer/src/solana/
├── config.ts        # cluster registry (mainnet / devnet), mints, env overrides
├── keys.ts          # relayer Solana signer (puller + fee payer + rent sponsor)
├── rpc.ts           # RPC client, send/confirm, simulate helpers
├── transactions.ts  # checkout, charge, plan, cancel/resume/revoke tx builders
├── reconciler.ts    # "indexer": plans → subscriptions → policies rows + webhooks
├── charge.ts        # executor driver returning the EVM ChargeResult shape
└── api.ts           # /solana/* HTTP routes
relayer/src/db/solana.ts                     # solana_plans queries
relayer/src/db/migrations/030_solana.sql
relayer/scripts/solana-e2e.ts                # local validator end-to-end
frontend/src/lib/solana/                     # wallet-standard + relayer client
frontend/src/pages/SolanaCheckoutPage.tsx    # hosted checkout for chain=solana*
examples/merchant-checkout/merchant-server/  # CHAIN=solana | solana-devnet
documentation/solana-setup.md                # mainnet setup guide
```

**Structure Decision**: Solana is a chain *driver* inside the existing relayer, not a new service. It reuses the DB, the API server, the webhook and email pipelines, and the Railway deployment.

## Phasing

- **Phase A (this PR): mainnet-ready core.** Relayer driver (reconciler, executor, sponsored checkout, plans, subscriber cancel/resume/kill-switch transaction prep), zero fees, Solana hosted checkout, merchant plan publishing (API + CLI), the merchant demo, the setup guide, and a local end-to-end test.
- **Phase B: parity completion.** Agent SDK, MCP and middleware on Solana; payer dashboard UI for Solana subscriptions; the Solana at-risk monitor; merchant SDK `chain: 'solana'`; and short `/pay/` links for Solana plans.
- **Phase C: Custom Branding tier.** Entitlement via an AutoPay plan subscription, theme/domain/email settings.

## Complexity Tracking

| Choice | Why needed | Simpler alternative rejected because |
|--------|------------|--------------------------------------|
| Account reconciliation instead of event decoding | `@solana/subscriptions@0.5.0` exports no event decoder, and account state is authoritative | Log parsing breaks on truncated logs and is not replayable after RPC log retention |
| The relayer builds transactions, and wallets only sign | One audited code path for terms and accounts. The frontend avoids bundling kit and Token programs | Client-side building duplicates logic and lets UI bugs mis-specify terms |

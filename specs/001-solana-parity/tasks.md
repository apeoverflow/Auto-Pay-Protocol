# Tasks: AutoPay on Solana (fee-free parity)

**Input**: `spec.md`, `plan.md`, `research.md`, `data-model.md`, `contracts/solana-api.md`

**Legend**: `[X]` done in this PR · `[ ]` open · `[P]` can run in parallel

## Phase A: Mainnet-ready core (this PR)

### Setup
- [X] T001 Pin Solana deps (`@solana/subscriptions@0.5.0`, kit 7.1.1, token/system/compute-budget) in `relayer/package.json`
- [X] T002 Chain registry + env overrides for mainnet (101) and devnet (103) in `relayer/src/solana/config.ts`
- [X] T003 Relayer signer from `RELAYER_SOLANA_SECRET_KEY` (JSON or base58) in `relayer/src/solana/keys.ts`
- [X] T004 Base58-safe address handling across the relayer (`utils/address.ts`; only `0x` is lowercased)

### Data
- [X] T005 Migration `030_solana.sql`: the `solana_plans` table plus Solana columns on `policies`
- [X] T006 Queries in `relayer/src/db/solana.ts`

### On-chain integration
- [X] T007 Transaction builders in `solana/transactions.ts`: plan, atomic sponsored checkout, charge, cancel, resume, revoke authority
- [X] T008 RPC / send-and-confirm with rebroadcast in `solana/rpc.ts`
- [X] T009 Account reconciler (indexer) in `solana/reconciler.ts`: created / revoked (with `endTime`) / resumed / ended, kept on the on-chain period grid
- [X] T010 Charge driver in `solana/charge.ts`, mapped onto the executor's success / skip / soft-fail / terminal contract, with `protocol_fee = 0`
- [X] T011 Service-enforced lifetime cap, set with a payer-signed message (FR-010)
- [X] T012 Executor, indexer and entrypoint dispatch Solana chains; opt-in via `ENABLED_CHAINS`; EVM key optional for Solana-only relayers

### API
- [X] T013 `/solana/*` routes (`solana/api.ts`): config, plan prepare/register/read, checkout, submit (relayer-signed transactions only), subscription read, cancel/resume/revoke, cap
- [X] T014 Abuse controls: rate limits, minimum amount, daily sponsorship budget, merchant allow-list
- [X] T015 Solana merchant auth (ed25519 over the standard auth message)

### Frontend
- [X] T016 [P] Wallet Standard client without new dependencies (`frontend/src/lib/solana/wallet.ts`)
- [X] T017 [P] `SolanaCheckoutPage`: on-chain terms, sponsored, optional cap, redirect with `policy_id` / `tx_hash` / `chain`

### Merchant tooling and demo
- [X] T018 [P] `scripts/solana-create-plan.ts` merchant CLI
- [X] T019 [P] Merchant demo `CHAIN=solana|solanaDevnet`: list plans, checkout link, on-chain verification, end-of-period access, `policy.resumed`

### Verification
- [X] T020 Local validator + Postgres E2E (`scripts/solana-e2e.ts`, 20 checks), all passing
- [X] T021 Browser checkout and merchant demo flow driven end-to-end with a Wallet Standard test wallet
- [X] T022 Docs: `documentation/solana-setup.md`, `contracts/solana-api.md`, `quickstart.md`

### Operator actions (outside the repo)
- [ ] T023 Create and fund the relayer Solana key (setup guide §1)
- [ ] T024 Provision an RPC provider that allows `getProgramAccounts` (§2)
- [ ] T025 Set Railway variables: `ENABLED_CHAINS`, `RELAYER_SOLANA_SECRET_KEY`, `SOLANA_RPC_URL`, … (§3)
- [ ] T026 Devnet dry run, then the first mainnet plan and a test subscription (§6–7)
- [ ] T027 Low-SOL-balance alert on the relayer key (§9)

## Phase B: Parity extras (follow-up PRs)

- [ ] T030 Payer dashboard: list Solana subscriptions with cancel / resume / kill-switch / cap buttons (API exists)
- [ ] T031 Merchant dashboard: publish a Solana plan from the plan editor (API exists: `/solana/plans/prepare`)
- [ ] T032 SDK: `chain: 'solana'` checkout URL builder and webhook types (`policy.resumed`)
- [ ] T033 Short `/pay/:id` links for Solana plans
- [ ] T034 Agent SDK / MCP / middleware Solana support
- [ ] T035 At-risk monitor: warn when a subscriber's token balance is below the next charge (no allowance concept on Solana)
- [ ] T036 Persist the daily sponsorship budget in Postgres (currently per replica)
- [ ] T037 Provider-webhook indexer (Helius/Triton) to replace `getProgramAccounts` polling at scale
- [ ] T038 Merchant plan management: sunset / update end date / delete plan

## Phase C: Monetization

- [ ] T040 Paid custom branding (theme, domain, white-label checkout); logo remains free (FR-030)

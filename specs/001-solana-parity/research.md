# Research: AutoPay on Solana

## R1. Indexing strategy
- **Decision**: Reconcile account state on a poll. Each tick, load the plans the relayer serves (those in `solana_plans`, plus any on-chain plan that lists the relayer as a puller), then fetch every `SubscriptionDelegation` whose `delegatee` is that plan PDA (`getProgramAccounts` with a memcmp on the delegatee offset), and diff against `policies`.
- **Rationale**: Account state is the source of truth. It is idempotent and replayable, and it detects cancel, resume and close even when RPC log retention has expired. `@solana/subscriptions@0.5.0` ships no event decoder.
- **Alternatives**: decoding self-CPI events from inner instructions (no decoder shipped; fragile), or a Helius/Triton webhook (vendor lock-in; a later optimisation that can feed the same reconcile function).

## R2. First charge at subscribe
- **Decision**: The relayer builds one transaction: `[compute budget] + [create merchant ATA idempotent] + [initSubscriptionAuthority if missing] + subscribe + transferSubscription(amount)`. The relayer is the fee payer, rent payer and puller (it signs first). The subscriber signs last via Wallet Standard `solana:signTransaction`, and the relayer submits it.
- **Rationale**: This gives EVM parity (the first charge is atomic with creation) in one wallet prompt with no SOL needed. Before signing, the relayer simulates the transaction with `sigVerify: false`, so it never pays fees for a transaction that would fail.

## R3. Kill switch
- **Decision**: Use `revokeSubscriptionAuthority` (not `closeSubscriptionAuthority`).
- **Rationale**: The client README states that closing the authority does not revoke the token account's SPL delegate, and a same-slot re-init keeps delegations alive. Revoking removes the delegate *and* closes the authority. This corrects parity-matrix row 1.7b.

## R4. Lifetime spending cap (FR-010)
- **Decision**: Store the cap in `policies.spending_cap` (the existing column). The Solana charge driver returns a terminal `Spending cap exceeded` result before building a transaction, and the existing executor then marks the subscription completed and emits `policy.completed`. In Phase A the cap is set at checkout. Signed updates follow in Phase B.

## R5. Addresses and chain ids
- **Decision**: Chain ids are `101` (mainnet-beta) and `103` (devnet), following the Solana cluster convention, and both fit the `INTEGER` columns. Base58 addresses are stored verbatim (case-sensitive). A shared `normalizeAddress()` lowercases only `0x` addresses, and it replaces blind `.toLowerCase()` on the paths that Solana data flows through.

## R6. Package versions
- **Decision**: Pin `@solana/subscriptions@0.5.0` with `@solana/kit@7.1.1` and the kit-7 program clients (`token@0.15.0`, `system@0.13.0`, `compute-budget@0.17.0`). `0.6.0-beta.1` is a beta, and newer program clients require kit 8.

## R7. Testing without public RPC
- **Decision**: Build the program from source (`cargo build-sbf`, Agave 4.0.0) and run `solana-test-validator --bpf-program <canonical id> <so>`. The end-to-end test creates a mock USDC mint, so the same code paths as mainnet run with only the RPC URL and mint swapped.

## R8. Plan period for the merchant demo
- **Decision**: The Solana demo uses real hourly plans. The minimum plan period is 1 hour, and the first charge at checkout still shows immediately. Sub-hour demos need recurring delegations (Phase B, agent flows).

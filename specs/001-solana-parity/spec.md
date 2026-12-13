# Feature Specification: AutoPay on Solana — Fee-Free 1:1 Parity

**Feature Branch**: `claude/solana-parity-spec`

**Created**: 2026-12-13

**Status**: Ready for planning

**Input**: User description: "AutoPay on Solana — a complete 1-to-1 parity specification of the existing EVM AutoPay Protocol, rebuilt on top of the official Solana Subscriptions & Allowances program (Plan + Subscription + Subscription Authority model) instead of a custom contract. Enumerate every capability of the EVM version and, for each one, state the Solana equivalent, whether it is native to the subscriptions program, provided off-chain by the AutoPay service, or a deliberate gap — and make it work comparably for everything the EVM version does. Remove ALL fees (no protocol fee, no per-merchant fee overrides, no fee withdrawal, no admin fee page, no minimum-charge gate or whitelist exemption); every capability is a free tier; the ONLY monetization is a paid Custom Branding tier, itself billed as a subscription through the same Solana program. Build strictly on top of the existing audited program — no custom on-chain program."

> Companion document: [`parity-matrix.md`](./parity-matrix.md) holds the line-by-line EVM → Solana comparison (every contract function, relayer endpoint, SDK surface and screen). This spec states *what* must be true for users; the matrix is the evidence that nothing was dropped.

## Clarifications

### Session 2026-12-13

- Q: How is a subscriber's lifetime spending cap enforced, given the Solana program only limits spending per period? → A: The AutoPay charging service enforces it. The subscriber signs the cap, AutoPay refuses charges above it, and the per-period limit stays on-chain. (FR-010)
- Q: Does the merchant logo on checkout stay free or move into the paid Custom Branding tier? → A: It stays free (EVM parity). (FR-030)
- Q: Does the fee-free, branding-only model also apply to the existing EVM chains? → A: Solana only for this feature. EVM keeps its current contract and fees. (FR-033)

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Subscriber pays a merchant on a recurring schedule with no fees (Priority: P1)

A subscriber opens a merchant's hosted checkout, reviews the plan (price, billing period, merchant name), approves once from their Solana wallet, and is charged the first period immediately. Every subsequent period they are charged automatically without signing again. The merchant receives 100% of every charge.

**Why this priority**: This is the protocol. Without it nothing else has value; it is also the path where the fee removal is most visible.

**Independent Test**: Create a plan on devnet, complete checkout with a funded test wallet, advance one period, and confirm two charges landed in the merchant's wallet for exactly the plan amount each, with zero deducted.

**Acceptance Scenarios**:

1. **Given** a subscriber with enough USDC and a merchant plan of 10 USDC/month, **When** they complete checkout, **Then** 10.000000 USDC moves to the merchant in the same confirmation step as the subscription being created, and the subscription shows as Active with the next charge date one period later.
2. **Given** an active subscription whose period has elapsed, **When** the automated charging service runs, **Then** the subscriber is charged exactly once for that period and the merchant receives the full amount.
3. **Given** an active subscription, **When** anything attempts to charge twice in the same period, **Then** the second attempt is refused and no funds move.
4. **Given** a subscriber who has never used AutoPay on Solana, **When** they subscribe, **Then** any one-time account setup is bundled into the same approval and they are never asked to hold SOL for network or storage costs.

---

### User Story 2 - Subscriber controls and cancels their subscriptions (Priority: P1)

A subscriber sees every subscription they hold, its next charge date, what has been spent, and its spending limit. They can cancel any subscription, change its lifetime spending cap, or undo a cancellation before it takes effect. They can also stop all AutoPay charges at once from their wallet without AutoPay's cooperation.

**Why this priority**: Non-custodial control is the trust basis of the product; parity with EVM revoke/cap controls is mandatory.

**Independent Test**: With two active subscriptions, cancel one, change the cap on the other, resume the first before period end, then use the wallet-level kill switch and confirm no further charge succeeds on either.

**Acceptance Scenarios**:

1. **Given** an active subscription, **When** the subscriber cancels, **Then** no charge occurs after the end of the already-paid period and the subscriber is shown the exact date service ends.
2. **Given** a cancelled subscription still inside its paid period, **When** the subscriber resumes it, **Then** billing continues on the original schedule without a double charge.
3. **Given** a subscription with a lifetime cap of 50 USDC and 45 USDC spent on a 10 USDC plan, **When** the next period arrives, **Then** no charge is taken, the subscription is marked Completed, and the subscriber and merchant are both notified.
4. **Given** the subscriber raises that cap to 100 USDC, **When** the next period arrives, **Then** charging resumes.
5. **Given** the subscriber uses the wallet-level "stop all" control, **When** any charge is attempted for any merchant, **Then** it fails and no funds move.

---

### User Story 3 - Merchant publishes plans and gets paid with no fees (Priority: P1)

A merchant connects a Solana wallet, verifies an email, creates plans (name, description, price, billing period, optional end date, feature list), generates checkout links that can collect subscriber info (email, name, Discord, etc.), and sees subscribers, revenue, at-risk subscribers and charge history. They never pay a percentage, a minimum, or a platform fee.

**Why this priority**: Merchant supply is the other side of the market, and "free forever" is the core positioning change.

**Independent Test**: A new merchant can go from wallet connect to a live checkout link and a first paid subscriber in one session, and every dashboard figure reconciles to on-chain transfers with zero fee lines.

**Acceptance Scenarios**:

1. **Given** a verified merchant, **When** they publish a plan, **Then** its price and billing period cannot later be changed for existing subscribers, and changing price requires publishing a new plan (existing subscribers keep their terms).
2. **Given** a published plan, **When** the merchant retires it, **Then** no new subscribers can join and existing subscribers continue until the merchant-set end date.
3. **Given** a plan with charges, **When** the merchant views revenue, **Then** gross equals net and no fee column, fee setting or fee withdrawal exists anywhere in the product.
4. **Given** a charge amount of 0.01 USDC, **When** the merchant creates the plan, **Then** it is accepted: there is no minimum-charge gate and no whitelist.

---

### User Story 4 - Merchant receives events and integrates programmatically (Priority: P2)

A merchant's backend receives signed webhooks for every lifecycle event, manages API keys, builds checkout URLs with the merchant SDK, and downloads monthly reports, CSV exports and receipts, exactly as on EVM.

**Why this priority**: Existing EVM integrators must be able to switch with configuration changes, not rewrites.

**Independent Test**: Point the existing webhook-receiver example at a Solana merchant; every event type it handles on EVM arrives with the same shape and a valid signature.

**Acceptance Scenarios**:

1. **Given** a merchant webhook URL, **When** a subscription is created, charged, fails, is cancelled, resumed, completed, or cancelled-by-failure, **Then** a signed event with the same type names and field names as the EVM version is delivered, retried on failure, and the fee field is always `"0"`.
2. **Given** a subscriber at risk (low balance or charge authorization removed), **When** the monitor detects it, **Then** the at-risk webhook and optional subscriber email fire, matching EVM low-approval behaviour.
3. **Given** a completed month, **When** the merchant requests a report, **Then** a report, CSV and receipt set is produced with the same columns as EVM (fee columns zero).

---

### User Story 5 - AI agents discover, subscribe and pay autonomously (Priority: P2)

An AI agent calls a protected API, receives an HTTP 402 response listing Solana plans, subscribes on-chain (first charge immediate), signs a short-lived bearer token proving wallet ownership, and retries successfully. The same works through the MCP server's tool calls.

**Why this priority**: Agent-native payments are a headline EVM capability and a large part of the Solana subscriptions program's stated use cases.

**Independent Test**: Run the existing agent-subscription example against a Solana-configured service; the agent completes discover → subscribe → token → fetch with no human input.

**Acceptance Scenarios**:

1. **Given** a protected endpoint, **When** an unauthenticated agent calls it, **Then** it receives a 402 with machine-readable Solana plan details sufficient to subscribe.
2. **Given** a subscribed agent, **When** it presents a valid signed token, **Then** the service verifies the signature and live subscription status before serving the request.
3. **Given** the MCP server, **When** an agent lists tools, **Then** every EVM tool (balance, subscribe, unsubscribe, get policy, fetch, approve, bridge) has a Solana counterpart with the same intent.

---

### User Story 6 - Merchant buys Custom Branding (the only paid feature) (Priority: P2)

A merchant who wants a white-label experience subscribes to AutoPay's Custom Branding plan using the same Solana subscription flow any subscriber would use. While that subscription is active, their checkout uses their colours, badge and hero imagery, hides the "Powered by AutoPay" footer, can be served from their own domain, and sends merchant-branded emails and receipts. When the branding subscription ends, everything falls back to the default AutoPay theme and nothing else stops working.

**Why this priority**: It is the sole revenue line, but the protocol must work fully without it, so it follows the core flows.

**Independent Test**: Toggle a merchant's branding subscription on and off and confirm only presentation changes; all payments, webhooks and reports behave identically in both states.

**Acceptance Scenarios**:

1. **Given** a merchant without branding, **When** a subscriber opens checkout, **Then** they see the default AutoPay theme with the merchant's name and plan details, plus "Powered by AutoPay".
2. **Given** a merchant with an active branding subscription, **When** a subscriber opens checkout on the merchant's custom domain, **Then** the merchant's theme is applied and AutoPay branding is absent.
3. **Given** a branding subscription that lapses, **When** the next checkout loads, **Then** it reverts to the default theme within one billing-period boundary and no payments or subscriptions are affected.

---

### User Story 7 - Funding, one-off payments and engagement features carry over (Priority: P3)

Payers can bring USDC from other chains into their Solana wallet, send one-off payments with a note, and earn points, streaks and referral credit on a leaderboard, exactly as on EVM.

**Why this priority**: These are ancillary; they drive growth but do not block the payment core.

**Independent Test**: Bridge USDC from an EVM chain to Solana in-app, make a one-off payment, and observe points credited for both.

**Acceptance Scenarios**:

1. **Given** USDC on another chain, **When** the payer uses the in-app funding flow, **Then** USDC arrives in their Solana wallet ready to subscribe.
2. **Given** a successful subscription charge, **When** points are computed, **Then** payer and merchant earn the same value-based points as on EVM.

---

### Edge Cases

- **Insufficient balance at charge time**: the charge fails with no funds moved; it is retried, and after 3 consecutive failures the subscription is marked *cancelled by failure*, charging stops, and both parties are notified (EVM parity). On Solana this terminal state is recorded by the service. The on-chain subscription can only be closed by the subscriber, the merchant (by ending the plan), or plan expiry.
- **Subscriber removes the wallet-level charge authorization** outside AutoPay: all subscriptions for that token become unchargeable; they are flagged at-risk immediately rather than after 3 failed attempts.
- **Charging service offline for several periods**: missed periods are never back-billed. On resumption exactly one charge is taken for the current period (EVM parity: no catch-up charges).
- **Merchant ends a plan while subscribers are mid-period**: subscribers are not charged after the plan end date. A subscriber who cancels is never charged past the earlier of their period end and the plan end.
- **Merchant deletes and re-creates a plan at the same identifier with different terms**: existing subscriptions refuse to charge (terms mismatch), and the subscriber can cancel and reclaim their setup deposit.
- **Plan billing period shorter than one hour** (EVM allowed 1 minute): merchant plans support a minimum period of 1 hour. Sub-hour schedules remain available only to agent/direct allowances (see FR-022).
- **Two subscriptions to the same plan from one wallet**: not possible (one per wallet per plan). Subscribing to a second, different plan from the same merchant is allowed.
- **Plan metadata link too long**: plan metadata references must fit the program's 128-byte limit. The service stores long documents and publishes a short reference.
- **Token with a transfer hook or that requires an incoming memo**: hook mints are supported. Destinations that require an incoming memo are rejected at plan creation with a clear message.

## Requirements *(mandatory)*

### Functional Requirements

**Fees and commercial model**

- **FR-001**: The system MUST NOT deduct any protocol, platform or processing fee from any charge, payment, or bridge initiated through AutoPay. Merchants receive 100% of the charged amount.
- **FR-002**: The system MUST NOT expose fee configuration, per-merchant fee overrides, fee withdrawal, fee recipients, or an admin fee page.
- **FR-003**: The system MUST NOT enforce a minimum charge amount or maintain a merchant whitelist that bypasses one. Any amount greater than zero is valid.
- **FR-004**: Every capability in this spec MUST be available to every merchant and subscriber at no cost, except those listed in FR-030.
- **FR-005**: The system MUST sponsor network transaction costs and one-time account-setup deposits for subscribers and merchants on the free tier, with abuse limits (per-wallet and daily caps) equivalent to the EVM gas sponsorship.

**Subscription lifecycle (subscriber)**

- **FR-006**: Subscribers MUST be able to subscribe to a published plan after seeing its exact on-chain amount, period, token and merchant. Subscription MUST be refused if the plan's live terms differ from what was displayed.
- **FR-007**: The first period's charge MUST be collected in the same confirmation as subscription creation. If it cannot be collected, no subscription is created.
- **FR-008**: Subscribers MUST be able to cancel. Cancellation takes effect at the end of the current paid period, and no charge may occur after that point.
- **FR-009**: Subscribers MUST be able to resume a pending cancellation before it takes effect, without being double-charged.
- **FR-010**: Subscribers MUST be able to set, raise, lower or remove a lifetime spending cap per subscription. A cap cannot be set below the amount already spent. Reaching the cap ends charging and emits a completion event. The lifetime cap is enforced by the AutoPay charging service: a cap the subscriber signs is stored off-chain, and AutoPay refuses any charge that would exceed it. Unlike the per-period limit (FR-014), it is not guaranteed on-chain, and the subscriber is told this where they set the cap.
- **FR-011**: Subscribers MUST have a wallet-level control that stops all AutoPay charges for a token at once, operable without AutoPay's cooperation.
- **FR-012**: Subscribers MUST be able to reclaim any setup deposit once a subscription or authorization is closed.
- **FR-013**: Subscribers MUST see per subscription: status, amount, period, next charge time, amount charged this period, total spent, remaining cap, and charge history.

**Charging**

- **FR-014**: The charging service MUST charge each active subscription at most once per billing period and never more than the plan amount per period. The per-period limit MUST be enforced on-chain.
- **FR-015**: Failed charges MUST be retried. After 3 consecutive failures the subscription MUST be marked cancelled-by-failure, charging stops, and both parties are notified.
- **FR-016**: The system MUST expose a "can this be charged now, and if not why" check equivalent to EVM `canCharge`. Its reasons MUST include not active, too soon, cap reached, authorization missing, and insufficient balance.
- **FR-017**: The charging service MUST batch due charges for throughput and isolate failures so one failing subscription never blocks others.

**Merchant capabilities**

- **FR-018**: Merchants MUST be able to create plans with name, description, amount, billing period (1 hour to 365 days), optional end date, feature list, receiving wallets (up to 4), and checkout subscriber-info fields.
- **FR-019**: Plan price and period MUST be immutable once published. Merchants MUST be able to retire a plan, shorten its end date, update its descriptive metadata, and delete it after expiry to reclaim deposits.
- **FR-020**: Merchants MUST have full EVM parity for: email-verified accounts, API keys (create/list/revoke), webhook URL plus secret rotation, checkout links (create/list/delete/resolve, success/cancel URLs, required/optional fields), subscriber lists including at-risk, stats, charge history, monthly reports with CSV and receipts, and terms acceptance.
- **FR-021**: Webhooks MUST keep the EVM event type names and payload field names, signed and retried identically, adding `subscription.resumed`. Identifiers become Solana addresses, and the fee field is always `"0"`.

**Agents and developer tooling**

- **FR-022**: The agent SDK, MCP server, Express middleware and merchant SDK MUST offer Solana equivalents of every EVM method and tool. This covers subscribe, unsubscribe, get status, can-charge, balance, enable charging (replacing "approve"), fund/bridge, signed bearer tokens with expiry, the 402-aware fetch wrapper, and 402 discovery bodies. Agents MUST additionally be able to grant a capped, self-defined recurring allowance (including sub-hour periods) to a service without a merchant plan.
- **FR-023**: Bearer tokens MUST prove wallet ownership with the wallet's native signature scheme, include an expiry, and be verified against live on-chain subscription state.

**Ancillary parity**

- **FR-024**: Payers MUST be able to fund their Solana wallet with USDC from other chains in-app.
- **FR-025**: Payers MUST be able to send one-off payments with an optional note, recorded in payment history.
- **FR-026**: Points, streaks, referrals, profile and leaderboard MUST carry over with the same action catalogue. Points are never a fee or a paywall.
- **FR-027**: Payer email contact, verification, low-balance / at-risk notifications and one-click opt-out MUST carry over.
- **FR-028**: Indexed data MUST be reconstructable solely from on-chain program events plus AutoPay's off-chain records. No AutoPay-owned on-chain program or admin key may exist.
- **FR-029**: Hosted checkout MUST support Solana wallets (browser extension, mobile, and embedded/email wallets) with the same subscriber-info collection as EVM.

**Custom Branding (sole monetization)**

- **FR-030**: The Custom Branding tier MUST unlock exactly: custom theme colours and badge, hero/cover imagery, removal of "Powered by AutoPay" on checkout and emails, a merchant custom checkout domain, and merchant-branded transactional emails and receipts. The merchant logo on checkout stays free (EVM parity). Only the items listed above are paid.
- **FR-031**: Custom Branding MUST be purchased as a subscription to an AutoPay-owned plan on the same Solana program, at a price the operator configures. The entitlement MUST be active exactly while that subscription is active.
- **FR-032**: Losing the branding entitlement MUST only revert presentation. Payments, subscriptions, webhooks, reports and data access MUST be unaffected.

**Scope**

- **FR-033**: The existing EVM deployments MUST continue operating unchanged, including their current fee model. Solana is added as a new settlement network and selected from the existing chain selector. Fee removal and the branding-only model apply to Solana only in this feature. Extending them to EVM chains (which needs a new contract, because the 2.5% fee is a compile-time constant) is out of scope.

### Key Entities

- **Subscription Authority**: one per wallet per token. The wallet's single standing charge authorization, which every subscription for that token routes through. Closing it stops all charges (the FR-011 kill switch).
- **Plan**: merchant-published, immutable price and period, with optional end date, receiving wallets, authorized chargers (the AutoPay charging service), lifecycle status (active/retired) and a short metadata reference.
- **Subscription**: one per wallet per plan. A snapshot of the plan terms, the current period start, the amount charged this period, and the cancellation time if any.
- **Direct Allowance (fixed or recurring)**: subscriber-defined capped authorization to a specific service, used by agents and one-off pulls.
- **Lifetime Cap Record** *(off-chain)*: a subscriber-signed cap per subscription, with total spent and completion state.
- **Failure Record** *(off-chain)*: consecutive failure count per subscription and the cancelled-by-failure state.
- **Merchant Account, API Key, Webhook Config, Checkout Link, Subscriber Info, Report/Receipt, Points Ledger, Payer Contact, Terms Acceptance** *(off-chain)*: carried over from EVM unchanged except for Solana address formats.
- **Branding Entitlement** *(derived)*: true while the merchant holds an active subscription to the AutoPay Custom Branding plan, plus the theme, domain and email settings it unlocks.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: 100% of the capabilities listed in the parity matrix are marked Native, Service or Accepted-gap with a mitigation. Zero are left unaddressed.
- **SC-002**: Across a 30-day devnet soak with at least 500 subscriptions, merchants receive exactly 100% of every charged amount (zero fee lines) and no subscription is charged more than once per period.
- **SC-003**: A first-time subscriber with only USDC (no SOL) completes checkout in under 60 seconds with a single wallet approval.
- **SC-004**: At least 99.5% of due charges are collected within 10 minutes of becoming due when the subscriber has sufficient balance.
- **SC-005**: An existing EVM merchant integration (webhook receiver, merchant SDK checkout URLs, agent middleware) works on Solana with configuration-only changes, verified against the repository's existing examples.
- **SC-006**: Revoking the wallet-level authorization stops 100% of subsequent charge attempts, with no AutoPay involvement required.
- **SC-007**: Toggling a merchant's Custom Branding entitlement changes zero payment, webhook or report outcomes across the regression suite.
- **SC-008**: Ongoing per-subscriber setup cost borne by AutoPay stays under the equivalent of 0.005 SOL and is fully recoverable when the subscription closes.

## Assumptions

- The Solana Subscriptions program (ID `De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44`, audited by Cantina and Spearbit) is used unmodified on mainnet and devnet. AutoPay deploys no Solana program of its own.
- USDC (SPL) is the default settlement token. Other SPL/Token-2022 stablecoins can be enabled per plan because the program is mint-agnostic.
- AutoPay's charging service is registered as an authorized charger on every plan it manages. Merchants can add or remove chargers, matching the program's "pullers" model.
- Plan-based subscriptions (merchant-published terms) replace EVM's payer-constructed policies for human checkout. This is a strict trust improvement, because terms cannot change after subscription.
- Cancellation on Solana lets the already-paid period run to its end (EVM revoked immediately). This is treated as parity-or-better for subscribers. Immediate termination is available when merchant and subscriber both approve.
- Sub-hour billing periods are rarely used outside demos. Plans support 1 hour minimum, and direct allowances cover second-level schedules.
- Cross-chain funding uses providers that already support Solana as a destination (e.g. Circle CCTP / LiFi). The specific provider choice is a planning decision.
- Rent deposits sponsored by AutoPay for subscriptions are refunded to AutoPay on close. Plan-creation rent cannot be refunded to a sponsor, so merchants fund their own plan deposits (≈0.0043 SOL) unless AutoPay chooses to absorb that cost.
- The Custom Branding price is an operator setting and outside this spec's scope.
- The Solana Developer MCP (`https://mcp.solana.com/mcp`) is added to the project's MCP config as a documentation source for planning and implementation. It is not a runtime dependency.

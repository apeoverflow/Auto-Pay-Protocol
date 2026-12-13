# Quickstart: run AutoPay-on-Solana locally (no network needed)

## Prerequisites

- Agave/Solana CLI 2.x+ (`solana-test-validator`, `cargo build-sbf`)
- Postgres 14+
- Node 20+

## Steps

1. **Build the program and start the validator.** Load the program at its canonical address:

   ```bash
   git clone https://github.com/solana-program/subscriptions && cd subscriptions/program
   cargo build-sbf
   solana-test-validator --reset \
     --bpf-program De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44 ../target/deploy/subscriptions_program.so
   ```

2. **Set up Postgres.** If your database is not Supabase, create its roles first:

   ```bash
   createdb autopay
   psql autopay -c "create role anon; create role authenticated; create role service_role;"
   ```

3. **Fund a relayer key and create a mock USDC mint.**

   ```bash
   cd relayer && npm install
   npx tsx scripts/solana-localnet-setup.ts > .env.solana-local   # writes scripts/.localnet.json too
   ```

4. **Start the relayer.**

   ```bash
   set -a; . ./.env.solana-local; set +a
   DATABASE_URL=postgres://localhost/autopay PORT=3901 EXECUTOR_RUN_INTERVAL_MS=5000 npx tsx src/index.ts
   ```

5. **Run the E2E.** It drives the HTTP API the way the checkout and merchant tools do, and runs 20 checks:

   ```bash
   RELAYER_URL=http://localhost:3901 DATABASE_URL=postgres://localhost/autopay npx tsx scripts/solana-e2e.ts
   ```

6. **Optional: run the checkout UI and merchant demo.**

   ```bash
   # wallets
   npx tsx scripts/solana-localnet-wallet.ts /tmp/merchant.json 0 1
   npx tsx scripts/solana-localnet-wallet.ts /tmp/subscriber.json 25 0

   # plan metadata + plan
   npm run cli -- metadata:add --id pro-plan --merchant <MERCHANT> --file ../examples/merchant-checkout/merchant-server/metadata/pro-plan.json
   npx tsx scripts/solana-create-plan.ts --relayer http://localhost:3901 --keypair /tmp/merchant.json \
     --amount 9.99 --period-hours 720 --metadata-uri http://localhost:3901/metadata/<MERCHANT>/pro-plan

   # frontend
   (cd ../frontend && VITE_RELAYER_URL=http://localhost:3901 npx vite --port 5179)

   # merchant demo
   (cd ../examples/merchant-checkout/merchant-server && CHAIN=solanaDevnet MERCHANT_ADDRESS=<MERCHANT> \
     RPC_URL=http://127.0.0.1:8899 RELAYER_URL=http://localhost:3901 CHECKOUT_URL=http://localhost:5179/checkout node server.js)
   ```

   Browser wallets cannot target a local validator. To click through the UI locally, inject a test Wallet Standard wallet; on devnet, use a real wallet set to devnet.

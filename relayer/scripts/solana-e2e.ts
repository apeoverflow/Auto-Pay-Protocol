// End-to-end test of AutoPay on Solana against a running relayer + local
// validator (see scripts/solana-localnet-setup.ts). Exercises the public HTTP
// API exactly as the checkout page / merchant tooling do:
//
//   1. merchant publishes a plan (relayer builds, merchant signs)
//   2. subscriber checks out (sponsored: subscriber holds 0 SOL)
//   3. reconciler -> policies row + policy.created webhook
//   4. subscriber data form submission (shared EVM endpoint)
//   5. executor collects a due payment (deferred-first-pull subscription)
//   6. soft-fail on empty balance -> charge.failed
//   7. cancel -> policy.revoked, resume -> policy.resumed
//   8. lifetime cap via signed message
//   9. wallet kill switch (revoke authority)
//
//   RELAYER_URL=http://localhost:3901 DATABASE_URL=... npx tsx scripts/solana-e2e.ts
import { readFileSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import postgres from 'postgres'
import {
  address,
  createKeyPairSignerFromBytes,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  partiallySignTransaction,
  getUtf8Encoder,
  signBytes,
  getBase58Decoder,
  type KeyPairSigner,
} from '@solana/kit'
import { SOLANA_CHAIN_CONFIGS } from '../src/solana/config.js'
import { buildCheckoutTransaction, buildCancelTransaction } from '../src/solana/transactions.js'
import { sendAndConfirm, getRpc } from '../src/solana/rpc.js'
import { airdrop, mintTo, tokenBalance } from './solana-localnet.js'
import { capMessage } from '../src/solana/api.js'

const RELAYER = (process.env.RELAYER_URL ?? 'http://localhost:3901').replace(/\/$/, '')
const DB = process.env.DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5433/autopay'
const local = JSON.parse(readFileSync(new URL('./.localnet.json', import.meta.url), 'utf8'))
const sql = postgres(DB, { max: 2 })

const chain = SOLANA_CHAIN_CONFIGS.solanaDevnet
chain.solana.rpcUrl = local.rpcUrl
chain.solana.usdcMint = local.mint
const mint = address(local.mint)

let failures = 0
function check(cond: unknown, label: string) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}`)
  if (!cond) failures++
}

async function newSigner(): Promise<KeyPairSigner> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const d = Buffer.from(privateKey.export({ format: 'jwk' }).d as string, 'base64url')
  const x = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
  return createKeyPairSignerFromBytes(Uint8Array.from([...d, ...x]))
}

async function api(method: 'GET' | 'POST', path: string, body?: unknown) {
  const res = await fetch(`${RELAYER}${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = (await res.json()) as any
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`)
  return json
}

async function sign(wire: string, signer: KeyPairSigner) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire))
  return getBase64EncodedWireTransaction(await partiallySignTransaction([signer.keyPair], tx))
}

async function prepareSignSubmit(path: string, body: Record<string, unknown>, signer: KeyPairSigner) {
  const prepared = await api('POST', path, { chainId: chain.chainId, ...body })
  const submitted = await api('POST', '/solana/submit', { chainId: chain.chainId, transaction: await sign(prepared.transaction, signer) })
  return { prepared, submitted }
}

async function waitFor<T>(label: string, fn: () => Promise<T | null | undefined | false>, timeoutMs = 45_000): Promise<T | null> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 1000))
  }
  console.log(`  (timed out waiting for ${label})`)
  return null
}

const webhooks = async (policyId: string) =>
  (await sql`SELECT event_type FROM webhooks WHERE policy_id = ${policyId} ORDER BY id`).map((r) => r.event_type as string)

async function main() {
  const relayerAddr = (await api('GET', '/solana/config')).relayer
  console.log('relayer', relayerAddr)
  const mintAuth = await createKeyPairSignerFromBytes(Uint8Array.from(local.mintAuthSecret))
  const merchant = await newSigner()
  const alice = await newSigner() // sponsored checkout, no SOL
  const bob = await newSigner() // deferred first pull -> executor
  const carol = await newSigner() // empty balance -> soft fail
  await airdrop(chain, merchant.address, 1)
  await mintTo(chain, mintAuth, mint, alice.address, 50_000_000n)
  await mintTo(chain, mintAuth, mint, bob.address, 50_000_000n)
  await mintTo(chain, mintAuth, mint, carol.address, 0n)

  // 1. Plan
  const amount = 9_990_000n
  const { prepared: plan } = await prepareSignSubmit('/solana/plans/prepare', {
    merchant: merchant.address,
    amount: amount.toString(),
    periodHours: 1,
    metadataUri: `${RELAYER}/metadata/${merchant.address}/pro-plan`,
  }, merchant)
  const planPda = plan.planPda as string
  const plans = await api('GET', `/solana/merchants/${merchant.address}/plans`)
  check(plans.plans.some((p: any) => p.plan_pda === planPda && p.metadata_plan_id === 'pro-plan'), 'plan published and registered')
  const planView = await api('GET', `/solana/plans/${planPda}?chainId=${chain.chainId}`)
  check(planView.relayerIsPuller && planView.protocolFeeBps === 0 && planView.planId === 'pro-plan', 'plan view: relayer is puller, 0 fee')

  // 2. Sponsored checkout
  const merchantBefore = await tokenBalance(chain, merchant.address, mint)
  const { prepared: co, submitted } = await prepareSignSubmit('/solana/checkout/prepare', { planPda, subscriber: alice.address }, alice)
  const aliceSub = co.subscriptionPda as string
  const merchantAfter = await tokenBalance(chain, merchant.address, mint)
  check(merchantAfter - merchantBefore === amount, `merchant received full ${amount} (no fee)`)
  const aliceSol = (await getRpc(chain).getBalance(alice.address).send()).value
  check(aliceSol === 0n, 'subscriber paid no SOL (fully sponsored)')
  check(submitted.policyId === aliceSub && typeof submitted.txHash === 'string', 'submit returns policyId/txHash for redirect')

  // 3. Policy row + webhook
  const row = await waitFor('alice policy', async () => (await sql`SELECT * FROM policies WHERE id = ${aliceSub}`)[0])
  check(row && row.charge_count === 1 && row.total_spent === amount.toString() && row.plan_id === 'pro-plan', 'policy row created with first charge counted')
  check(row && new Date(row.next_charge_at).getTime() > Date.now() + 50 * 60_000, 'next charge scheduled one period out')
  check((await webhooks(aliceSub)).includes('policy.created'), 'policy.created webhook queued')

  // 4. Subscriber data form (shared endpoint)
  const form = await fetch(`${RELAYER}/subscribers`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ policyId: aliceSub, chainId: chain.chainId, payer: alice.address, merchant: merchant.address, planId: 'pro-plan', planMerchant: merchant.address, formData: { name: 'Alice' } }),
  })
  check(form.status === 201, `subscriber form accepted (${form.status})`)

  // 5. Executor collects a due payment
  const relayerSigner = await createKeyPairSignerFromBytes(Uint8Array.from(local.relayerSecret))
  for (const s of [bob, carol]) {
    await airdrop(chain, s.address, 1)
    const tx = await buildCheckoutTransaction(chain, relayerSigner, { planPda, subscriber: s.address, deferFirstPull: true })
    await sendAndConfirm(chain, (await sign(tx.transaction, s)) as never)
  }
  const bobSub = (await sql`SELECT id FROM policies WHERE payer = ${bob.address}`)[0]?.id
    ?? (await waitFor('bob policy', async () => (await sql`SELECT id FROM policies WHERE payer = ${bob.address}`)[0]?.id))
  const bobCharged = await waitFor('bob charge', async () => (await sql`SELECT * FROM charges WHERE policy_id = ${bobSub} AND status = 'success'`)[0], 60_000)
  check(bobCharged && bobCharged.protocol_fee === '0', 'executor charged due subscription, protocol_fee 0')
  check(bobCharged && (await webhooks(bobSub)).includes('charge.succeeded'), 'charge.succeeded webhook queued')

  // 6. Soft fail
  const carolSub = await waitFor('carol policy', async () => (await sql`SELECT id FROM policies WHERE payer = ${carol.address}`)[0]?.id)
  const carolFail = await waitFor('carol soft-fail', async () => (await sql`SELECT * FROM policies WHERE id = ${carolSub} AND consecutive_failures > 0`)[0], 60_000)
  check(carolFail && (await webhooks(carolSub!)).includes('charge.failed'), 'insufficient balance -> soft fail + charge.failed')

  // 7. Cancel / resume
  await prepareSignSubmit('/solana/subscriptions/cancel/prepare', { subscriptionPda: aliceSub }, alice)
  const cancelled = await waitFor('revoked webhook', async () => (await webhooks(aliceSub)).includes('policy.revoked'))
  check(cancelled, 'cancel -> policy.revoked webhook')
  const view = await api('GET', `/solana/subscriptions/${aliceSub}?chainId=${chain.chainId}`)
  check(view.onchain.cancelled && view.onchain.hasAccess, 'cancelled subscription keeps access through paid period')
  await prepareSignSubmit('/solana/subscriptions/resume/prepare', { subscriptionPda: aliceSub }, alice)
  const resumed = await waitFor('resumed webhook', async () => (await webhooks(aliceSub)).includes('policy.resumed'))
  check(resumed, 'resume -> policy.resumed webhook')

  // 8. Lifetime cap (payer-signed message)
  const issuedAt = new Date().toISOString()
  const msg = capMessage(aliceSub, 50_000_000n, issuedAt)
  const sigBytes = await signBytes(alice.keyPair.privateKey, getUtf8Encoder().encode(msg))
  const sigB58 = getBase58Decoder().decode(sigBytes)
  const cap = await api('POST', `/solana/subscriptions/${aliceSub}/cap`, { chainId: chain.chainId, spendingCap: '50000000', issuedAt, signature: sigB58 })
  check(cap.ok && (await sql`SELECT spending_cap FROM policies WHERE id = ${aliceSub}`)[0].spending_cap === '50000000', 'lifetime cap set via signed message')
  const badCap = await fetch(`${RELAYER}/solana/subscriptions/${aliceSub}/cap`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chainId: chain.chainId, spendingCap: '1', issuedAt, signature: sigB58 }),
  })
  check(badCap.status === 401, 'cap change with mismatched signature rejected')

  // 9. Kill switch
  await prepareSignSubmit('/solana/authority/revoke/prepare', { user: bob.address }, bob)
  const bobAuth = await api('GET', `/solana/subscriptions/${bobSub}?chainId=${chain.chainId}`)
  check(bobAuth.onchain.exists, 'revoke authority leaves subscription account (charges now soft-fail)')

  // Unknown tx is never relayed
  const rogue = await fetch(`${RELAYER}/solana/submit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chainId: chain.chainId, transaction: co.transaction }),
  })
  check(rogue.status === 409 || rogue.status === 400, `submit refuses transactions it did not build/already sent (${rogue.status})`)

  // A transaction fee-paid by someone else (not built by the relayer) is refused
  const imposter = await newSigner()
  await airdrop(chain, imposter.address, 1)
  const forged = await buildCancelTransaction(chain, imposter, { subscriber: alice.address, planPda })
  const forgedRes = await fetch(`${RELAYER}/solana/submit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chainId: chain.chainId, transaction: await sign(forged.transaction, alice) }),
  })
  check(forgedRes.status === 409, `submit refuses transactions not signed by the relayer (${forgedRes.status})`)

  await sql.end()
  console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch(async (e) => {
  console.error(e)
  await sql.end().catch(() => {})
  process.exit(1)
})

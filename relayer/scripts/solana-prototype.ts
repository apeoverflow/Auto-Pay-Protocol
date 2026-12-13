// Prototype: plan → sponsored checkout (init authority + subscribe + first pull)
// → cancel, against a local validator running the real Subscriptions program.
import { generateKeyPairSigner, getBase64Encoder, getTransactionDecoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit'
import { SOLANA_CHAIN_CONFIGS } from '../src/solana/config.js'
import { buildCheckoutTransaction, buildCreatePlanTransaction, buildCancelTransaction } from '../src/solana/transactions.js'
import { sendAndConfirm } from '../src/solana/rpc.js'
import { airdrop, createMockUsdc, mintTo, tokenBalance } from './solana-localnet.js'

async function signWith(wire: string, signer: Awaited<ReturnType<typeof generateKeyPairSigner>>) {
  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire))
  const signed = await partiallySignTransaction([signer.keyPair], tx)
  return getBase64EncodedWireTransaction(signed)
}

async function main() {
  const chain = SOLANA_CHAIN_CONFIGS.solanaDevnet
  chain.solana.rpcUrl = process.env.SOLANA_DEVNET_RPC_URL || 'http://127.0.0.1:8899'
  const relayer = await generateKeyPairSigner()
  const merchant = await generateKeyPairSigner()
  const subscriber = await generateKeyPairSigner()
  await airdrop(chain, relayer.address)
  await airdrop(chain, merchant.address, 1)
  const mint = await createMockUsdc(chain, relayer)
  chain.solana.usdcMint = mint
  await mintTo(chain, relayer, mint, subscriber.address, 100_000_000n)
  console.log('setup ok', { mint })

  const planTx = await buildCreatePlanTransaction(chain, relayer, {
    merchant: merchant.address, amount: 9_990_000n, periodHours: 720, metadataUri: 'https://example.com/m/pro',
  })
  const planRes = await sendAndConfirm(chain, await signWith(planTx.transaction, merchant) as never)
  console.log('plan', planTx.planPda, planRes.signature)

  const co = await buildCheckoutTransaction(chain, relayer, { planPda: planTx.planPda, subscriber: subscriber.address })
  console.log('checkout built', { sub: co.subscriptionPda, init: co.initializesAuthority })
  const coRes = await sendAndConfirm(chain, await signWith(co.transaction, subscriber) as never)
  console.log('checkout sent', coRes.signature)
  console.log('balances', { subscriber: await tokenBalance(chain, subscriber.address, mint), merchant: await tokenBalance(chain, merchant.address, mint) })

  const cancel = await buildCancelTransaction(chain, relayer, { subscriber: subscriber.address, planPda: planTx.planPda })
  const cRes = await sendAndConfirm(chain, await signWith(cancel.transaction, subscriber) as never)
  console.log('cancelled', cRes.signature)
}

main().catch((e) => { console.error(e); process.exit(1) })

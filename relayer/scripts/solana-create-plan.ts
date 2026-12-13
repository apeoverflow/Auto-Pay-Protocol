// Publish an AutoPay plan on Solana from a merchant keypair file.
//
//   npx tsx scripts/solana-create-plan.ts \
//     --relayer https://relayer.example.com \
//     --keypair ~/.config/solana/merchant.json \
//     --amount 9.99 --period-hours 720 \
//     --metadata-uri https://relayer.example.com/metadata/<merchant>/pro-plan \
//     [--chain-id 101] [--destination <treasury>] [--end-ts <unix>] [--decimals 6]
//
// The relayer builds the transaction (it pays the network fee and is added as
// the plan's puller); the merchant signs locally and pays the plan rent
// (~0.0043 SOL, refundable when the plan is closed). Prints the plan PDA used
// for checkout links:  <frontend>/checkout?chain=solana&plan=<planPda>
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  createKeyPairSignerFromBytes,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  getTransactionDecoder,
  partiallySignTransaction,
} from '@solana/kit'

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`)
  if (i !== -1 && process.argv[i + 1]) return process.argv[i + 1]
  if (fallback !== undefined) return fallback
  throw new Error(`Missing --${name}`)
}

function toBaseUnits(amount: string, decimals: number): string {
  if (!/^\d+(\.\d+)?$/.test(amount)) throw new Error('--amount must be a decimal number, e.g. 9.99')
  const [whole, frac = ''] = amount.split('.')
  if (frac.length > decimals) throw new Error(`--amount has more than ${decimals} decimals`)
  return (BigInt(whole) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0')).toString()
}

async function post(base: string, path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = (await res.json()) as Record<string, unknown>
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`)
  return json
}

async function main() {
  const relayer = arg('relayer', process.env.RELAYER_URL ?? 'http://localhost:3001').replace(/\/$/, '')
  const keypairPath = arg('keypair', process.env.MERCHANT_KEYPAIR ?? `${homedir()}/.config/solana/id.json`).replace(/^~/, homedir())
  const decimals = parseInt(arg('decimals', '6'), 10)
  const amount = toBaseUnits(arg('amount'), decimals)
  const periodHours = parseInt(arg('period-hours'), 10)
  const metadataUri = arg('metadata-uri', '')
  const chainIdRaw = arg('chain-id', '')
  const destination = arg('destination', '')
  const endTs = arg('end-ts', '')

  const merchant = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(keypairPath, 'utf8'))))
  console.log(`Merchant: ${merchant.address}`)

  const prepared = await post(relayer, '/solana/plans/prepare', {
    chainId: chainIdRaw ? parseInt(chainIdRaw, 10) : undefined,
    merchant: merchant.address,
    amount,
    periodHours,
    metadataUri,
    destination: destination || undefined,
    endTs: endTs || undefined,
  })

  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(prepared.transaction as string))
  const signed = await partiallySignTransaction([merchant.keyPair], tx)
  const wire = getBase64EncodedWireTransaction(signed)

  const submitted = await post(relayer, '/solana/submit', { chainId: prepared.chainId, transaction: wire })
  console.log(JSON.stringify({
    chainId: prepared.chainId,
    planPda: prepared.planPda,
    planId: prepared.planId,
    amount,
    periodHours,
    signature: submitted.signature,
    explorerUrl: submitted.explorerUrl,
  }, null, 2))
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})

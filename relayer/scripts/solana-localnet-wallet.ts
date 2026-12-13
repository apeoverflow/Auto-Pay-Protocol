// Create a funded local test wallet: writes a solana-keygen style JSON file,
// airdrops SOL (optional) and mints mock USDC from the localnet mint.
//   npx tsx scripts/solana-localnet-wallet.ts <out.json> [usdc=100] [sol=1]
import { readFileSync, writeFileSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import { address, createKeyPairSignerFromBytes } from '@solana/kit'
import { SOLANA_CHAIN_CONFIGS } from '../src/solana/config.js'
import { airdrop, mintTo } from './solana-localnet.js'

const [out, usdc = '100', sol = '1'] = process.argv.slice(2)
if (!out) throw new Error('usage: solana-localnet-wallet.ts <out.json> [usdc] [sol]')
const local = JSON.parse(readFileSync(new URL('./.localnet.json', import.meta.url), 'utf8'))
const chain = SOLANA_CHAIN_CONFIGS.solanaDevnet
chain.solana.rpcUrl = local.rpcUrl
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const secret = [
  ...Buffer.from(privateKey.export({ format: 'jwk' }).d as string, 'base64url'),
  ...Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url'),
]
const signer = await createKeyPairSignerFromBytes(Uint8Array.from(secret))
if (Number(sol) > 0) await airdrop(chain, signer.address, Number(sol))
const mintAuth = await createKeyPairSignerFromBytes(Uint8Array.from(local.mintAuthSecret))
await mintTo(chain, mintAuth, address(local.mint), signer.address, BigInt(Math.round(Number(usdc) * 1e6)))
writeFileSync(out, JSON.stringify(secret))
console.log(signer.address)

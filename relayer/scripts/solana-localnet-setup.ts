// One-time local setup for the Solana E2E: funds a relayer key, creates a
// mock 6-decimal "USDC" mint and prints the env vars the relayer needs.
//
//   solana-test-validator --reset --bpf-program De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44 subscriptions_program.so
//   npx tsx scripts/solana-localnet-setup.ts > .env.solana-local
//
// Writes the generated keys to scripts/.localnet.json (gitignored) for
// solana-e2e.ts. Never use these keys anywhere but a local validator.
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createKeyPairSignerFromBytes } from '@solana/kit'
import { SOLANA_CHAIN_CONFIGS } from '../src/solana/config.js'
import { airdrop, createMockUsdc } from './solana-localnet.js'

export function newSecretKey(): number[] {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const d = Buffer.from(privateKey.export({ format: 'jwk' }).d as string, 'base64url')
  const x = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
  return [...d, ...x]
}

async function main() {
  const rpcUrl = process.env.SOLANA_DEVNET_RPC_URL || 'http://127.0.0.1:8899'
  const chain = SOLANA_CHAIN_CONFIGS.solanaDevnet
  chain.solana.rpcUrl = rpcUrl
  const relayerSecret = newSecretKey()
  const mintAuthSecret = newSecretKey()
  const relayer = await createKeyPairSignerFromBytes(Uint8Array.from(relayerSecret))
  const mintAuth = await createKeyPairSignerFromBytes(Uint8Array.from(mintAuthSecret))
  await airdrop(chain, relayer.address, 50)
  await airdrop(chain, mintAuth.address, 5)
  const mint = await createMockUsdc(chain, mintAuth)
  const out = { rpcUrl, relayerSecret, mintAuthSecret, mint, relayer: relayer.address }
  writeFileSync(new URL('./.localnet.json', import.meta.url), JSON.stringify(out, null, 2))
  process.stdout.write(
    [
      'ENABLED_CHAINS=solanaDevnet',
      `SOLANA_DEVNET_RPC_URL=${rpcUrl}`,
      `SOLANA_DEVNET_PUBLIC_RPC_URL=${rpcUrl}`,
      `SOLANA_DEVNET_USDC_MINT=${mint}`,
      `SOLANA_DEVNET_EXPLORER_SUFFIX='?cluster=custom&customUrl=${encodeURIComponent(rpcUrl)}'`,
      `SOLANA_DEVNET_POLL_INTERVAL_MS=3000`,
      `RELAYER_SOLANA_SECRET_KEY='${JSON.stringify(relayerSecret)}'`,
      '',
    ].join('\n')
  )
  console.error(`relayer ${relayer.address} funded; mock USDC mint ${mint}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})

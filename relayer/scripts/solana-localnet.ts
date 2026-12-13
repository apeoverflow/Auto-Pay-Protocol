// Local test helpers: mock USDC mint, airdrops, minting. Used by the E2E test
// and the merchant demo's localnet mode. Never used against mainnet.

import {
  address,
  generateKeyPairSigner,
  lamports,
  type Address,
  type KeyPairSigner,
} from '@solana/kit'
import { getCreateAccountInstruction } from '@solana-program/system'
import {
  TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getInitializeMint2Instruction,
  getMintToCheckedInstruction,
} from '@solana-program/token'
import type { SolanaChainConfig } from '../src/solana/config.js'
import { buildSendAndConfirm, getRpc } from '../src/solana/rpc.js'
import { sleep } from '../src/utils/sleep.js'

export async function airdrop(chain: SolanaChainConfig, to: Address, sol = 10): Promise<void> {
  const rpc = getRpc(chain)
  const sig = await rpc.requestAirdrop(to, lamports(BigInt(sol * 1e9))).send()
  for (let i = 0; i < 60; i++) {
    const { value } = await rpc.getSignatureStatuses([sig]).send()
    if (value[0]?.confirmationStatus === 'confirmed' || value[0]?.confirmationStatus === 'finalized') return
    await sleep(500)
  }
  throw new Error(`airdrop to ${to} not confirmed`)
}

export async function createMockUsdc(chain: SolanaChainConfig, payer: KeyPairSigner): Promise<Address> {
  const rpc = getRpc(chain)
  const mint = await generateKeyPairSigner()
  const space = 82n
  const rent = await rpc.getMinimumBalanceForRentExemption(space).send()
  await buildSendAndConfirm(chain, payer, [
    getCreateAccountInstruction({ payer, newAccount: mint, lamports: rent, space, programAddress: TOKEN_PROGRAM_ADDRESS }),
    getInitializeMint2Instruction({ mint: mint.address, decimals: 6, mintAuthority: payer.address }),
  ])
  return mint.address
}

export async function mintTo(
  chain: SolanaChainConfig,
  authority: KeyPairSigner,
  mint: Address,
  owner: Address,
  amount: bigint
): Promise<Address> {
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS })
  await buildSendAndConfirm(chain, authority, [
    getCreateAssociatedTokenIdempotentInstruction({ payer: authority, ata, owner, mint }),
    getMintToCheckedInstruction({ mint, token: ata, mintAuthority: authority, amount, decimals: 6 }),
  ])
  return ata
}

export async function tokenBalance(chain: SolanaChainConfig, owner: Address, mint: Address): Promise<bigint> {
  const rpc = getRpc(chain)
  const [ata] = await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS })
  try {
    const { value } = await rpc.getTokenAccountBalance(ata).send()
    return BigInt(value.amount)
  } catch {
    return 0n
  }
}

export { address }

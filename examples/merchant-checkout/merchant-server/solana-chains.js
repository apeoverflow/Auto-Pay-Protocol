// Solana presets for the demo (hand-maintained; chains.js is generated from
// contracts/chains.json and covers EVM chains only).
//
// Solana plans use the official Solana Subscriptions program
// (De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44) through the AutoPay relayer.
// RPC_URL is only used to verify checkout transactions: use a dedicated
// provider (Helius, Triton, QuickNode, ...) in production.
export const SOLANA_PRESETS = {
  solana: {
    kind: 'solana',
    solanaChainId: 101,
    checkoutChain: 'solana',
    rpcUrl: 'https://api.mainnet-beta.solana.com',
    policyManager: 'De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44',
    checkoutUrl: 'https://autopayprotocol.com/checkout',
    blockExplorer: 'https://explorer.solana.com',
    explorerSuffix: '',
  },
  solanaDevnet: {
    kind: 'solana',
    solanaChainId: 103,
    checkoutChain: 'solana-devnet',
    rpcUrl: 'https://api.devnet.solana.com',
    policyManager: 'De1egAFMkMWZSN5rYXRj9CAdheBamobVNubTsi9avR44',
    checkoutUrl: 'https://staging.autopayprotocol.com/checkout',
    blockExplorer: 'https://explorer.solana.com',
    explorerSuffix: '?cluster=devnet',
  },
}

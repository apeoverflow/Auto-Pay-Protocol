import 'dotenv/config'
import express from 'express'
import { verifyWebhook } from '@autopayprotocol/sdk'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { createClient } from '@supabase/supabase-js'

const __dirname = dirname(fileURLToPath(import.meta.url))

// ── Chain presets ──
// Auto-generated from contracts/chains.json — run 'make sync' in contracts/ to update.
// Set CHAIN=base, CHAIN=flowEvm, or CHAIN=baseSepolia to switch everything at once.
// Individual env vars (RPC_URL, POLICY_MANAGER) override the preset.
import { CHAIN_PRESETS as EVM_PRESETS } from './chains.js'
import { SOLANA_PRESETS } from './solana-chains.js'
const CHAIN_PRESETS = { ...EVM_PRESETS, ...SOLANA_PRESETS }

const CHAIN = process.env.CHAIN || 'base'
const preset = CHAIN_PRESETS[CHAIN] || CHAIN_PRESETS.base
// Solana presets (CHAIN=solana | solanaDevnet) use the Solana Subscriptions
// program via the AutoPay relayer: no protocol fee, sponsored network fees.
const IS_SOLANA = preset.kind === 'solana'

// ── Configuration ──
const PORT = process.env.PORT || 3002
const MERCHANT_ADDRESS = (process.env.MERCHANT_ADDRESS || (IS_SOLANA ? '' : '0x2B8b9182c1c3A9bEf4a60951D9B7F49420D12B9B')).trim()
if (IS_SOLANA) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(MERCHANT_ADDRESS)) {
    throw new Error(`MERCHANT_ADDRESS must be a base58 Solana address when CHAIN=${CHAIN}. Got ${JSON.stringify(MERCHANT_ADDRESS)}`)
  }
} else if (!/^0x[a-fA-F0-9]{40}$/.test(MERCHANT_ADDRESS)) {
  throw new Error(`MERCHANT_ADDRESS must be a 0x-prefixed 40-char hex address. Got ${JSON.stringify(MERCHANT_ADDRESS)} — check for stray whitespace, newlines, or quotes in the env value.`)
}
// EVM addresses are case-insensitive (lowercased in URLs); Solana base58 is not.
const MERCHANT_KEY = IS_SOLANA ? MERCHANT_ADDRESS : MERCHANT_ADDRESS.toLowerCase()
const normalizeAddr = (a) => (typeof a === 'string' && a.startsWith('0x') ? a.toLowerCase() : a)
const EXPLORER_SUFFIX = (process.env.EXPLORER_SUFFIX ?? preset.explorerSuffix ?? '').trim()
const SOLANA_CHAIN_ID = preset.solanaChainId
const CHECKOUT_URL = (process.env.CHECKOUT_URL || preset.checkoutUrl).trim()
const BLOCK_EXPLORER = (process.env.BLOCK_EXPLORER || preset.blockExplorer).trim()
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'test-secret-123'
const RELAYER_URL = (process.env.RELAYER_URL || 'http://localhost:3001').trim()
const RPC_URL = (process.env.RPC_URL || preset.rpcUrl).trim()
const POLICY_MANAGER = (process.env.POLICY_MANAGER || preset.policyManager).trim()
// Solana: which checkout `chain` param to use and optional plan PDA allow-list
const SOLANA_PLAN_PDAS = process.env.SOLANA_PLAN_PDAS ? process.env.SOLANA_PLAN_PDAS.split(',').map(s => s.trim()).filter(Boolean) : null
const PLAN_IDS = process.env.PLAN_IDS ? process.env.PLAN_IDS.split(',').map(s => s.trim()).filter(Boolean) : null

// Supabase connection (same DB as relayer, merchant tables)
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://jlafnlrurqqalgvxshgz.supabase.co'
const SUPABASE_KEY = process.env.SUPABASE_KEY || ''
const supabase = SUPABASE_KEY ? createClient(SUPABASE_URL, SUPABASE_KEY) : null

const app = express()

// CORS
app.use((_req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*')
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  next()
})

// Capture raw body for webhook signature verification.
// JSON.stringify(req.body) may not match the original signed payload byte-for-byte,
// so we store the raw buffer and use it for HMAC verification instead.
app.use(express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf.toString('utf-8')
  }
}))
app.use(express.static(join(__dirname, 'public')))

// =====================================================================
//  AUTH MIDDLEWARE — Verifies Supabase JWT from Authorization header
// =====================================================================

async function verifyAuth(req, res, next) {
  const authHeader = req.headers.authorization
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header' })
  }

  const token = authHeader.slice(7)
  if (!supabase) {
    return res.status(500).json({ error: 'Supabase not configured' })
  }

  try {
    const { data: { user }, error } = await supabase.auth.getUser(token)
    if (error || !user) {
      return res.status(401).json({ error: 'Invalid or expired token' })
    }
    req.user = user
    next()
  } catch {
    return res.status(401).json({ error: 'Token verification failed' })
  }
}

// ── GET /api/me — current user info ──
app.get('/api/me', verifyAuth, (req, res) => {
  res.json({ id: req.user.id, email: req.user.email })
})

// ── POST /api/claim-policy — link a policy to the authenticated user ──
app.post('/api/claim-policy', verifyAuth, async (req, res) => {
  const { policy_id, tx_hash } = req.body
  if (!policy_id) {
    return res.status(400).json({ error: 'Missing policy_id' })
  }

  if (!supabase) {
    return res.status(500).json({ error: 'Supabase not configured' })
  }

  // Verify the transaction on-chain first
  if (tx_hash && IS_SOLANA) {
    const check = await verifySolanaSubscription(policy_id, tx_hash)
    if (!check.verified) return res.status(400).json({ error: check.reason })
  } else if (tx_hash) {
    try {
      const rpcRes = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1,
          method: 'eth_getTransactionReceipt',
          params: [tx_hash],
        }),
      })
      const { result: receipt } = await rpcRes.json()
      if (!receipt || receipt.status !== '0x1') {
        return res.status(400).json({ error: 'Transaction not confirmed on-chain' })
      }
    } catch {
      // Non-fatal: allow claim even if RPC is down
      console.log('Warning: could not verify tx on-chain during claim')
    }
  }

  // Check if policy already exists
  const { data: existing } = await supabase
    .from('merchant_subscribers')
    .select('policy_id, user_id')
    .eq('policy_id', policy_id)
    .single()

  if (existing) {
    if (existing.user_id && existing.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Policy already claimed by another user' })
    }
    // Claim it
    await supabase.from('merchant_subscribers')
      .update({ user_id: req.user.id, updated_at: new Date().toISOString() })
      .eq('policy_id', policy_id)
  } else {
    // Webhook hasn't arrived yet — create a placeholder
    await supabase.from('merchant_subscribers').insert({
      policy_id,
      payer_address: '',
      user_id: req.user.id,
      status: 'active',
      access_granted: true,
      charge_amount: '0',
      interval_seconds: 0,
      subscribed_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
  }

  console.log(`🔗 Policy ${policy_id.slice(0, 10)}... claimed by user ${req.user.email}`)
  res.json({ claimed: true })
})

// =====================================================================
//  WEBHOOK HANDLER — This is the core merchant integration logic.
//
//  The AutoPay relayer sends webhooks for subscription lifecycle events.
//  Your backend should update your own database to track subscriber
//  status, grant/revoke access, and handle payment failures.
//
//  Events:
//    policy.created        → New subscriber signed up (first charge already succeeded)
//    charge.succeeded      → Recurring payment received
//    charge.failed         → Payment failed (balance/allowance issue)
//    policy.revoked        → Subscriber cancelled
//    policy.cancelled_by_failure → Auto-cancelled after 3 consecutive failures
//    policy.completed      → Spending cap reached (subscription naturally finished)
// =====================================================================

app.post('/webhook', async (req, res) => {
  const timestamp = req.headers['x-autopay-timestamp']

  console.log(`\n📨 Webhook received at ${timestamp}`)

  // Step 1: Verify webhook signature using @autopayprotocol/sdk
  // IMPORTANT: Use the raw body (req.rawBody) for signature verification,
  // NOT JSON.stringify(req.body). The JSON round-trip (parse → stringify)
  // can produce a different string than the original signed payload.
  let event, data
  if (WEBHOOK_SECRET) {
    try {
      const payload = req.rawBody || JSON.stringify(req.body)
      const signature = req.headers['x-autopay-signature']
      console.log(`   rawBody available: ${!!req.rawBody}, payload length: ${payload.length}, sig: ${signature?.slice(0, 16)}...`)
      const verified = verifyWebhook(payload, signature, WEBHOOK_SECRET)
      event = verified.type
      data = verified.data
      console.log('✓ Signature verified')
    } catch (err) {
      const payload = req.rawBody || JSON.stringify(req.body)
      console.log(`⚠️  Invalid signature — rejecting (${err.message})`)
      console.log(`   rawBody available: ${!!req.rawBody}, payload length: ${payload.length}`)
      console.log(`   payload preview: ${payload.slice(0, 80)}...`)
      return res.status(401).json({ error: err.message })
    }
  } else {
    // No secret configured — parse without verification (dev only)
    event = req.body.event
    data = req.body.data
  }

  console.log(`📥 Event: ${event}`)

  // Step 2: Handle each event type
  try {
    switch (event) {

      // ── New subscriber ──
      // First charge already succeeded within createPolicy().
      // Create a record and grant access immediately.
      case 'policy.created': {
        console.log(`🆕 New subscriber: ${data.payer} (${Number(data.chargeAmount) / 1e6} USDC)`)

        if (supabase) {
          // Check if a placeholder already exists (from claim-policy)
          const { data: existingRow } = await supabase
            .from('merchant_subscribers')
            .select('user_id')
            .eq('policy_id', data.policyId)
            .single()

          const upsertData = {
            policy_id: data.policyId,
            payer_address: normalizeAddr(data.payer),
            plan_id: data.metadataUrl || null,
            status: 'active',
            access_granted: true,
            charge_amount: data.chargeAmount,
            interval_seconds: data.interval,
            total_charges: 1,
            total_paid: data.chargeAmount,
            last_charge_at: new Date().toISOString(),
            next_charge_expected_at: new Date(Date.now() + data.interval * 1000).toISOString(),
            consecutive_failures: 0,
            subscribed_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }

          // Preserve user_id if already claimed
          if (existingRow?.user_id) {
            upsertData.user_id = existingRow.user_id
          }

          await supabase.from('merchant_subscribers').upsert(upsertData, { onConflict: 'policy_id' })
        }
        break
      }

      // ── Recurring charge succeeded ──
      // Update charge count, reset failures, extend access.
      case 'charge.succeeded': {
        const amount = Number(data.amount) / 1e6
        console.log(`✅ Payment received: ${amount} USDC from ${data.payer}`)

        if (supabase) {
          // Fetch current record to increment counters
          const { data: sub } = await supabase
            .from('merchant_subscribers')
            .select('total_charges, total_paid, interval_seconds, status')
            .eq('policy_id', data.policyId)
            .single()

          if (sub) {
            // Skip if policy was already cancelled/expired — prevents race condition
            // where a final charge webhook arrives after the revocation webhook
            if (sub.status === 'cancelled' || sub.status === 'expired') {
              console.log(`⏭️  Skipping charge update for ${data.policyId} — already ${sub.status}`)
              break
            }
            const newTotal = BigInt(sub.total_paid) + BigInt(data.amount)
            await supabase.from('merchant_subscribers')
              .update({
                status: 'active',
                access_granted: true,
                total_charges: sub.total_charges + 1,
                total_paid: newTotal.toString(),
                last_charge_at: new Date().toISOString(),
                next_charge_expected_at: new Date(Date.now() + sub.interval_seconds * 1000).toISOString(),
                consecutive_failures: 0,
                last_failure_reason: null,
                updated_at: new Date().toISOString(),
              })
              .eq('policy_id', data.policyId)
              .not('status', 'in', '("cancelled","expired")')
          }
        }
        break
      }

      // ── Charge failed ──
      // User may have insufficient balance or revoked allowance.
      // Increment failure count. Consider a grace period before revoking access.
      case 'charge.failed': {
        console.log(`❌ Payment failed for ${data.policyId}: ${data.reason}`)

        if (supabase) {
          const { data: sub } = await supabase
            .from('merchant_subscribers')
            .select('consecutive_failures, status')
            .eq('policy_id', data.policyId)
            .single()

          if (sub) {
            // Skip if policy was already cancelled/expired — prevents race condition
            if (sub.status === 'cancelled' || sub.status === 'expired') {
              console.log(`⏭️  Skipping failure update for ${data.policyId} — already ${sub.status}`)
              break
            }
            const failures = sub.consecutive_failures + 1
            // Grace period: revoke access after 2+ consecutive failures
            const revokeAccess = failures >= 2

            await supabase.from('merchant_subscribers')
              .update({
                status: 'past_due',
                access_granted: !revokeAccess,
                consecutive_failures: failures,
                last_failure_reason: data.reason || 'Unknown',
                updated_at: new Date().toISOString(),
              })
              .eq('policy_id', data.policyId)
              .not('status', 'in', '("cancelled","expired")')

            if (revokeAccess) {
              console.log(`🔒 Access revoked for ${data.policyId} after ${failures} failures`)
            }
          }
        }
        break
      }

      // ── Subscriber cancelled ──
      // User voluntarily cancelled. Revoke access immediately
      // (or at end of billing period — your choice).
      // If the event carries endTime in the future (Solana: cancellation takes
      // effect at the end of the paid period), access continues until then;
      // cancelled_at records when access ends.
      case 'policy.revoked': {
        const endMs = data.endTime ? Number(data.endTime) * 1000 : Date.now()
        const stillPaid = endMs > Date.now()
        console.log(`🚫 Subscription cancelled: ${data.payer}${stillPaid ? ` (access until ${new Date(endMs).toISOString()})` : ''}`)

        if (supabase) {
          await supabase.from('merchant_subscribers')
            .update({
              status: 'cancelled',
              access_granted: stillPaid,
              cancelled_at: new Date(endMs).toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq('policy_id', data.policyId)
        }
        break
      }

      // ── Cancellation undone (Solana: subscriber resumed before period end) ──
      case 'policy.resumed': {
        console.log(`🔁 Subscription resumed: ${data.payer}`)

        if (supabase) {
          await supabase.from('merchant_subscribers')
            .update({
              status: 'active',
              access_granted: true,
              cancelled_at: null,
              updated_at: new Date().toISOString(),
            })
            .eq('policy_id', data.policyId)
        }
        break
      }

      // ── Auto-cancelled after repeated failures ──
      // The relayer cancelled the policy after 3 consecutive charge failures.
      case 'policy.cancelled_by_failure': {
        console.log(`💀 Auto-cancelled: ${data.policyId} (${data.consecutiveFailures} failures)`)

        if (supabase) {
          await supabase.from('merchant_subscribers')
            .update({
              status: 'expired',
              access_granted: false,
              cancelled_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq('policy_id', data.policyId)
        }
        break
      }

      // ── Spending cap reached ──
      // The subscription fulfilled its full spending cap. No more charges possible.
      // Revoke access (or offer renewal — your choice).
      case 'policy.completed': {
        console.log(`🏁 Subscription completed (spending cap reached): ${data.policyId}`)

        if (supabase) {
          await supabase.from('merchant_subscribers')
            .update({
              status: 'completed',
              access_granted: false,
              cancelled_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq('policy_id', data.policyId)
        }
        break
      }

      default:
        console.log(`❓ Unknown event: ${event}`)
    }
  } catch (err) {
    console.error('Webhook handler error:', err.message)
    // Still return 200 so the relayer doesn't retry
  }

  res.json({ received: true })
})

// A cancelled subscription keeps access until `cancelled_at` (end of paid period).
function effectiveAccess(sub) {
  if (sub.status === 'cancelled') return !!sub.cancelled_at && new Date(sub.cancelled_at).getTime() > Date.now()
  return !!sub.access_granted
}

// =====================================================================
//  ACCESS CHECK API — Used by the frontend to gate content.
//
//  In production, you'd check a session/JWT, not a policy_id query param.
//  This demo uses policy_id for simplicity.
// =====================================================================

app.get('/api/check-access', async (req, res) => {
  const { policy_id } = req.query

  if (!supabase) {
    return res.json({ access: false, reason: 'Database not configured' })
  }

  // If Bearer token provided, look up by user_id
  const authHeader = req.headers.authorization
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const token = authHeader.slice(7)
      const { data: { user }, error } = await supabase.auth.getUser(token)
      if (!error && user) {
        // Fetch the most recent subscription for this user (regardless of status)
        const { data: sub } = await supabase
          .from('merchant_subscribers')
          .select('policy_id, status, access_granted, cancelled_at, payer_address, plan_id, total_charges, last_charge_at, next_charge_expected_at')
          .eq('user_id', user.id)
          .order('subscribed_at', { ascending: false })
          .limit(1)
          .single()

        if (sub) {
          const access = effectiveAccess(sub)
          return res.json({
            access,
            status: sub.status,
            reason: access ? undefined : sub.status,
            accessUntil: sub.status === 'cancelled' ? sub.cancelled_at : undefined,
            subscriber: sub.payer_address,
            plan: sub.plan_id,
            policyId: sub.policy_id,
            totalCharges: sub.total_charges,
            lastCharge: sub.last_charge_at,
            nextCharge: sub.next_charge_expected_at,
          })
        }

        return res.json({ access: false, reason: 'No active subscription for this account' })
      }
    } catch {
      // Fall through to policy_id lookup
    }
  }

  // Fallback: look up by policy_id (legacy / backward compat)
  if (!policy_id) {
    return res.json({ access: false, reason: 'No subscription' })
  }

  const { data: sub } = await supabase
    .from('merchant_subscribers')
    .select('status, access_granted, cancelled_at, payer_address, plan_id, total_charges, last_charge_at, next_charge_expected_at')
    .eq('policy_id', policy_id)
    .single()

  if (!sub) {
    return res.json({ access: false, reason: 'Subscription not found' })
  }

  return res.json({
    access: effectiveAccess(sub),
    status: sub.status,
    subscriber: sub.payer_address,
    plan: sub.plan_id,
    totalCharges: sub.total_charges,
    lastCharge: sub.last_charge_at,
    nextCharge: sub.next_charge_expected_at,
  })
})

// =====================================================================
//  EXISTING ROUTES (plans, checkout, verification)
// =====================================================================

// ── Plans endpoint ──
app.get('/api/plans', async (_req, res) => {
  if (IS_SOLANA) return solanaPlans(res)
  try {
    // Use the merchant-specific endpoint with status=active to only get published plans
    const plansUrl = `${RELAYER_URL}/merchants/${MERCHANT_ADDRESS}/plans?status=active`
    const listRes = await fetch(plansUrl)
    if (!listRes.ok) {
      // Surface the relayer's actual error body so we don't lose the diagnostic
      const body = await listRes.text().catch(() => '')
      throw new Error(`Relayer returned ${listRes.status} for ${plansUrl} — body: ${body || '(empty)'}`)
    }
    let merchantPlans = await listRes.json()

    // Optionally filter to specific plan IDs (set PLAN_IDS env var)
    if (PLAN_IDS) {
      merchantPlans = merchantPlans.filter((p) => PLAN_IDS.includes(p.id))
    }

    const plans = await Promise.all(
      merchantPlans.map(async (entry) => {
        const metaRes = await fetch(`${RELAYER_URL}/metadata/${MERCHANT_KEY}/${entry.id}`)
        if (!metaRes.ok) return null
        const metadata = await metaRes.json()
        return {
          id: entry.id,
          metadata,
          metadataUrl: `${RELAYER_URL}/metadata/${MERCHANT_KEY}/${entry.id}`,
          ipfsMetadataUrl: entry.ipfsMetadataUrl || null,
        }
      })
    )

    res.json(plans.filter(Boolean))
  } catch (err) {
    console.error('Failed to fetch plans:', err.message)
    res.status(502).json({ error: 'Failed to fetch plans', details: err.message })
  }
})

// ── Config endpoint ──
app.get('/api/config', (_req, res) => {
  res.json({
    merchantAddress: MERCHANT_ADDRESS,
    checkoutUrl: CHECKOUT_URL,
    relayerUrl: RELAYER_URL,
    blockExplorer: BLOCK_EXPLORER,
    explorerSuffix: EXPLORER_SUFFIX,
    chain: CHAIN,
    solana: IS_SOLANA ? { checkoutChain: preset.checkoutChain, chainId: SOLANA_CHAIN_ID } : null,
  })
})

// ── Solana: plans are on-chain Plan accounts registered with the relayer ──
// Price and period come from the chain; metadata (name, features, branding)
// from the plan's metadata URI (typically ${RELAYER_URL}/metadata/<merchant>/<id>).
async function solanaPlans(res) {
  try {
    const listRes = await fetch(`${RELAYER_URL}/solana/merchants/${MERCHANT_ADDRESS}/plans`)
    if (!listRes.ok) throw new Error(`Relayer returned ${listRes.status}: ${await listRes.text().catch(() => '')}`)
    let { plans } = await listRes.json()
    plans = plans.filter((p) => p.status === 'active' && p.chain_id === SOLANA_CHAIN_ID)
    if (SOLANA_PLAN_PDAS) plans = plans.filter((p) => SOLANA_PLAN_PDAS.includes(p.plan_pda))
    if (PLAN_IDS) plans = plans.filter((p) => PLAN_IDS.includes(p.metadata_plan_id))

    const out = await Promise.all(plans.map(async (p) => {
      let metadata = null
      if (p.metadata_uri) {
        try {
          const r = await fetch(p.metadata_uri)
          if (r.ok) metadata = await r.json()
        } catch { /* fall through */ }
      }
      metadata = metadata || { plan: { name: p.metadata_plan_id || 'Subscription', features: [] }, merchant: {}, display: {} }
      // On-chain terms are authoritative for display
      metadata.billing = {
        ...(metadata.billing || {}),
        amount: (Number(p.amount) / 1e6).toString(),
        currency: 'USDC',
        interval: Number(p.period_hours) * 3600,
      }
      return {
        id: p.metadata_plan_id || p.plan_pda,
        planPda: p.plan_pda,
        metadata,
        metadataUrl: p.metadata_uri,
      }
    }))
    res.json(out)
  } catch (err) {
    console.error('Failed to fetch Solana plans:', err.message)
    res.status(502).json({ error: 'Failed to fetch plans', details: err.message })
  }
}

// ── Solana: verify a subscription + checkout transaction ──
// 1. The transaction succeeded on-chain and touched the subscription account
//    (checked directly against a Solana RPC).
// 2. The subscription belongs to one of this merchant's plans and is live
//    (relayer's on-chain view).
async function verifySolanaSubscription(policyId, signature) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(policyId)) return { verified: false, reason: 'Invalid subscription address' }
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) return { verified: false, reason: 'Invalid transaction signature' }
  try {
    const rpcRes = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'getTransaction',
        params: [signature, { encoding: 'json', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }],
      }),
    })
    const { result: tx } = await rpcRes.json()
    if (!tx) return { verified: false, reason: 'Transaction not found' }
    if (tx.meta?.err) return { verified: false, reason: 'Transaction failed' }
    const keys = [
      ...(tx.transaction?.message?.accountKeys || []),
      ...(tx.meta?.loadedAddresses?.writable || []),
      ...(tx.meta?.loadedAddresses?.readonly || []),
    ]
    if (!keys.includes(policyId)) return { verified: false, reason: 'Subscription not found in transaction' }

    const subRes = await fetch(`${RELAYER_URL}/solana/subscriptions/${policyId}?chainId=${SOLANA_CHAIN_ID}`)
    if (!subRes.ok) return { verified: false, reason: 'Subscription not found' }
    const { subscription, onchain } = await subRes.json()
    if (!onchain?.exists) return { verified: false, reason: 'Subscription account does not exist' }
    if (subscription && subscription.merchant !== MERCHANT_ADDRESS) return { verified: false, reason: 'Subscription is for a different merchant' }
    if (!subscription) {
      // Not indexed yet: confirm the plan belongs to this merchant
      const planRes = await fetch(`${RELAYER_URL}/solana/plans/${onchain.planPda}?chainId=${SOLANA_CHAIN_ID}`)
      const plan = planRes.ok ? await planRes.json() : null
      if (!plan || plan.merchant !== MERCHANT_ADDRESS) return { verified: false, reason: 'Subscription is for a different merchant' }
    }
    if (!onchain.hasAccess) return { verified: false, reason: 'Subscription is not paid up' }
    return { verified: true }
  } catch (err) {
    return { verified: false, reason: `Verification request failed: ${err.message}` }
  }
}

// ── Verify policy on-chain ──
app.get('/api/verify-policy', async (req, res) => {
  const { policy_id, tx_hash } = req.query

  if (!policy_id || !tx_hash) {
    return res.status(400).json({ verified: false, reason: 'Missing policy_id or tx_hash' })
  }

  if (IS_SOLANA) {
    const result = await verifySolanaSubscription(policy_id, tx_hash)
    if (result.verified) console.log(`✅ Solana subscription verified: ${policy_id}`)
    return res.json(result)
  }

  try {
    const rpcRes = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1,
        method: 'eth_getTransactionReceipt',
        params: [tx_hash],
      }),
    })
    const { result: receipt } = await rpcRes.json()

    if (!receipt) return res.json({ verified: false, reason: 'Transaction not found' })
    if (receipt.status !== '0x1') return res.json({ verified: false, reason: 'Transaction reverted' })

    const policyManagerLogs = receipt.logs.filter(
      (log) => log.address.toLowerCase() === POLICY_MANAGER.toLowerCase()
    )
    if (policyManagerLogs.length === 0) {
      return res.json({ verified: false, reason: 'No PolicyManager events in transaction' })
    }

    const policyIdNormalized = policy_id.toLowerCase()
    const matchingLog = policyManagerLogs.find((log) =>
      log.topics.some((topic) => topic.toLowerCase() === policyIdNormalized)
    )
    if (!matchingLog) {
      return res.json({ verified: false, reason: 'Policy ID not found in transaction logs' })
    }

    console.log(`✅ Policy verified on-chain: ${policy_id}`)
    res.json({ verified: true })
  } catch (err) {
    console.error('Verification failed:', err.message)
    res.status(500).json({ verified: false, reason: 'Verification request failed' })
  }
})

// ── Static pages ──
app.get('/login', (_req, res) => res.sendFile(join(__dirname, 'public', 'login.html')))
app.get('/success', (_req, res) => res.sendFile(join(__dirname, 'public', 'success.html')))
app.get('/cancel', (_req, res) => res.sendFile(join(__dirname, 'public', 'cancel.html')))
app.get('/content', (_req, res) => res.sendFile(join(__dirname, 'public', 'content.html')))
app.get('/', (_req, res) => res.sendFile(join(__dirname, 'public', 'index.html')))

// ── Start ──
app.listen(PORT, () => {
  console.log(`
  AutoPay Merchant Server (Demo)
  ──────────────────────────────
  Chain:    ${CHAIN}
  Home:     http://localhost:${PORT}
  Merchant: ${MERCHANT_ADDRESS}
  Checkout: ${CHECKOUT_URL}
  Relayer:  ${RELAYER_URL}
  RPC:      ${RPC_URL}
  ${IS_SOLANA ? 'Program' : 'Contract'}: ${POLICY_MANAGER}
  Supabase: ${supabase ? 'Connected' : 'Not configured (set SUPABASE_KEY)'}
  `)
})

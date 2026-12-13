// Checkout for AutoPay on Solana.
//
//   /checkout?chain=solana&plan=<planPda>&success_url=...&cancel_url=...[&fields=email:r]
//
// Price and billing period come from the on-chain Plan account (via the
// relayer), never from the URL. The subscriber needs USDC only: the relayer
// pays network fees and account rent. AutoPay takes no fee on Solana.
import * as React from 'react'
import bs58 from 'bs58'
import { Loader2, ShieldCheck, Wallet } from 'lucide-react'
import { LoadingStep, ErrorStep, PlanSummary, SuccessStep, SubscriberInfoStep } from '../components/checkout'
import { fieldsFromMetadataCheckout, type CheckoutField, type CheckoutMetadata, type SubscriberFieldKey } from '../types/checkout'
import { submitSubscriberData } from '../lib/relayer'
import { formatIntervalLabel } from '../lib/utils'
import {
  connectWallet,
  getSolanaWallets,
  onSolanaWalletsChanged,
  signMessage,
  signTransaction,
  type SolanaWallet,
  type SolanaWalletAccount,
} from '../lib/solana/wallet'
import { capMessage, solanaApi, solanaChainIdFromParam, type SolanaPlanView, type SubmitResult } from '../lib/solana/api'
import logoUrl from '../assets/Autopay-full.svg'

type Step = 'loading' | 'error' | 'plan_summary' | 'subscriber_info' | 'connect' | 'confirm' | 'processing' | 'success'

const FIELD_KEYS: SubscriberFieldKey[] = ['email', 'name', 'discord', 'telegram', 'twitter', 'mobile']

function parseFields(raw: string | null): CheckoutField[] | undefined {
  if (!raw) return undefined
  const out: CheckoutField[] = []
  for (const part of raw.split(',')) {
    const [key, flag] = part.trim().split(':')
    if (FIELD_KEYS.includes(key as SubscriberFieldKey)) out.push({ key: key as SubscriberFieldKey, required: flag === 'r' })
  }
  return out.length ? out : undefined
}

function validUrl(v: string | null): v is string {
  if (!v) return false
  try {
    const u = new URL(v)
    return u.protocol === 'https:' || u.protocol === 'http:'
  } catch {
    return false
  }
}

/** base units (6 decimals) -> "9.99" */
function toUsdc(amount: string, decimals = 6): string {
  const v = BigInt(amount)
  const whole = v / 10n ** BigInt(decimals)
  const frac = (v % 10n ** BigInt(decimals)).toString().padStart(decimals, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : whole.toString()
}

function fromUsdc(value: string, decimals = 6): bigint | null {
  if (!/^\d+(\.\d+)?$/.test(value.trim())) return null
  const [w, f = ''] = value.trim().split('.')
  if (f.length > decimals) return null
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, '0') || '0')
}

function short(a: string) {
  return `${a.slice(0, 4)}…${a.slice(-4)}`
}

export function SolanaCheckoutPage() {
  const search = React.useMemo(() => new URLSearchParams(typeof window === 'undefined' ? '' : window.location.search), [])
  const chainId = solanaChainIdFromParam(search.get('chain'))
  const planPda = search.get('plan')
  const successUrl = search.get('success_url')
  const cancelUrl = search.get('cancel_url') ?? '/'
  const urlFields = parseFields(search.get('fields'))

  const [step, setStep] = React.useState<Step>('loading')
  const [error, setError] = React.useState<string | null>(null)
  const [plan, setPlan] = React.useState<SolanaPlanView | null>(null)
  const [metadata, setMetadata] = React.useState<CheckoutMetadata | null>(null)
  const [formData, setFormData] = React.useState<Record<string, string> | null>(null)
  const [wallets, setWallets] = React.useState<SolanaWallet[]>([])
  const [wallet, setWallet] = React.useState<SolanaWallet | null>(null)
  const [account, setAccount] = React.useState<SolanaWalletAccount | null>(null)
  const [cap, setCap] = React.useState('')
  const [busy, setBusy] = React.useState<string | null>(null)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const [result, setResult] = React.useState<SubmitResult | null>(null)

  const fields = urlFields ?? fieldsFromMetadataCheckout(metadata?.checkout)

  // Load plan (on-chain terms) + display metadata
  React.useEffect(() => {
    const fail = (m: string) => {
      setError(m)
      setStep('error')
    }
    if (chainId === null || !planPda) return fail('Missing or invalid parameters: chain and plan are required')
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(planPda)) return fail('Invalid plan address')
    if (!validUrl(successUrl) || !validUrl(cancelUrl)) return fail('success_url and cancel_url must be valid URLs')
    ;(async () => {
      try {
        const p = await solanaApi.plan(planPda, chainId)
        if (p.status !== 'active') return fail('This plan is no longer accepting subscribers')
        if (!p.relayerIsPuller) return fail('This plan is not set up for AutoPay')
        setPlan(p)
        let md: CheckoutMetadata | null = null
        if (p.metadataUri) {
          try {
            const r = await fetch(p.metadataUri)
            if (r.ok) md = await r.json()
          } catch {
            /* fall back below */
          }
        }
        setMetadata(
          md?.plan?.name
            ? md
            : ({ version: '1.0', plan: { name: 'Subscription', description: '' }, merchant: { name: short(p.merchant) } } as unknown as CheckoutMetadata)
        )
        setStep('plan_summary')
      } catch (e) {
        fail(e instanceof Error ? e.message : 'Failed to load plan')
      }
    })()
  }, [chainId, planPda, successUrl, cancelUrl])

  React.useEffect(() => {
    setWallets(getSolanaWallets())
    return onSolanaWalletsChanged(setWallets)
  }, [])

  const amountUsdc = plan ? toUsdc(plan.amount) : '0'
  const interval = plan?.intervalSeconds ?? 0

  const afterSummary = () => setStep(fields && fields.length && !formData ? 'subscriber_info' : account ? 'confirm' : 'connect')

  const handleConnect = async (w: SolanaWallet) => {
    setActionError(null)
    setBusy(`Connecting ${w.name}…`)
    try {
      const acct = await connectWallet(w)
      setWallet(w)
      setAccount(acct)
      setStep('confirm')
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Connection rejected')
    } finally {
      setBusy(null)
    }
  }

  const handleSubscribe = async () => {
    if (!plan || !wallet || !account || chainId === null) return
    setActionError(null)
    const capBase = cap.trim() ? fromUsdc(cap) : null
    if (cap.trim() && (capBase === null || capBase < BigInt(plan.amount))) {
      setActionError('Spending cap must be a USDC amount of at least one payment')
      return
    }
    try {
      setStep('processing')
      setBusy('Preparing transaction…')
      const prepared = await solanaApi.prepareCheckout(chainId, plan.planPda, account.address)
      setBusy('Approve in your wallet…')
      const signed = await signTransaction(wallet, account, prepared.transaction, chainId)
      setBusy('Confirming on Solana…')
      const submitted = await solanaApi.submit(chainId, signed)
      const subscriptionPda = submitted.subscriptionPda ?? prepared.subscriptionPda

      if (formData) {
        submitSubscriberData({
          policyId: subscriptionPda,
          chainId,
          payer: account.address,
          merchant: plan.merchant,
          planId: plan.planId ?? undefined,
          planMerchant: plan.planMerchant ?? undefined,
          formData,
        }).catch(() => {})
      }

      if (capBase !== null) {
        // Off-chain lifetime cap enforced by the relayer (the program caps per period only)
        try {
          setBusy('Sign to set your spending cap…')
          const issuedAt = new Date().toISOString()
          const sig = await signMessage(wallet, account, capMessage(subscriptionPda, capBase, issuedAt))
          await solanaApi.setCap(chainId, subscriptionPda, capBase.toString(), issuedAt, bs58.encode(sig))
        } catch {
          /* subscription is active regardless; cap can be set later */
        }
      }
      setResult({ ...submitted, subscriptionPda })
      setStep('success')
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Subscription failed'
      setActionError(/reject|denied|cancel/i.test(msg) ? 'Request rejected in wallet' : msg)
      setStep('confirm')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <div className="w-full max-w-lg">
        <div className="bg-card rounded-2xl shadow-lg shadow-black/5 border border-border p-6">
          <div className="flex items-center justify-between mb-6">
            <img src={logoUrl} alt="AutoPay" className="h-7 w-auto brightness-0 opacity-50" />
            {account && (
              <span className="text-[10px] px-2 py-0.5 rounded-full border border-border text-muted-foreground" title={account.address}>
                {wallet?.name} · {short(account.address)}
              </span>
            )}
          </div>

          {step === 'loading' && <LoadingStep />}
          {step === 'error' && <ErrorStep message={error ?? 'Something went wrong'} cancelUrl={cancelUrl} />}
          {step === 'plan_summary' && metadata && plan && (
            <PlanSummary
              metadata={metadata}
              metadataUrl={plan.metadataUri || window.location.href}
              amount={amountUsdc}
              interval={interval}
              onContinue={afterSummary}
              cancelUrl={cancelUrl}
            />
          )}
          {step === 'subscriber_info' && fields && (
            <SubscriberInfoStep
              fields={fields}
              onContinue={(d) => {
                setFormData(d)
                setStep(account ? 'confirm' : 'connect')
              }}
              cancelUrl={cancelUrl}
            />
          )}

          {step === 'connect' && (
            <div>
              <h2 className="text-lg font-semibold mb-1">Connect a Solana wallet</h2>
              <p className="text-sm text-muted-foreground mb-4">You only need USDC. Network fees are covered for you.</p>
              {wallets.length === 0 ? (
                <div className="rounded-xl border border-border p-4 text-sm text-muted-foreground">
                  No Solana wallet detected. Install Phantom, Solflare or Backpack, then reload this page.
                </div>
              ) : (
                <div className="space-y-2">
                  {wallets.map((w) => (
                    <button
                      key={w.name}
                      onClick={() => handleConnect(w)}
                      disabled={!!busy}
                      className="w-full flex items-center gap-3 rounded-xl border border-border px-4 py-3 hover:bg-muted transition-colors disabled:opacity-50"
                    >
                      {w.icon ? <img src={w.icon} alt="" className="w-6 h-6 rounded" /> : <Wallet className="w-6 h-6" />}
                      <span className="font-medium">{w.name}</span>
                    </button>
                  ))}
                </div>
              )}
              {busy && <p className="text-xs text-muted-foreground mt-3">{busy}</p>}
              {actionError && <p className="text-xs text-red-500 mt-3">{actionError}</p>}
              <a href={cancelUrl} className="block text-center text-xs text-muted-foreground mt-4 hover:underline">Cancel</a>
            </div>
          )}

          {step === 'confirm' && plan && metadata && account && (
            <div>
              <h2 className="text-lg font-semibold mb-4">Confirm subscription</h2>
              <div className="rounded-xl border border-border p-4 space-y-2 text-sm mb-4">
                <Row label="Plan" value={metadata.plan.name} />
                <Row label="Price" value={`$${amountUsdc} USDC / ${formatIntervalLabel(interval)}`} />
                <Row label="Due today" value={`$${amountUsdc} USDC`} />
                <Row label="Merchant" value={short(plan.merchant)} />
                <Row label="AutoPay fee" value="None" />
                <Row label="Network fees" value="Covered" />
              </div>
              <label className="block text-xs text-muted-foreground mb-1">Lifetime spending cap (optional, USDC)</label>
              <input
                value={cap}
                onChange={(e) => setCap(e.target.value)}
                placeholder="Unlimited"
                inputMode="decimal"
                className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm mb-3"
              />
              <div className="flex items-start gap-2 text-xs text-muted-foreground mb-4">
                <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  Charges can never exceed ${amountUsdc} per {formatIntervalLabel(interval)} (enforced on-chain by the Solana Subscriptions program). Cancel any time; you keep access until the end of the paid period.
                </span>
              </div>
              {actionError && <p className="text-xs text-red-500 mb-3">{actionError}</p>}
              <button
                onClick={handleSubscribe}
                className="w-full rounded-xl bg-primary text-primary-foreground py-3 font-medium hover:opacity-90"
              >
                Subscribe for ${amountUsdc}
              </button>
              <a href={cancelUrl} className="block text-center text-xs text-muted-foreground mt-4 hover:underline">Cancel</a>
            </div>
          )}

          {step === 'processing' && (
            <div className="text-center py-10">
              <Loader2 className="w-8 h-8 animate-spin mx-auto mb-3 text-primary" />
              <p className="text-sm text-muted-foreground">{busy ?? 'Processing…'}</p>
            </div>
          )}

          {step === 'success' && result && metadata && successUrl && (
            <SuccessStep
              metadata={metadata}
              policyId={result.subscriptionPda!}
              txHash={result.signature}
              amount={amountUsdc}
              interval={interval}
              successUrl={successUrl}
              explorerUrl={result.explorerUrl}
              extraParams={{ chain: search.get('chain') ?? 'solana', chain_id: String(chainId) }}
            />
          )}
        </div>
        <p className="text-center text-[10px] text-muted-foreground mt-4">
          Powered by AutoPay Protocol · Non-custodial · {chainId === 101 ? 'Solana' : 'Solana Devnet'}
        </p>
      </div>
    </div>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-medium">{value}</span>
    </div>
  )
}

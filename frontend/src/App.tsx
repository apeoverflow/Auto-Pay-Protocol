import { Component, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { SolanaCheckoutPage } from './pages/SolanaCheckoutPage'
import { isSolanaCheckoutUrl } from './lib/solana/api'

import { SpeedInsights } from '@vercel/speed-insights/react'

/* RAINBOWKIT: was import { useConnectModal } from '@rainbow-me/rainbowkit' */
import { useConnectModal } from './contexts/ConnectModalContext'
import { useAuth, useWallet, useRoute } from './hooks'
import { useTerms } from './contexts/TermsContext'
import type { Route } from './hooks/useRoute'
import { getRouteLayout, navItemToRoute, routeToNavItem } from './hooks/useRoute'
import type { NavItem } from './components/layout/Sidebar'
import { DashboardLayout } from './components/layout'
import {
  DashboardPage,
  SubscriptionsPage,
  ActivityPage,
  SettingsPage,
  DemoPage,
  BridgePage,
  DocsPage,
  CheckoutPage,
  LandingPage,
  TermsPage,
  PrivacyPage,
  LeaderboardPage,
  PaymentsPage,
  EmailVerifiedPage,
  NotificationsOffPage,
} from './pages'
import { TermsAcceptanceModal } from './components/shared/TermsAcceptanceModal'
import {
  MerchantOverviewPage,
  MerchantPlansPage,
  MerchantPlanEditorPage,
  MerchantReceiptsPage,
  MerchantReportsPage,
  MerchantSubscribersPage,
  MerchantSettingsPage,
} from './pages/merchant'
import { AdminFeesPage } from './pages/admin/AdminFeesPage'
import { MerchantRegistrationGate } from './components/merchant/MerchantRegistrationGate'
import { LoadingView } from './views'
import { SEOHead } from './components/SEOHead'

interface ErrorBoundaryState {
  hasError: boolean
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center p-4">
          <div className="text-center space-y-4">
            <h1 className="text-xl font-semibold">Something went wrong</h1>
            <p className="text-muted-foreground">Please refresh the page to try again.</p>
            <button
              onClick={() => window.location.reload()}
              className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-medium"
            >
              Refresh
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

type Phase = 'idle' | 'exiting' | 'entering'

function App() {
  const { isLoggedIn } = useAuth()
  const { address, isLoading } = useWallet()
  const { route, navigate } = useRoute()
  /* RAINBOWKIT: was useConnectModal() from '@rainbow-me/rainbowkit' — restore if reverting */
  const { openConnectModal } = useConnectModal()
  const { hasAcceptedTerms, isChecking: isCheckingTerms } = useTerms()

  const [phase, setPhase] = useState<Phase>('idle')
  const [displayedRoute, setDisplayedRoute] = useState<Route>(route)
  const pendingRoute = useRef<Route | null>(null)

  // Navigate to landing when user disconnects (except on fullscreen flows like checkout)
  const wasLoggedIn = useRef(isLoggedIn)
  const routeRef = useRef(route)
  routeRef.current = route
  useEffect(() => {
    if (wasLoggedIn.current && !isLoggedIn && getRouteLayout(routeRef.current) !== 'fullscreen') {
      navigate('/')
      setDisplayedRoute('/')
      setPhase('idle')
      pendingRoute.current = null
    }
    // Navigate to dashboard when user connects from the landing page
    if (!wasLoggedIn.current && isLoggedIn && routeRef.current === '/') {
      navigate('/dashboard')
      setDisplayedRoute('/dashboard')
      setPhase('idle')
      pendingRoute.current = null
    }
    wasLoggedIn.current = isLoggedIn
  }, [isLoggedIn, navigate])

  // Redirect logged-in users from /app to /dashboard
  const effectiveRoute = route === '/app' && isLoggedIn ? '/dashboard' : route

  // Animated navigation between routes
  const animatedNavigate = useCallback(
    (to: Route) => {
      if (phase !== 'idle' || to === displayedRoute) return
      pendingRoute.current = to
      setPhase('exiting')
    },
    [phase, displayedRoute],
  )

  const onAnimationEnd = useCallback(() => {
    if (phase === 'exiting' && pendingRoute.current) {
      navigate(pendingRoute.current)
      setDisplayedRoute(pendingRoute.current)
      pendingRoute.current = null
      setPhase('entering')
    } else if (phase === 'entering') {
      setPhase('idle')
    }
  }, [phase, navigate])

  // Handle sidebar navigation
  const handleSidebarNavigate = useCallback(
    (item: NavItem) => {
      const targetRoute = navItemToRoute(item)
      const layout = getRouteLayout(targetRoute)

      if (layout === 'fullscreen') {
        animatedNavigate(targetRoute)
      } else {
        navigate(targetRoute)
        setDisplayedRoute(targetRoute)
      }
    },
    [animatedNavigate, navigate],
  )

  // Sync displayedRoute when route changes via popstate
  if (route !== displayedRoute && phase === 'idle') {
    const r = route === '/app' && isLoggedIn ? '/dashboard' : route
    if (r !== displayedRoute) {
      setDisplayedRoute(r)
    }
  }

  // Derive animation classes
  const exitClass =
    phase === 'exiting'
      ? getRouteLayout(displayedRoute) !== 'fullscreen' && getRouteLayout(pendingRoute.current ?? displayedRoute) === 'fullscreen'
        ? 'route-exit-to-docs'
        : getRouteLayout(displayedRoute) === 'fullscreen'
          ? 'route-docs-exit'
          : 'route-fade-out'
      : ''

  const enterClass =
    phase === 'entering'
      ? getRouteLayout(displayedRoute) === 'fullscreen'
        ? 'route-docs-enter'
        : 'route-auth-enter'
      : ''

  const animClass = exitClass || enterClass

  const activeRoute = phase === 'idle' ? (effectiveRoute as Route) : displayedRoute

  const seoHead = <SEOHead route={activeRoute} />

  // Fullscreen: Terms of Service
  if (activeRoute === '/terms') {
    return (
      <div className="relative min-h-screen w-screen overflow-x-hidden overflow-y-auto">
        {seoHead}
        <div className="route-layer">
          <TermsPage onBack={() => navigate(isLoggedIn ? '/dashboard' : '/')} />
        </div>
      </div>
    )
  }

  // Fullscreen: Email-verification confirmation (linked from transactional email)
  if (activeRoute === '/email-verified') {
    return (
      <div className="relative min-h-screen w-screen overflow-x-hidden overflow-y-auto">
        {seoHead}
        <div className="route-layer">
          <EmailVerifiedPage />
        </div>
      </div>
    )
  }

  // Fullscreen: Unsubscribe confirmation (linked from low-approval emails)
  if (activeRoute === '/notifications-off') {
    return (
      <div className="relative min-h-screen w-screen overflow-x-hidden overflow-y-auto">
        {seoHead}
        <div className="route-layer">
          <NotificationsOffPage />
        </div>
      </div>
    )
  }

  // Fullscreen: Privacy Policy
  if (activeRoute === '/privacy') {
    return (
      <div className="relative min-h-screen w-screen overflow-x-hidden overflow-y-auto">
        {seoHead}
        <div className="route-layer">
          <PrivacyPage onBack={() => navigate(isLoggedIn ? '/dashboard' : '/')} />
        </div>
      </div>
    )
  }

  // Fullscreen: Docs
  if (activeRoute === '/docs') {
    return (
      <div className="relative h-screen w-screen overflow-hidden">
        {seoHead}
        <div
          className={`route-layer ${animClass}`}
          onAnimationEnd={onAnimationEnd}
        >
          <div className="flex h-screen bg-background overflow-hidden">
            <DocsPage onBack={() => animatedNavigate(isLoggedIn ? '/dashboard' : '/')} />
          </div>
        </div>
      </div>
    )
  }

  // Fullscreen: Checkout (both /checkout and /pay/:shortId)
  if (activeRoute === '/checkout' || activeRoute === '/pay') {
    return (
      <div className="relative h-screen w-screen overflow-hidden">
        {seoHead}
        <div className="route-layer">
          {typeof window !== 'undefined' && isSolanaCheckoutUrl(window.location.search)
            ? <SolanaCheckoutPage />
            : <CheckoutPage />}
        </div>
      </div>
    )
  }

  // Full-screen leaderboard (hidden — loyalty points UI disabled)
  if (false && activeRoute === '/leaderboard') {
    return (
      <div className="relative min-h-screen w-screen overflow-x-hidden overflow-y-auto">
        {seoHead}
        <div className="route-layer">
          <LeaderboardPage />
        </div>
      </div>
    )
  }

  // Landing page
  if (activeRoute === '/') {
    return (
      <div className="relative min-h-screen w-screen overflow-x-hidden overflow-y-auto">
        {seoHead}
        <div
          className={`route-layer ${animClass}`}
          onAnimationEnd={onAnimationEnd}
        >
          <LandingPage
            onOpenApp={() => {
              if (isLoggedIn) {
                animatedNavigate('/dashboard')
              } else {
                openConnectModal?.()
              }
            }}
            onDocs={() => animatedNavigate('/docs')}
          />
        </div>
      </div>
    )
  }

  // Not connected — redirect to landing (fullscreen routes handle their own auth)
  if (!isLoggedIn && !wasLoggedIn.current && getRouteLayout(activeRoute) !== 'fullscreen') {
    navigate('/')
    return null
  }

  // Dashboard routes (requires connected wallet)
  if (isLoading || !address || isCheckingTerms) {
    return (
      <div className="relative h-screen w-screen overflow-hidden">
        <div className="route-layer">
          <LoadingView />
        </div>
      </div>
    )
  }

  // ToS acceptance gate — must sign before using dashboard
  if (!hasAcceptedTerms) {
    return <TermsAcceptanceModal />
  }

  const currentNavItem = routeToNavItem(activeRoute)

  const renderPage = () => {
    switch (activeRoute) {
      case '/subscriptions':
        return <SubscriptionsPage />
      case '/activity':
        return <ActivityPage />
      case '/payments':
        return <PaymentsPage />
      case '/bridge':
        return <BridgePage />
      case '/settings':
        return <SettingsPage />
      case '/demo':
        return <DemoPage onNavigate={handleSidebarNavigate} />
      // Merchant routes
      case '/merchant':
        return <MerchantOverviewPage onNavigate={handleSidebarNavigate} navigate={navigate} />
      case '/merchant/plans':
        return <MerchantPlansPage onNavigate={handleSidebarNavigate} />
      case '/merchant/plans/new':
        return <MerchantRegistrationGate><MerchantPlanEditorPage navigate={navigate} /></MerchantRegistrationGate>
      case '/merchant/plans/edit':
        return <MerchantRegistrationGate><MerchantPlanEditorPage navigate={navigate} /></MerchantRegistrationGate>
      case '/merchant/subscribers':
        return <MerchantSubscribersPage />
      case '/merchant/receipts':
        return <MerchantReceiptsPage />
      case '/merchant/reports':
        return <MerchantReportsPage />
      case '/merchant/settings':
        return <MerchantSettingsPage />
      case '/admin/fees':
        return <AdminFeesPage />
      case '/dashboard':
      default:
        return <DashboardPage onNavigate={(page) => handleSidebarNavigate(page)} />
    }
  }

  return (
    <div className="relative h-screen w-screen overflow-hidden">
      {seoHead}
      <div
        className={`route-layer ${animClass}`}
        onAnimationEnd={onAnimationEnd}
      >
        <DashboardLayout currentPage={currentNavItem} onNavigate={handleSidebarNavigate}>
          {renderPage()}
        </DashboardLayout>
      </div>
    </div>
  )
}

export default function AppWithErrorBoundary() {
  return (
    <ErrorBoundary>
      <App />
      <SpeedInsights />
    </ErrorBoundary>
  )
}

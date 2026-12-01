import { Component, type ReactNode } from 'react'
import { useLocation } from 'react-router'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/lib/i18n'

interface ErrorBoundaryState {
  error: Error | null
}

/**
 * Root-level error boundary mounted outside every provider so an unhandled
 * render exception never white-screens the cockpit. Uses plain English fallback
 * copy because it may render when I18nProvider itself failed.
 */
export class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: unknown, info: { componentStack?: string | null }): void {
    console.error('[onni] unhandled app render error', error, info.componentStack)
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    const details = `${error.name}: ${error.message}`
    return (
      <div
        role="alert"
        data-slot="app-error-boundary"
        className="flex min-h-dvh w-full items-center justify-center bg-background p-6 text-foreground"
      >
        <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-border bg-card p-5 shadow-sm">
          <h1 className="text-sm font-semibold text-foreground">Something went wrong</h1>
          <p className="text-[12.5px] text-muted-foreground">
            An unexpected rendering error interrupted OnniCode. Reload the window to recover.
          </p>
          <pre className="max-h-32 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-xs text-danger">
            {details}
          </pre>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button type="button" size="sm" onClick={() => window.location.reload()}>
              Reload app
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void navigator.clipboard?.writeText(error.stack ?? details)}
            >
              Copy error details
            </Button>
          </div>
        </div>
      </div>
    )
  }
}

class RouteErrorBoundaryInner extends Component<
  {
    children: ReactNode
    resetKey: string
    title: string
    body: string
    retryLabel: string
    reloadLabel: string
  },
  ErrorBoundaryState
> {
  override state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  override componentDidCatch(error: unknown, info: { componentStack?: string | null }): void {
    console.error('[onni] route render error', error, info.componentStack)
  }

  override componentDidUpdate(prevProps: { resetKey: string }): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <div
        role="alert"
        data-slot="route-error-boundary"
        className="flex min-h-[240px] flex-1 items-center justify-center p-6"
      >
        <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-border bg-card p-5">
          <h2 className="text-sm font-semibold text-foreground">{this.props.title}</h2>
          <p className="text-[12.5px] text-muted-foreground">{this.props.body}</p>
          <pre className="max-h-28 overflow-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-xs text-danger">
            {error.message}
          </pre>
          <div className="flex flex-wrap gap-2 pt-1">
            <Button type="button" size="sm" onClick={() => this.setState({ error: null })}>
              {this.props.retryLabel}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>
              {this.props.reloadLabel}
            </Button>
          </div>
        </div>
      </div>
    )
  }
}

/**
 * Route-level error boundary that keeps the sidebar/shell interactive when one
 * page crashes, and resets automatically when the user navigates elsewhere.
 */
export function RouteErrorBoundary({ children }: { children: ReactNode }) {
  const location = useLocation()
  const { t } = useI18n()
  return (
    <RouteErrorBoundaryInner
      resetKey={location.pathname}
      title={t('This view ran into an error')}
      body={t('Try rendering the page again, or switch to another view from the sidebar.')}
      retryLabel={t('Try again')}
      reloadLabel={t('Reload app')}
    >
      {children}
    </RouteErrorBoundaryInner>
  )
}

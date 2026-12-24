import { XIcon } from 'lucide-react'

import type { ProviderStatusResponse } from '@onni/api-client'
import { Link } from '@/lib/project-router'
import {
  type ProviderAuthDismissals,
  type ProviderAuthIncident,
  visibleProviderAuthIncidents,
} from '@/lib/provider-auth-alert'
import { parseProviderStatusResponse } from '@/lib/provider-status'
import { useI18n } from '@/lib/i18n'

import { StatusDot } from './status-dot'

interface ProviderBannerProps {
  status: ProviderStatusResponse | undefined
  pending: boolean
  error: boolean
  dismissals: ProviderAuthDismissals
  onDismissAuthFailures: (incidents: readonly ProviderAuthIncident[]) => void
}

export function ProviderBanner({
  status,
  pending,
  error,
  dismissals,
  onDismissAuthFailures,
}: ProviderBannerProps) {
  const { t } = useI18n()
  if (pending || !status) return null
  let normalized: ProviderStatusResponse
  try {
    normalized = parseProviderStatusResponse(status)
  } catch {
    return null
  }

  const incidents = visibleProviderAuthIncidents(normalized, dismissals)
  if (incidents.length > 0) {
    return (
      <div
        data-slot="provider-banner"
        role="alert"
        className="flex min-h-9 items-center gap-2 border-b border-border bg-destructive/10 px-4 text-[12.5px] text-foreground"
      >
        <StatusDot tone="danger" />
        <span>
          {t('Sign-in failed for {providers} while running a task.', {
            providers: incidents.map(({ label }) => label).join(', '),
          })}
        </span>
        <Link
          to="/settings/agents#providers"
          className="ml-auto shrink-0 font-medium underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {t('Open agent settings')}
        </Link>
        <button
          type="button"
          aria-label={t('Dismiss agent sign-in alert')}
          onClick={() => onDismissAuthFailures(incidents)}
          className="shrink-0 rounded-sm p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <XIcon className="size-4" aria-hidden="true" />
        </button>
      </div>
    )
  }

  if (error) return null
  const usable = normalized.providers.some(
    (row) => row.enabled && row.status === 'connected',
  )
  if (usable) return null
  const credentialsExist = normalized.providers.some(
    (row) => row.status === 'connected',
  )
  const uncertain = normalized.providers.some((row) => row.status === 'unknown')
  const message = credentialsExist
    ? t('No agent is enabled.')
    : uncertain
      ? t('Could not verify any connected agent.')
      : t('No signed-in agent was found.')

  return (
    <div
      data-slot="provider-banner"
      role="status"
      className="flex min-h-9 items-center gap-2 border-b border-border bg-muted/50 px-4 text-[12.5px] text-muted-foreground"
    >
      <StatusDot tone={uncertain ? 'danger' : 'pending'} />
      <span>{message}</span>
      <Link
        to="/settings/agents#providers"
        className="ml-auto shrink-0 font-medium text-foreground underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {t('Configure providers')}
      </Link>
    </div>
  )
}

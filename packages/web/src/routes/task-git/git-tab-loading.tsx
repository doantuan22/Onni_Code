import { SearchXIcon, TriangleAlertIcon } from 'lucide-react'
import { Link } from '@/lib/project-router'

import { ApiError } from '@/api/client'
import { CenteredState } from '@/components/centered-state'
import { LoadingSplash } from '@/components/loading-splash'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/lib/i18n'

import type { RunTab } from '../task-thread/run-header'

export function MergedWorktreeNote() {
  const { t } = useI18n()
  return (
    <p className="border-b px-4 py-2 text-xs text-soft-foreground md:px-6">
      {t('The worktree was removed after merging. Choose Continue to restore it.')}
    </p>
  )
}

const LOADING_TITLE: Record<Exclude<RunTab, 'session'>, string> = {
  changes: 'Loading changes…',
  commits: 'Loading changes…',
  files: 'Loading files…',
  graph: 'Loading the graph…',
  notes: 'Loading notes…',
  pair: 'Loading One & One…',
  terminal: 'Loading the terminal…',
  preview: 'Loading the preview…',
}

/**
 * The Changes/Files tabs' loading + error surfaces, in their own module for the same reason
 * as thread-loading.tsx: they double as the routes' `Suspense` fallbacks (routes.tsx), and a
 * fallback must not import anything from the chunk it is standing in for.
 */
export function GitTabLoading({ tab }: { tab: Exclude<RunTab, 'session'> }) {
  const { t } = useI18n()
  return (
    <div data-route={`task-${tab}`} className="flex min-h-full flex-col">
      <LoadingSplash title={t(LOADING_TITLE[tab])} detail={t('Fetching the run record.')} />
    </div>
  )
}

/** The run fetch failed — same grammar as the thread route's error state (task-thread.tsx),
 *  because a dead `/tasks/:id/changes` link deserves the same honesty as a dead `/tasks/:id`. */
export function GitTabLoadError({ tab, error }: { tab: Exclude<RunTab, 'session'>; error: Error }) {
  const { t } = useI18n()
  const notFound = error instanceof ApiError && error.status === 404
  return (
    <div data-route={`task-${tab}`} className="flex min-h-full flex-col">
      <CenteredState
        icon={notFound ? <SearchXIcon /> : <TriangleAlertIcon />}
        tone={notFound ? 'neutral' : 'danger'}
        title={t(notFound ? 'Task not found' : 'Could not load this task')}
        subtitle={
          notFound
            ? t('This task could not be found. It may have been deleted or created on another machine.')
            : error.message
        }
        actions={
          <Button asChild variant="outline">
            <Link to="/">{t('Back to tasks')}</Link>
          </Button>
        }
      />
    </div>
  )
}

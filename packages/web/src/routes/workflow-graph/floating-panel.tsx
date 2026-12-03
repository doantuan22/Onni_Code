import { XIcon } from 'lucide-react'
import type { ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

/** A floating panel over a graph canvas — the task graph's and the activity graph's details. */
export function FloatingPanel({
  side,
  title,
  onClose,
  children,
  label,
}: {
  side: 'left' | 'right'
  title: ReactNode
  onClose: () => void
  children: ReactNode
  label: string
}) {
  const { t } = useI18n()
  return (
    <aside
      aria-label={t(label)}
      className={cn(
        'absolute top-3 bottom-3 z-10 flex flex-col overflow-hidden rounded-xl border border-border bg-card/95 shadow-xl backdrop-blur',
        side === 'left' ? 'left-3 w-60' : 'right-3 w-80',
      )}
    >
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border pr-1 pl-3 text-[12px] font-medium">
        <span className="min-w-0 truncate">{title}</span>
        <Button size="sm" variant="ghost" onClick={onClose} aria-label={t('Close {panel}', { panel: t(label).toLowerCase() })}>
          <XIcon />
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
    </aside>
  )
}

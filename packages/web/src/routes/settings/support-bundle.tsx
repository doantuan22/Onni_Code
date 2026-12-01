import * as React from 'react'

import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { desktopInvoke } from '@/lib/desktop-notify'
import { useI18n } from '@/lib/i18n'
import { SettingsGroup } from './settings-field'

/**
 * Desktop shell only: asks the shell to copy its redacted diagnostic log into a support-bundles
 * folder and says where it landed. In a plain browser `desktopInvoke()` is undefined and nothing renders.
 */
export function SupportBundle() {
  const { t } = useI18n()
  const [pending, setPending] = React.useState(false)
  const invoke = desktopInvoke()
  if (!invoke) return null

  const exportBundle = () => {
    setPending(true)
    invoke('export_support_bundle')
      .then((folder) => toast(t('Support bundle saved to {folder}', { folder: String(folder) })))
      .catch((error: unknown) => toast(error instanceof Error ? error.message : String(error), { tone: 'danger' }))
      .finally(() => setPending(false))
  }

  return (
    <div data-slot="support-bundle">
      <SettingsGroup
        title={t('Support bundle')}
        description={t('Copies the desktop log (secrets are already redacted) into a folder you can attach to a bug report. Nothing is uploaded.')}
      >
        <div>
          <Button type="button" variant="outline" disabled={pending} aria-busy={pending} onClick={exportBundle}>
            {t('Export support bundle')}
          </Button>
        </div>
      </SettingsGroup>
    </div>
  )
}

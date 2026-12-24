import { useMutation, useQueryClient } from '@tanstack/react-query'
import { FolderGit2Icon } from 'lucide-react'
import { useState } from 'react'

import { putConfig } from '@/api/client'
import { queryKeys, useConfig } from '@/api/queries'
import type { ConfigResponse, SetConfigInput } from '@onni/api-client'
import { CenteredState } from '@/components/centered-state'
import { Button } from '@/components/ui/button'
import { controlButtonClass, fieldClass } from '@/components/form-field'
import { toast } from '@/components/ui/toaster'
import { useI18n } from '@/lib/i18n'
import { SettingsField } from './settings-field'
import { WorktreesPanel } from './worktrees-panel'
import { WorktreeLifecycleEditor } from './worktree-lifecycle-editor'

/**
 * Project settings → Worktrees: the retention count (#483) and the disk panel — what used to be
 * the bottom half of Settings → Resources.
 *
 * It stayed PROJECT-scoped when step 3.5 split Settings (spec §"Resource governance"): retention
 * sizes one repo's own worktree pool, so it describes the repo, not the machine. It still
 * persists through the project-scoped `PUT /api/config`; the workspace's
 * `resources.worktreeRetentionDefault` only seeds projects that never set their own.
 */

/** Worktree retention count bounds (#483) — 0 = unlimited, matching the config schema. */
const WORKTREE_RETENTION_MIN = 0
const WORKTREE_RETENTION_MAX = 1000

export function WorktreesSection() {
  const { t } = useI18n()
  const config = useConfig()

  if (config.isPending) {
    return (
      <p data-slot="worktrees-loading" className="p-4 text-[12.5px] text-soft-foreground md:p-6">
        {t('Loading worktree settings…')}
      </p>
    )
  }
  if (config.isError) {
    return (
      <CenteredState
        icon={<FolderGit2Icon />}
        tone="danger"
        title={t('Worktree settings did not load')}
        subtitle={config.error.message}
        heading="h2"
      />
    )
  }
  return <WorktreesForm config={config.data} />
}

function WorktreesForm({ config }: { config: ConfigResponse }) {
  const { t, tn } = useI18n()
  const queryClient = useQueryClient()

  const save = useMutation({
    mutationFn: (patch: SetConfigInput) => putConfig(patch),
    onSuccess: (result) => queryClient.setQueryData(queryKeys.config, result),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })

  // Retention edits locally and saves explicitly (#483). 0 = unlimited (a meaningful value,
  // always sent as a number so it is never mistaken for "clear back to the default").
  const [retention, setRetention] = useState(String(config.worktreeRetention))
  const retentionNum = Number(retention)
  const retentionInvalid =
    retention.trim() === '' ||
    !Number.isInteger(retentionNum) ||
    retentionNum < WORKTREE_RETENTION_MIN ||
    retentionNum > WORKTREE_RETENTION_MAX
  const retentionSaved = config.worktreeRetention === (retentionInvalid ? -1 : retentionNum)
  const saveRetention = () =>
    save.mutate(
      { worktreeRetention: retentionNum },
      {
        onSuccess: () => {
          // Keep the worktrees panel's keep-limit footer in step with the new value.
          void queryClient.invalidateQueries({ queryKey: queryKeys.worktrees })
          toast(
            retentionNum === 0
              ? t('Keeping all worktrees (unlimited)')
              : tn(retentionNum, 'Keeping the last {count} finished worktree', 'Keeping the last {count} finished worktrees'),
          )
        },
      },
    )

  return (
    <div
      data-slot="worktrees-section"
      className="flex w-full min-w-0 flex-col gap-5"
    >
      <SettingsField
        title={t('Finished worktrees to keep')}
        hint={t('Older finished worktrees are reclaimed to free disk; their branch is kept, so the work stays recoverable. 0 = unlimited. Tasks in review or running are never reclaimed, so the count on disk may exceed this.')}
      >
        <div className="flex items-center gap-2">
          <input
            type="number"
            inputMode="numeric"
            min={WORKTREE_RETENTION_MIN}
            max={WORKTREE_RETENTION_MAX}
            step={1}
            aria-label={t('Finished worktrees to keep')}
            data-slot="resources-worktree-retention"
            value={retention}
            disabled={save.isPending}
            onChange={(event) => setRetention(event.target.value)}
            className={`${fieldClass} w-32`}
          />
          <span className="text-xs text-soft-foreground">{t('worktrees')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={controlButtonClass}
            data-action="resources-save-retention"
            disabled={retentionSaved || retentionInvalid || save.isPending}
            onClick={saveRetention}
          >
            {t('Save')}
          </Button>
        </div>
        {retentionInvalid ? (
          <p data-slot="resources-retention-invalid" className="text-[11px] text-danger">
            {t('Enter a whole number from {min} to {max} (0 = unlimited).', { min: WORKTREE_RETENTION_MIN, max: WORKTREE_RETENTION_MAX })}
          </p>
        ) : (
          <p className="text-[11px] text-soft-foreground">
            {retentionNum === 0 ? t('Keeping every finished worktree.') : tn(retentionNum, 'Keeping the last {count} finished worktree on disk.', 'Keeping the last {count} finished worktrees on disk.')}
          </p>
        )}
      </SettingsField>

      <WorktreeLifecycleEditor config={config} />

      <SettingsField
        title={t('Worktrees')}
        hint={t('Task worktrees currently on disk. Delete one to reclaim its space now, or reclaim everything past the keep-limit at once. Reclamation keeps branches; deleting a worktree also deletes its managed branch.')}
      >
        <WorktreesPanel />
      </SettingsField>
    </div>
  )
}

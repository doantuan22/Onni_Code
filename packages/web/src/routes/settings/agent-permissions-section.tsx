import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ShieldIcon } from 'lucide-react'
import { useState } from 'react'

import { putWorkspaceConfig } from '@/api/client'
import { useWorkspaceConfig, workspaceQueryKeys } from '@/api/queries'
import type { AgentPermissionLevel, WorkspaceConfigResponse } from '@onni/api-client'
import { CenteredState } from '@/components/centered-state'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { toast } from '@/components/ui/toaster'
import { useI18n } from '@/lib/i18n'
import { SettingsField } from './settings-field'

/** The three levels, safest first. The copy states what is NOT possible as plainly as what is. */
export const PERMISSION_LEVELS: readonly { id: AgentPermissionLevel; label: string; hint: string }[] = [
  {
    id: 'files-only',
    label: 'Files only (default)',
    hint: 'Onni grants no commands here, but this does NOT stop them: on agy 1.5.30 (Windows) shell commands still run, including delete. Only agy’s own sandbox restricted them, refusing network access and writes outside the task worktree (the system temp folder stays writable). Antigravity’s own file and web tools are not limited by this level.',
  },
  {
    id: 'allow-rules',
    label: 'Narrow allow-rules — experimental',
    hint: 'Grants only these commands: git status, git status --short, git diff, git diff --stat, git log --oneline, git show, git ls-files, git rev-parse --show-toplevel, the step’s own test/build commands, and the repo’s own checks. On agy 1.5.30 (Windows) the list is NOT enforced: other commands run too, including delete. Only agy’s own sandbox restricted them, refusing network access and writes outside the task worktree (the system temp folder stays writable). Antigravity’s own file and web tools are not limited by this level.',
  },
  {
    id: 'bypass',
    label: 'Skip all confirmations',
    hint: 'Antigravity approves everything it asks for — shell, browser, and web tools included. Unattended tasks (autonomous, or a worker in a Manager–Worker tree) use the narrow allow-rules instead, unless you tick the box below.',
  },
]

/**
 * Settings → Agent permissions (ADR 0007): what Antigravity may do without asking. It cannot ask
 * for approval when run headless, so the answer has to be chosen up front. Safe by default; the
 * widest level needs an explicit confirmation, which the server enforces as well.
 */
export function AgentPermissionsSection() {
  const { t } = useI18n()
  const config = useWorkspaceConfig()
  if (config.isPending) return <p data-slot="agent-permissions-loading" className="p-4 text-[12.5px] text-soft-foreground md:p-6">{t('Loading…')}</p>
  if (config.isError) {
    return <CenteredState icon={<ShieldIcon />} tone="danger" title={t('Agent permission settings did not load')} subtitle={config.error.message} heading="h2" />
  }
  return <AgentPermissionsForm config={config.data} />
}

function AgentPermissionsForm({ config }: { config: WorkspaceConfigResponse }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  // `?.`: an older server answers /workspace/config without `agentPermissions` (version skew).
  const current = config.agentPermissions?.antigravity ?? 'files-only'
  const [confirming, setConfirming] = useState(false)
  const [confirmingUnattended, setConfirmingUnattended] = useState(false)
  const unattended = current === 'bypass' && config.agentPermissions?.antigravityUnattendedBypass === true
  const save = useMutation({
    mutationFn: (patch: { antigravity?: AgentPermissionLevel; antigravityUnattendedBypass?: boolean; confirmBypass?: true }) => putWorkspaceConfig({ agentPermissions: patch }),
    onSuccess: (result) => queryClient.setQueryData(workspaceQueryKeys.config, result),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  const choose = (level: AgentPermissionLevel) => {
    if (level === current) return
    if (level === 'bypass') setConfirming(true)
    else save.mutate({ antigravity: level })
  }

  return (
    <div data-slot="agent-permissions-section" className="flex w-full min-w-0 flex-col gap-5">
      <SettingsField
        title="Antigravity"
        hint={t('Antigravity cannot ask for approval before running a command when Onni drives it, so what it may do is decided here. This applies to every project.')}
      >
        <div role="radiogroup" aria-label={t('Antigravity permission level')} className="flex flex-col gap-2">
          {PERMISSION_LEVELS.map((level) => (
            <label
              key={level.id}
              data-slot="agent-permission-level"
              data-level={level.id}
              className={`flex cursor-pointer items-start gap-2.5 rounded-md border p-3 ${current === level.id ? 'border-ring bg-card' : 'border-border'}`}
            >
              <input
                type="radio"
                name="antigravity-permission"
                value={level.id}
                checked={current === level.id}
                disabled={save.isPending}
                onChange={() => choose(level.id)}
                className="mt-1"
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-[12.5px] font-medium text-foreground">{t(level.label)}</span>
                <span className={`text-[12px] ${level.id === 'bypass' ? 'text-danger' : 'text-soft-foreground'}`}>{t(level.hint)}</span>
              </span>
            </label>
          ))}
        </div>
        <label data-slot="agent-permission-unattended" className="flex items-start gap-2.5 rounded-md border border-border p-3">
          <input
            type="checkbox"
            checked={unattended}
            disabled={current !== 'bypass' || save.isPending}
            onChange={() => (unattended ? save.mutate({ antigravityUnattendedBypass: false }) : setConfirmingUnattended(true))}
            className="mt-1"
          />
          <span className="flex flex-col gap-0.5">
            <span className="text-[12.5px] font-medium text-foreground">{t('Also apply to workers and autonomous tasks')}</span>
            <span className="text-[12px] text-danger">{t('Nobody watches these runs. With this on, they can read, write, and delete anything your account can access, and reach the network. If ONNI_ANTIGRAVITY_UNATTENDED_BYPASS is set, it overrides this box.')}</span>
          </span>
        </label>
        {current === 'bypass' ? (
          <p data-slot="agent-permission-bypass-active" role="alert" className="text-[12px] text-danger">
            {t('Antigravity is set to skip all confirmations for watched tasks. Choose another level to turn it off.')}
          </p>
        ) : null}
      </SettingsField>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        danger
        title={t('Skip all Antigravity confirmations?')}
        description={t('Antigravity will run shell commands, drive a browser and fetch web pages without asking, as you, in the task worktree and beyond it. Onni’s push guard is a barrier, not a sandbox. This applies to tasks you start yourself; unattended tasks keep the narrow allow-rules until you tick their box.')}
        confirmLabel={t('Skip confirmations')}
        onConfirm={() => {
          setConfirming(false)
          save.mutate({ antigravity: 'bypass', confirmBypass: true })
        }}
      />
      <ConfirmDialog
        open={confirmingUnattended}
        onOpenChange={setConfirmingUnattended}
        danger
        title={t('Skip confirmations for unattended tasks too?')}
        description={t('Workers in a manager–worker tree and autonomous tasks will run with no confirmations and without agy’s own sandbox, while nobody is watching. They can read, write and delete files outside the worktree, including tokens, and send data over the network.')}
        confirmLabel={t('Allow unattended tasks')}
        onConfirm={() => {
          setConfirmingUnattended(false)
          save.mutate({ antigravityUnattendedBypass: true, confirmBypass: true })
        }}
      />
    </div>
  )
}

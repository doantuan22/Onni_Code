import { useMutation, useQueryClient } from '@tanstack/react-query'

import { putWorkspaceConfig } from '@/api/client'
import { useWorkspaceConfig, workspaceQueryKeys } from '@/api/queries'
import { SKILL_TOOL_IDS, type SkillToolId, type SkillToolsPatch } from '@onni/api-client'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/components/ui/toaster'
import { useI18n } from '@/lib/i18n'
import { cn } from '@/lib/utils'

/**
 * The switches of the `onni-skills` MCP server (docs/design/skill-tools.md). They sit on the
 * Skills page, apart from the built-in workflow MCP servers (`onni-dispatch`, `onni-workspace`):
 * those belong to Onni's own workflow, these are techniques agents pick up on their own.
 */
export function SkillToolsPanel() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const config = useWorkspaceConfig()
  const save = useMutation({
    mutationFn: (skillTools: SkillToolsPatch) => putWorkspaceConfig({ skillTools }),
    onSuccess: (result) => queryClient.setQueryData(workspaceQueryKeys.config, result),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  // Absent on an older server: nothing to switch there.
  const settings = config.data?.skillTools
  if (!settings) return null
  const about: Record<SkillToolId, { title: string; hint: string }> = {
    review_changes: { title: t('Review changes'), hint: t('Finds leftovers and regressions in the diff before the agent finishes.') },
    find_impact: { title: t('Find impact'), hint: t('Shows who uses a file and exactly which tests to run.') },
    trace_history: { title: t('Trace history'), hint: t('Finds the commit that introduced or changed a piece of code.') },
    use_skill: { title: t('Use skill'), hint: t('Lets agents search the skills below and load one when they need it.') },
  }
  return (
    <section data-slot="skill-tools" aria-labelledby="skill-tools-title" className="shrink-0 border-b border-border px-4 py-3">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 id="skill-tools-title" className="text-[13px] font-semibold">{t('Skill tools')}</h2>
          <p className="text-xs text-muted-foreground">{t('Built-in tools every agent can call on its own. They only read; switching one off applies at once.')}</p>
        </div>
        <Switch
          aria-label={t('Skill tools')}
          checked={settings.enabled}
          disabled={save.isPending}
          onCheckedChange={(enabled) => save.mutate({ enabled })}
        />
      </div>
      <ul className={cn('mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-4', !settings.enabled && 'opacity-60')}>
        {SKILL_TOOL_IDS.map((id) => (
          <li key={id} data-tool={id} className="flex items-start gap-2 rounded-md border border-border p-2.5">
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-medium">{about[id].title}</div>
              <p className="text-xs text-muted-foreground">{about[id].hint}</p>
            </div>
            <Switch
              size="sm"
              aria-label={about[id].title}
              checked={settings.tools[id]}
              disabled={!settings.enabled || save.isPending}
              onCheckedChange={(on) => save.mutate({ tools: { [id]: on } })}
            />
          </li>
        ))}
      </ul>
    </section>
  )
}

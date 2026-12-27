import { useMutation, useQueryClient } from '@tanstack/react-query'
import { GaugeIcon } from 'lucide-react'
import { useSyncedDraft } from '@/lib/use-synced-draft'
import { Link } from 'react-router'

import { putWorkspaceConfig } from '@/api/client'
import { useHostUsage } from '@/api/host-usage'
import { useWorkspaceConfig, workspaceQueryKeys } from '@/api/queries'
import type { SetWorkspaceConfigInput, WorkspaceConfigResponse } from '@onni/api-client'
import { CenteredState } from '@/components/centered-state'
import { IntegerStepper } from '@/components/integer-stepper'
import { controlButtonClass, fieldClass } from '@/components/form-field'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { useI18n } from '@/lib/i18n'
import { LimitsPanel } from './limits-section'
import { MachineCard } from './machine-card'
import { SupportBundle } from './support-bundle'
import { SettingsField, SettingsGroup } from './settings-field'
import { AppSelect } from '@/components/ui/app-select'
import { Switch } from '@/components/ui/switch'

/**
 * Global settings → Resources: how hard the MACHINE works. `maxParallel` caps concurrent tasks
 * across every project (the workspace semaphore holds the rest); `memoryLimitMb` is the
 * per-task ceiling the engine enforces by pausing a task that crosses it and letting the queue
 * advance (#memory-guard).
 *
 * Both are workspace-level since the multi-project split (spec §"Resource governance"): they
 * protect the host, not a repo, so they live in `~/.onni/config.json` and persist through
 * `PUT /api/workspace/config` — the merged answer lands straight in the workspace config query,
 * and the server refreshes the shared semaphore so a change takes effect without a restart.
 * Leftover per-repo `maxParallel`/`memoryLimitMb` keys were imported once by Migration 001 and
 * are ignored afterwards; this section deliberately no longer writes them.
 *
 * Worktree retention stayed behind in the PROJECT settings (worktrees-section.tsx) — it sizes
 * one repo's own worktree pool, which is a property of the repo.
 */

const MAX_PARALLEL_MIN = 1
const MAX_PARALLEL_MAX = 50
const HEAVY_PARALLEL_MIN = 1
const HEAVY_PARALLEL_MAX = 16
/** Where turning Automatic off starts when host telemetry has not supplied a core count. */
const HEAVY_PARALLEL_START = 2
const MAX_MONITORING_MAX = 16
const IDLE_TIMEOUT_MAX = 1440
const WAKE_INTERVAL_MIN = 1
const WAKE_INTERVAL_MAX = 60
/** Below this a limit would pause almost any real agent immediately — reject it as a footgun. */
const MEMORY_MIN_MB = 256

/** Mirrors the server's automatic heavy-slot limit: clamp(floor(cores / 6), 1, 4). */
function autoHeavyParallel(cores: number): number {
  return Math.min(4, Math.max(HEAVY_PARALLEL_MIN, Math.floor(cores / 6)))
}

export function ResourcesSection() {
  const { t } = useI18n()
  const config = useWorkspaceConfig()

  if (config.isPending) {
    return (
      <p data-slot="resources-loading" className="p-4 text-[12.5px] text-soft-foreground md:p-6">
        {t('Loading resource settings…')}
      </p>
    )
  }
  if (config.isError) {
    return (
      <CenteredState
        icon={<GaugeIcon />}
        tone="danger"
        title={t('Resource settings did not load')}
        subtitle={config.error.message}
        heading="h2"
      />
    )
  }
  return <ResourcesForm config={config.data} />
}

function ResourcesForm({ config }: { config: WorkspaceConfigResponse }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()

  const save = useMutation({
    mutationFn: (patch: SetWorkspaceConfigInput) => putWorkspaceConfig(patch),
    onSuccess: (result) => queryClient.setQueryData(workspaceQueryKeys.config, result),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })

  // Memory edits locally and saves explicitly — an empty field means "no limit".
  // Memory edits locally and saves explicitly — an empty field means "no limit".
  const unlimited = config.resources.maxParallelUnlimited
  const saveUnlimited = (on: boolean) => save.mutate(
    { resources: { maxParallelUnlimited: on } },
    {
      onSuccess: () => toast(
        on
          ? t('Every queued task may start; the workspace no longer caps parallel tasks')
          : t('The workspace parallel limit is back in effect'),
      ),
    },
  )
  const [memory, setMemory] = useSyncedDraft(
    config.resources.memoryLimitMb ? String(config.resources.memoryLimitMb) : '',
  )
  // The core count comes from the page's existing host sample, never a new request.
  const hostSample = useHostUsage()
  const configuredHeavy = config.resources.heavyParallel ?? null
  const heavyAutomatic = configuredHeavy === null
  const automaticHeavySlots = hostSample === undefined ? undefined : autoHeavyParallel(hostSample.cpuCount)
  const heavyStart = automaticHeavySlots ?? HEAVY_PARALLEL_START
  const saveHeavyAutomatic = (automatic: boolean) => save.mutate(
    { resources: { heavyParallel: automatic ? null : heavyStart } },
    {
      onSuccess: () => toast(
        automatic
          ? t('Heavy commands are back on automatic')
          : t('Heavy commands are capped at {count} at once', { count: heavyStart }),
      ),
    },
  )
  const configuredWake = config.resources.monitoringWakeIntervalMinutes ?? null
  const [wakeMode, setWakeMode] = useSyncedDraft<'park' | 'interval'>(configuredWake === null ? 'park' : 'interval')
  const [wakeInterval, setWakeInterval] = useSyncedDraft(String(configuredWake ?? 5))
  const wakeNum = Number(wakeInterval)
  const wakeInvalid = !Number.isInteger(wakeNum) || wakeNum < WAKE_INTERVAL_MIN || wakeNum > WAKE_INTERVAL_MAX
  const wakeSaved = wakeMode === 'park'
    ? configuredWake === null
    : !wakeInvalid && configuredWake === wakeNum
  const saveWake = () => save.mutate(
    { resources: { monitoringWakeIntervalMinutes: wakeMode === 'park' ? null : wakeNum } },
    { onSuccess: () => toast(wakeMode === 'park' ? t('Monitoring will stay parked') : t('Monitoring will re-check every {count} minutes', { count: wakeNum })) },
  )
  // Shipped ON: a server that predates the key answers without it, and reading that as "off"
  // would silently disable the feature on the one client that cannot tell the difference.
  const autoResume = config.resources.autoResumeOnUsageLimit ?? true
  const saveAutoResume = (on: boolean) => save.mutate(
    { resources: { autoResumeOnUsageLimit: on } },
    {
      onSuccess: () => toast(
        on
          ? t('Tasks stopped by a usage limit will resume themselves')
          : t('Tasks stopped by a usage limit will stay failed'),
      ),
    },
  )
  const memoryNum = memory.trim() === '' ? 0 : Number(memory)
  const memoryInvalid =
    memory.trim() !== '' && (!Number.isInteger(memoryNum) || memoryNum < MEMORY_MIN_MB)
  const memorySaved = (config.resources.memoryLimitMb ?? 0) === (memoryInvalid ? -1 : memoryNum)
  const saveMemory = () =>
    save.mutate(
      // 0, not null: the workspace schema's "no limit" IS 0 (`memoryLimitMb: null` is also
      // accepted, but the route's nullable field means "clear", and clearing to the default
      // would be a different value than the user asked for).
      { resources: { memoryLimitMb: memoryNum === 0 ? null : memoryNum } },
      {
        onSuccess: () =>
          toast(memoryNum === 0 ? t('Memory limit cleared') : t('Memory limit set to {size} MiB', { size: memoryNum })),
      },
    )
  const composerDefaults = config.composerDefaults ?? {
    autonomous: null,
    worktree: null,
    inheritedAutonomous: 'source-dependent' as const,
    inheritedWorktree: true,
  }
  const saveComposerDefault = (
    key: 'autonomous' | 'worktree',
    value: string,
  ) => save.mutate({
    composerDefaults: { [key]: value === 'inherit' ? null : value === 'on' },
  })

  return (
    <div
      data-slot="resources-section"
      className="mx-auto grid w-full max-w-[1400px] grid-cols-1 gap-6 p-4 pb-[calc(90px+env(safe-area-inset-bottom))] md:p-6 md:pb-6 lg:grid-cols-[minmax(0,48rem)_minmax(22rem,30rem)] lg:justify-center lg:gap-8"
    >
      <div className="flex min-w-0 flex-col gap-5 lg:order-1">
      <SettingsGroup title={t('Parallel runs')} description={t('How many tasks and monitoring sessions run at the same time.')}>
      <SettingsField
        title={t('Max parallel tasks')}
        hint={unlimited
          ? t('No workspace-wide cap: every queued task starts as soon as its project allows.')
          : t('How many tasks run at once across every project. The rest wait in the queue. A folder without Git always runs one task at a time.')}
      >
        <div className="flex flex-wrap items-center gap-4">
          <IntegerStepper
            aria-label={t('Max parallel tasks')}
            data-slot="resources-max-parallel"
            value={config.resources.maxParallel}
            min={MAX_PARALLEL_MIN}
            max={MAX_PARALLEL_MAX}
            disabled={unlimited}
            onCommit={(maxParallel) => save.mutateAsync({ resources: { maxParallel: maxParallel ?? MAX_PARALLEL_MIN } })}
          />
          <label className="flex items-center gap-2">
            <Switch
              aria-label={t('Unlimited parallel tasks')}
              data-slot="resources-max-parallel-unlimited"
              checked={unlimited}
              onCheckedChange={saveUnlimited}
            />
            <span className="text-[12.5px] text-muted-foreground">{t('Unlimited parallel tasks')}</span>
          </label>
        </div>
        <p className="text-[11px] text-soft-foreground">
          {t('Need a different limit for one project?')}{' '}
          <Link
            to="/settings/global/projects"
            data-slot="resources-project-limits-link"
            className="font-medium text-foreground underline decoration-border underline-offset-2 hover:decoration-foreground"
          >
            {t('Configure per-project limits')}
          </Link>
          .
        </p>
      </SettingsField>

      <SettingsField
        title={t('Heavy commands at once')}
        hint={t('Tests, builds and type checks from all workers share this many slots; the others wait in line. Automatic picks a number from the CPU core count.')}
      >
        <div className="flex flex-wrap items-center gap-4">
          {heavyAutomatic ? null : (
            <IntegerStepper
              aria-label={t('Heavy commands at once')}
              data-slot="resources-heavy-parallel"
              value={configuredHeavy}
              min={HEAVY_PARALLEL_MIN}
              max={HEAVY_PARALLEL_MAX}
              onCommit={(heavyParallel) => save.mutateAsync({ resources: { heavyParallel: heavyParallel ?? HEAVY_PARALLEL_MIN } })}
            />
          )}
          <label className="flex items-center gap-2">
            <Switch
              aria-label={t('Automatic')}
              data-slot="resources-heavy-parallel-auto"
              checked={heavyAutomatic}
              onCheckedChange={saveHeavyAutomatic}
            />
            <span className="text-[12.5px] text-muted-foreground">{t('Automatic')}</span>
          </label>
        </div>
        {heavyAutomatic && automaticHeavySlots !== undefined ? (
          <p data-slot="resources-heavy-parallel-auto-value" className="text-[11px] text-soft-foreground">
            {t('Automatic picks {slots} from {cores} CPU cores.', {
              slots: automaticHeavySlots,
              cores: hostSample?.cpuCount ?? 0,
            })}
          </p>
        ) : null}
      </SettingsField>

      <SettingsField
        title={t('Extra monitoring sessions')}
        hint={t('How many agent sessions may wait on CI, sub-agents, or monitored commands without using an active task slot. Extra sessions stay alive but pause the queue.')}
      >
        <IntegerStepper
          aria-label={t('Extra monitoring sessions')}
          data-slot="resources-max-monitoring"
          value={config.resources.maxMonitoringSessions ?? 2}
          min={0}
          max={MAX_MONITORING_MAX}
          onCommit={(sessions) => save.mutateAsync({ resources: { maxMonitoringSessions: sessions ?? 0 } })}
        />
        <p className="text-[11px] text-soft-foreground">
          {t('Capacity: {active} active + {monitoring} monitoring. Set 0 to make monitoring share active slots.', {
            active: unlimited ? t('Unlimited') : config.resources.maxParallel,
            monitoring: config.resources.maxMonitoringSessions ?? 2,
          })}
        </p>
      </SettingsField>
      </SettingsGroup>
      <SettingsGroup title={t('Waiting sessions and memory')} description={t('When an idle session closes, and how much memory one task may use.')}>
      <SettingsField
        title={t('Waiting-session idle timeout')}
        hint={t('How long a plain waiting session stays open without activity before its live agent session ends. Continue resumes it; set 0 to keep it open indefinitely.')}
      >
        <IntegerStepper
          aria-label={t('Waiting-session idle timeout')}
          data-slot="resources-idle-timeout"
          value={config.resources.idleTimeoutMinutes ?? 0}
          min={0}
          max={IDLE_TIMEOUT_MAX}
          onCommit={(minutes) => save.mutateAsync({ resources: { idleTimeoutMinutes: minutes ?? 0 } })}
        />
        <p className="text-[11px] text-soft-foreground">
          {t('Minutes; 0 keeps plain waiting sessions alive. Monitoring sessions are already exempt.')}
        </p>
      </SettingsField>

      <SettingsField
        title={t('Per-task memory limit')}
        hint={t("Pauses a task if its memory usage exceeds this limit and starts the next queued task. Leave empty for no limit.")}
      >
        <div className="flex items-center gap-2">
          <input
            type="number"
            inputMode="numeric"
            min={MEMORY_MIN_MB}
            step={256}
            aria-label={t('Per-task memory limit in MiB')}
            data-slot="resources-memory-limit"
            value={memory}
            disabled={save.isPending}
            placeholder={t('no limit')}
            onChange={(event) => setMemory(event.target.value)}
            className={`${fieldClass} w-40`}
          />
          <span className="text-xs text-soft-foreground">MiB</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={controlButtonClass}
            data-action="resources-save-memory"
            disabled={memorySaved || memoryInvalid || save.isPending}
            onClick={saveMemory}
          >
            {t('Save')}
          </Button>
        </div>
        {memoryInvalid ? (
          <p data-slot="resources-memory-invalid" className="text-[11px] text-danger">
            {t('Enter a whole number of at least {min} MiB, or leave empty for no limit.', { min: MEMORY_MIN_MB })}
          </p>
        ) : (
          <p className="text-[11px] text-soft-foreground">{t('Applies to newly started tasks.')}</p>
        )}
      </SettingsField>
      </SettingsGroup>
      <SettingsGroup title={t('Monitoring and auto-resume')} description={t('How waiting tasks are re-checked and continued after a usage limit.')}>
      <SettingsField
        title={t('Monitoring wake-up')}
        hint={t('Park waits without using AI turns. Re-check automatically pings the agent on this schedule (up to 40 times).')}
      >
        <div className="flex flex-wrap items-center gap-2">
          <AppSelect
            aria-label={t('Monitoring wake-up')}
            data-slot="resources-monitoring-wake-mode"
            value={wakeMode}
            disabled={save.isPending}
            onChange={(event) => setWakeMode(event.target.value as 'park' | 'interval')}
            className={fieldClass}
          >
            <option value="park">{t('Park until resumed')}</option>
            <option value="interval">{t('Re-check on an interval')}</option>
          </AppSelect>
          {wakeMode === 'interval' ? (
            <>
              <input
                type="number"
                min={WAKE_INTERVAL_MIN}
                max={WAKE_INTERVAL_MAX}
                aria-label={t('Wake interval in minutes')}
                data-slot="resources-monitoring-wake-interval"
                value={wakeInterval}
                disabled={save.isPending}
                onChange={(event) => setWakeInterval(event.target.value)}
                className={`${fieldClass} w-24`}
              />
              <span className="text-xs text-soft-foreground">{t('minutes')}</span>
            </>
          ) : null}
          <Button type="button" variant="outline" size="sm" className={controlButtonClass} data-action="resources-save-monitoring-wake" disabled={wakeSaved || (wakeMode === 'interval' && wakeInvalid) || save.isPending} onClick={saveWake}>{t('Save')}</Button>
        </div>
        {wakeMode === 'interval' && wakeInvalid ? (
          <p data-slot="resources-monitoring-wake-invalid" className="text-[11px] text-danger">{t('Enter a whole number from 1 to 60 minutes.')}</p>
        ) : (
          <p className="text-[11px] text-soft-foreground">{t('Applied consistently to Claude, Codex and OpenCode.')}</p>
        )}
      </SettingsField>

      <SettingsField
        title={t('Auto-resume after a usage limit')}
        hint={t('When an agent stops at its provider usage limit, Onni waits for the reset time and continues the task 30 seconds later — up to 12 times in a row. Off leaves the task failed with its Continue button.')}
      >
        <AppSelect
          aria-label={t('Auto-resume after a usage limit')}
          data-slot="resources-auto-resume"
          value={autoResume ? 'on' : 'off'}
          disabled={save.isPending}
          onChange={(event) => saveAutoResume(event.target.value === 'on')}
          className={`${fieldClass} w-28`}
        >
          <option value="on">{t('On')}</option>
          <option value="off">{t('Off')}</option>
        </AppSelect>
        <p className="text-[11px] text-soft-foreground">
          {t('Applies to Claude, Codex and OpenCode — whenever the provider says when the limit lifts.')}
        </p>
      </SettingsField>
      </SettingsGroup>
      <SettingsGroup title={t('New tasks')} description={t('Defaults the composer starts with.')}>
      <SettingsField
        title={t('New task defaults')}
        hint={t('Defaults for new tasks across every project. Explicit choices in the new-task form still win.')}
      >
        <div className="grid gap-4 sm:grid-cols-2" data-slot="resources-composer-defaults">
          <label className="grid gap-1.5 text-[12.5px]">
            <span className="font-medium">{t('Autonomous by default')}</span>
            <AppSelect
              aria-label={t('Autonomous by default')}
              value={composerDefaults.autonomous === null ? 'inherit' : composerDefaults.autonomous ? 'on' : 'off'}
              disabled={save.isPending}
              onChange={(event) => saveComposerDefault('autonomous', event.target.value)}
              className={fieldClass}
            >
              <option value="inherit">{t('Inherit environment')}</option>
              <option value="on">{t('On')}</option>
              <option value="off">{t('Off')}</option>
            </AppSelect>
            <span className="text-[11px] text-soft-foreground">
              {t('Inherited:')}{' '}{composerDefaults.inheritedAutonomous === 'source-dependent'
                ? t('Source-dependent — skills on, plain tasks off')
                : composerDefaults.inheritedAutonomous ? t('On') : t('Off')}
            </span>
          </label>
          <label className="grid gap-1.5 text-[12.5px]">
            <span className="font-medium">{t('Use a worktree by default')}</span>
            <AppSelect
              aria-label={t('Use a worktree by default')}
              value={composerDefaults.worktree === null ? 'inherit' : composerDefaults.worktree ? 'on' : 'off'}
              disabled={save.isPending}
              onChange={(event) => saveComposerDefault('worktree', event.target.value)}
              className={fieldClass}
            >
              <option value="inherit">{t('Inherit environment')}</option>
              <option value="on">{t('On')}</option>
              <option value="off">{t('Off')}</option>
            </AppSelect>
            <span className="text-[11px] text-soft-foreground">
              {t('Inherited:')}{' '}{composerDefaults.inheritedWorktree ? t('On') : t('Off')}
            </span>
          </label>
        </div>
        <p className="text-[11px] text-soft-foreground">
          {t('Interactive skills may recommend both off. Multi-step and parallel runs remain isolated.')}
        </p>
      </SettingsField>
      </SettingsGroup>
      <LimitsPanel config={config} />
      </div>

      <div className="lg:sticky lg:top-6 lg:order-2 lg:self-start">
        <MachineCard />
        <SupportBundle />
      </div>
    </div>
  )
}

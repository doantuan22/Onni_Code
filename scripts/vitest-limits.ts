import os from 'node:os'

// A run that fans out over every core starves the editor/agent that launched it. Lower the
// scheduling priority before Vitest spawns any worker so the whole process tree inherits it.
// Best-effort: a platform that refuses to change priority is not a test failure.
const PRIORITY_FLAG = Symbol.for('onni.vitest.priorityLowered')
const priorityGlobal = globalThis as unknown as Record<symbol, boolean | undefined>
if (!priorityGlobal[PRIORITY_FLAG]) {
  priorityGlobal[PRIORITY_FLAG] = true
  try {
    os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL)
  } catch {
    // ignore — the cap still bounds the worker count
  }
}

const DEFAULT_MAX_WORKERS = 3
const MIN_MAX_WORKERS = 1
const MAX_MAX_WORKERS = 8

export function resolveMaxWorkers(raw: string | undefined = process.env.ONNI_TEST_WORKERS): number {
  if (raw === undefined) return DEFAULT_MAX_WORKERS
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return DEFAULT_MAX_WORKERS
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(parsed)) return DEFAULT_MAX_WORKERS
  return Math.min(MAX_MAX_WORKERS, Math.max(MIN_MAX_WORKERS, parsed))
}

export const maxWorkers = resolveMaxWorkers()

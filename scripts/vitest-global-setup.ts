import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseCLI } from 'vitest/node'

// Use Vitest's parser: option values can look like test files but leave no filters at all.
export function vitestLane(args: readonly string[]): 'wide' | 'targeted' {
  try {
    const { filter } = parseCLI(['vitest', ...args])
    return filter.length >= 1 && filter.length <= 6 &&
      filter.every((file) => !/[*?[\]{}!]/.test(file) && /[^/\\]\.test\.tsx?$/.test(file))
      ? 'targeted' : 'wide'
  } catch {
    return 'wide'
  }
}

// One process per lane across worktrees. TEMP is task-local; keep the old wide lock in HOME.
const lane = vitestLane(process.argv.slice(2))
const LOCK_PATH = join(homedir(), '.cache', 'onni', lane === 'wide' ? 'vitest.lock' : 'vitest-targeted.lock')
const STATE_KEY = Symbol.for('onni.vitest.machineLock')
const WAIT_TIMEOUT_MS = 10 * 60 * 1000
const POLL_MS = 1000

type LockState = {
  refs: number
  owned: boolean
  pid: number
  exitRegistered: boolean
}

type GlobalWithState = Record<symbol, LockState | undefined>

function state(): LockState {
  const holder = globalThis as unknown as GlobalWithState
  let current = holder[STATE_KEY]
  if (!current) {
    current = { refs: 0, owned: false, pid: process.pid, exitRegistered: false }
    holder[STATE_KEY] = current
  }
  return current
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // EPERM means the pid exists but belongs to another user; only ESRCH proves it is gone.
    return code === 'EPERM'
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function tryCreate(): boolean {
  try {
    const fd = openSync(LOCK_PATH, 'wx')
    try {
      writeFileSync(fd, String(process.pid))
    } finally {
      closeSync(fd)
    }
    return true
  } catch {
    // Held, being deleted (Windows reports EPERM meanwhile) or not writable: `acquire` decides.
    return false
  }
}

function readLockPid(): number | undefined {
  try {
    const parsed = Number.parseInt(readFileSync(LOCK_PATH, 'utf8').trim(), 10)
    return Number.isSafeInteger(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function removeLock(): void {
  try {
    unlinkSync(LOCK_PATH)
  } catch {
    // already gone
  }
}

function release(lock: LockState): void {
  if (!lock.owned) return
  lock.owned = false
  // Only remove the file if it still names this process — a takeover owns it otherwise.
  if (readLockPid() === lock.pid) removeLock()
}

async function acquire(lock: LockState): Promise<boolean> {
  try {
    mkdirSync(dirname(LOCK_PATH), { recursive: true })
  } catch (error) {
    console.warn(`[onni] could not create vitest lock directory: ${(error as Error).message}`)
    return false
  }

  const deadline = Date.now() + WAIT_TIMEOUT_MS
  let announced = false
  let misses = 0
  for (;;) {
    if (tryCreate()) return true
    // Lost a race with another run that is creating/writing the file, or a live one holds it.
    const holderPid = readLockPid()
    if (holderPid === undefined || !isAlive(holderPid)) {
      // A dead holder is stale. An unreadable file may be a holder that has not written its pid
      // yet, so give it a second. A lock nobody can create or remove must not block the suite.
      misses += 1
      if (misses > 20) {
        console.warn(`[onni] could not take the vitest lock ${LOCK_PATH}; running without it`)
        return false
      }
      if (holderPid !== undefined || misses === 10) removeLock()
      await sleep(100)
      continue
    }
    misses = 0
    if (Date.now() >= deadline) {
      console.warn(`[onni] vitest lock still held by pid ${holderPid}; proceeding after 10 minutes wait`)
      return false
    }
    if (!announced) {
      console.log(`[onni] waiting for another vitest run to finish (pid ${holderPid})…`)
      announced = true
    }
    await sleep(POLL_MS)
  }
}

function registerExit(lock: LockState): void {
  if (lock.exitRegistered) return
  lock.exitRegistered = true
  process.on('exit', () => release(lock))
}

export async function setup(project?: { config?: { watch?: boolean } }): Promise<void> {
  const lock = state()
  lock.refs += 1
  if (lock.refs > 1) return

  const watch =
    project?.config?.watch === true ||
    process.env.VITEST_MODE === 'WATCH' ||
    process.env.VITEST_MODE === 'watch'
  if (process.env.CI || watch) return

  lock.pid = process.pid
  lock.owned = await acquire(lock)
  registerExit(lock)
}

export async function teardown(): Promise<void> {
  const lock = state()
  if (lock.refs > 0) lock.refs -= 1
  if (lock.refs === 0) release(lock)
}
